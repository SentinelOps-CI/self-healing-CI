import {
  DynamoDBClient,
  type DynamoDBClientConfig,
} from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from '@aws-sdk/lib-dynamodb';
import Redis from 'ioredis';
import type { WorkflowRunEvent } from '../types/workflow-run.js';
import { getWorkflowRunId } from '../types/workflow-run.js';
import { logger } from '../utils/logger.js';
import { allowDegradedMode } from '../utils/security.js';

export interface DeduplicationConfig {
  redisUrl?: string;
  dynamoTableName?: string;
  awsRegion?: string;
  ttlSeconds?: number;
  /** When true, initialize optional DynamoDB fallback. */
  dynamoEnabled?: boolean;
  connectTimeoutMs?: number;
}

export interface DeduplicationResult {
  isDuplicate: boolean;
  workflowRunId: string;
  timestamp: Date;
  ttl: number;
}

export class DeduplicationService {
  private redis: Redis | null = null;
  private dynamoDb: DynamoDBDocumentClient | null = null;
  private readonly config: Required<
    Omit<DeduplicationConfig, 'dynamoEnabled' | 'connectTimeoutMs'>
  > & { dynamoEnabled: boolean; connectTimeoutMs: number };
  private readonly ttlSeconds: number;

  constructor(config: DeduplicationConfig = {}) {
    const dynamoEnabled =
      config.dynamoEnabled === true ||
      process.env['DYNAMODB_ENABLED'] === 'true';

    this.config = {
      redisUrl:
        config.redisUrl || process.env['REDIS_URL'] || 'redis://localhost:6379',
      dynamoTableName:
        config.dynamoTableName ||
        process.env['DYNAMODB_TABLE'] ||
        'self-healing-ci-dedup',
      awsRegion: config.awsRegion || process.env['AWS_REGION'] || 'us-east-1',
      ttlSeconds: config.ttlSeconds || 3600,
      dynamoEnabled,
      connectTimeoutMs: config.connectTimeoutMs ?? 10_000,
    };
    this.ttlSeconds = this.config.ttlSeconds;
  }

  getRedis(): Redis | null {
    return this.redis;
  }

  /**
   * Initialize Redis (required) and optional DynamoDB.
   */
  async initialize(): Promise<void> {
    try {
      this.redis = new Redis(this.config.redisUrl, {
        maxRetriesPerRequest: 1,
        lazyConnect: true,
        keepAlive: 30000,
        connectTimeout: this.config.connectTimeoutMs,
        commandTimeout: Math.min(5000, this.config.connectTimeoutMs),
        enableReadyCheck: true,
        enableOfflineQueue: false,
        retryStrategy: () => null,
      });

      this.redis.on('error', error => {
        logger.error('Redis connection error:', error);
      });

      this.redis.on('connect', () => {
        logger.info('Redis connected successfully');
      });

      await this.redis.connect();
      await this.redis.ping();
      logger.info('Redis connection test successful');

      if (this.config.dynamoEnabled) {
        await this.initializeDynamoOptional();
      }

      logger.info('Deduplication service initialized successfully', {
        dynamoEnabled: this.config.dynamoEnabled,
        dynamoConnected: Boolean(this.dynamoDb),
      });
    } catch (error) {
      logger.error('Failed to initialize deduplication service:', error);
      if (this.redis) {
        try {
          this.redis.disconnect();
        } catch {
          // ignore
        }
        this.redis = null;
      }
      throw new Error(
        `Deduplication service initialization failed: ${
          error instanceof Error ? error.message : 'Unknown error'
        }`
      );
    }
  }

  private async initializeDynamoOptional(): Promise<void> {
    try {
      const clientConfig: DynamoDBClientConfig = {
        region: this.config.awsRegion,
        maxAttempts: 3,
      };
      const client = new DynamoDBClient(clientConfig);
      this.dynamoDb = DynamoDBDocumentClient.from(client, {
        marshallOptions: { removeUndefinedValues: true },
      });

      await this.dynamoDb.send(
        new GetCommand({
          TableName: this.config.dynamoTableName,
          Key: { workflowRunId: 'test' },
        })
      );
      logger.info('DynamoDB connection test successful');
    } catch (error) {
      // Optional: table missing or no credentials — keep Redis-only
      logger.warn('DynamoDB optional init failed; continuing with Redis only', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.dynamoDb = null;
    }
  }

  /**
   * Check if a workflow run event is a duplicate and store it if not
   */
  async checkAndStore(event: WorkflowRunEvent): Promise<DeduplicationResult> {
    const workflowRunId = getWorkflowRunId(event);
    const timestamp = new Date();
    const ttl = Math.floor(timestamp.getTime() / 1000) + this.ttlSeconds;

    try {
      const redisResult = await this.checkRedis(workflowRunId);
      if (redisResult !== null) {
        return redisResult;
      }

      const dynamoResult = await this.checkDynamoDB(workflowRunId);
      if (dynamoResult !== null) {
        return dynamoResult;
      }

      await this.storeInBoth(workflowRunId, timestamp, ttl);

      return {
        isDuplicate: false,
        workflowRunId,
        timestamp,
        ttl,
      };
    } catch (error) {
      logger.error('Deduplication check failed:', error);
      if (!allowDegradedMode()) {
        return {
          isDuplicate: true,
          workflowRunId,
          timestamp,
          ttl,
        };
      }
      return {
        isDuplicate: false,
        workflowRunId,
        timestamp,
        ttl,
      };
    }
  }

  private async checkRedis(
    workflowRunId: string
  ): Promise<DeduplicationResult | null> {
    if (!this.redis) {
      return null;
    }

    try {
      const key = `workflow_run:${workflowRunId}`;
      const existing = await this.redis.get(key);

      if (existing) {
        const existingData = JSON.parse(existing) as {
          timestamp: string;
          ttl: number;
        };
        return {
          isDuplicate: true,
          workflowRunId,
          timestamp: new Date(existingData.timestamp),
          ttl: existingData.ttl,
        };
      }

      return null;
    } catch (error) {
      logger.warn('Redis check failed, falling back to DynamoDB:', error);
      return null;
    }
  }

  private async checkDynamoDB(
    workflowRunId: string
  ): Promise<DeduplicationResult | null> {
    if (!this.dynamoDb) {
      return null;
    }

    try {
      const result = await this.dynamoDb.send(
        new GetCommand({
          TableName: this.config.dynamoTableName,
          Key: { workflowRunId },
        })
      );

      if (result.Item) {
        return {
          isDuplicate: true,
          workflowRunId,
          timestamp: new Date(String(result.Item['timestamp'])),
          ttl: Number(result.Item['ttl']),
        };
      }

      return null;
    } catch (error) {
      logger.warn('DynamoDB check failed:', error);
      return null;
    }
  }

  private async storeInBoth(
    workflowRunId: string,
    timestamp: Date,
    ttl: number
  ): Promise<void> {
    const promises: Promise<void>[] = [];

    if (this.redis) {
      promises.push(
        this.storeInRedis(workflowRunId, timestamp, ttl).catch(error => {
          logger.warn('Failed to store in Redis:', error);
        })
      );
    }

    if (this.dynamoDb) {
      promises.push(
        this.storeInDynamoDB(workflowRunId, timestamp, ttl).catch(error => {
          logger.warn('Failed to store in DynamoDB:', error);
        })
      );
    }

    await Promise.all(promises);
  }

  private async storeInRedis(
    workflowRunId: string,
    timestamp: Date,
    ttl: number
  ): Promise<void> {
    if (!this.redis) {
      throw new Error('Redis not initialized');
    }

    const key = `workflow_run:${workflowRunId}`;
    const value = JSON.stringify({
      timestamp: timestamp.toISOString(),
      ttl,
    });

    await this.redis.setex(key, this.ttlSeconds, value);
  }

  private async storeInDynamoDB(
    workflowRunId: string,
    timestamp: Date,
    ttl: number
  ): Promise<void> {
    if (!this.dynamoDb) {
      throw new Error('DynamoDB not initialized');
    }

    await this.dynamoDb.send(
      new PutCommand({
        TableName: this.config.dynamoTableName,
        Item: {
          workflowRunId,
          timestamp: timestamp.toISOString(),
          ttl,
          createdAt: new Date().toISOString(),
        },
        ConditionExpression: 'attribute_not_exists(workflowRunId)',
      })
    );
  }

  async cleanup(): Promise<void> {
    try {
      if (this.redis) {
        const keys = await this.redis.keys('workflow_run:*');
        if (keys.length > 0) {
          // Prefer SCAN in production; keys() is acceptable for small local sets
          for (const key of keys) {
            const ttl = await this.redis.ttl(key);
            if (ttl === -1) {
              await this.redis.del(key);
            }
          }
        }
      }
      logger.info('Cleanup completed');
    } catch (error) {
      logger.warn('Cleanup failed:', error);
    }
  }

  async getStats(): Promise<{
    redisConnected: boolean;
    dynamoConnected: boolean;
    totalEntries: number;
  }> {
    let redisConnected = false;
    let dynamoConnected = false;
    let totalEntries = 0;

    try {
      if (this.redis) {
        await this.redis.ping();
        redisConnected = true;
        const keys = await this.redis.keys('workflow_run:*');
        totalEntries += keys.length;
      }
    } catch (error) {
      logger.warn('Redis stats check failed:', error);
    }

    try {
      if (this.dynamoDb) {
        await this.dynamoDb.send(
          new GetCommand({
            TableName: this.config.dynamoTableName,
            Key: { workflowRunId: 'test-connection' },
          })
        );
        dynamoConnected = true;
      }
    } catch (error) {
      logger.warn('DynamoDB stats check failed:', error);
    }

    return {
      redisConnected,
      dynamoConnected,
      totalEntries,
    };
  }

  async close(): Promise<void> {
    if (this.redis) {
      try {
        this.redis.disconnect();
      } catch {
        // ignore disconnect errors during teardown
      }
      this.redis = null;
    }
    logger.info('Deduplication service connections closed');
  }

  /**
   * Enforce a per-repository daily cap on self-healing workflow starts.
   * Fail-closed when Redis is unavailable unless SELF_HEALING_ALLOW_DEGRADED=true.
   */
  async consumeSelfHealingBudget(
    repositoryFullName: string,
    maxPerDay: number
  ): Promise<boolean> {
    if (!this.redis) {
      try {
        await this.initialize();
      } catch {
        if (!allowDegradedMode()) {
          logger.error(
            'Self-healing budget deny: Redis unavailable (fail-closed)',
            { repositoryFullName }
          );
          return false;
        }
        logger.warn(
          'Self-healing budget skipped: Redis unavailable (degraded mode)',
          { repositoryFullName }
        );
        return true;
      }
    }
    if (!this.redis) {
      return allowDegradedMode();
    }

    try {
      const day = new Date().toISOString().slice(0, 10);
      const key = `self_heal_budget:${repositoryFullName}:${day}`;
      const n = await this.redis.incr(key);
      if (n === 1) {
        await this.redis.expire(key, 172800);
      }
      if (n > maxPerDay) {
        logger.warn('Self-healing daily budget exceeded', {
          repositoryFullName,
          count: n,
          maxPerDay,
        });
        return false;
      }
      return true;
    } catch (error) {
      logger.error('Self-healing budget Redis error', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (!allowDegradedMode()) {
        return false;
      }
      return true;
    }
  }

  /**
   * Check if a workflow run is a duplicate.
   * Fail-closed: Redis unavailable without degraded mode → treat as duplicate (deny).
   */
  async isDuplicate(
    repository: string,
    workflowRunId: number,
    headSha: string
  ): Promise<boolean> {
    const eventId = `${repository}:${workflowRunId}:${headSha}`;

    if (!this.redis) {
      try {
        await this.initialize();
      } catch {
        if (!allowDegradedMode()) {
          logger.error(
            'Dedup deny: Redis unavailable (fail-closed) — treating as duplicate',
            { eventId }
          );
          return true;
        }
        logger.warn(
          'Dedup skipped: Redis unavailable (degraded mode) — allowing run',
          { eventId }
        );
        return false;
      }
    }

    try {
      if (this.redis) {
        const key = `workflow_run:${eventId}`;
        const existing = await this.redis.get(key);
        if (existing) {
          return true;
        }
      }

      if (this.dynamoDb) {
        const result = await this.dynamoDb.send(
          new GetCommand({
            TableName: this.config.dynamoTableName,
            Key: { workflowRunId: eventId },
          })
        );
        if (result.Item) {
          return true;
        }
      }

      await this.storeEvent(eventId);
      return false;
    } catch (error) {
      logger.error('Deduplication check failed:', error);
      if (!allowDegradedMode()) {
        return true;
      }
      return false;
    }
  }

  private async storeEvent(eventId: string): Promise<void> {
    const timestamp = new Date();
    const ttl = Math.floor(timestamp.getTime() / 1000) + this.ttlSeconds;

    const promises: Promise<void>[] = [];

    if (this.redis) {
      promises.push(
        this.storeInRedis(eventId, timestamp, ttl).catch(error => {
          logger.warn('Failed to store in Redis:', error);
        })
      );
    }

    if (this.dynamoDb) {
      promises.push(
        this.storeInDynamoDB(eventId, timestamp, ttl).catch(error => {
          logger.warn('Failed to store in DynamoDB:', error);
        })
      );
    }

    await Promise.all(promises);
  }

  async isHealthy(): Promise<boolean> {
    try {
      const stats = await this.getStats();
      return stats.redisConnected || stats.dynamoConnected;
    } catch (error) {
      logger.warn('Health check failed:', error);
      return false;
    }
  }

  /**
   * Ready when Redis is connected. DynamoDB is optional (FAIL-008).
   */
  async isReady(): Promise<boolean> {
    try {
      const stats = await this.getStats();
      return stats.redisConnected;
    } catch (error) {
      logger.warn('Readiness check failed:', error);
      return false;
    }
  }

  async getMetrics(): Promise<{
    redisConnected: boolean;
    dynamoConnected: boolean;
    totalEntries: number;
    lastError?: string;
  }> {
    try {
      const stats = await this.getStats();
      return {
        ...stats,
      };
    } catch (error) {
      return {
        redisConnected: false,
        dynamoConnected: false,
        totalEntries: 0,
        lastError: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }
}

export const deduplicationService = new DeduplicationService();
