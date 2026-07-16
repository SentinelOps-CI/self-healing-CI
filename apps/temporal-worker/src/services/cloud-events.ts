import { logger } from '../utils/logger.js';
import {
  recordCloudEventDelivered,
  recordCloudEventDrop,
  recordCloudEventLoggedOnly,
} from './metrics.js';

export type CloudEventDeliveryMode = 'delivered' | 'logged-only';

export interface SendCloudEventInput {
  type: string;
  source: string;
  subject: string;
  data: Record<string, unknown>;
}

export interface SendCloudEventResult {
  eventId: string;
  success: boolean;
  /** `delivered` when POSTed to ingest URL; `logged-only` when no ingest URL. */
  deliveryMode: CloudEventDeliveryMode;
  error?: string;
}

/**
 * Build a CloudEvents 1.0 JSON object (structured content mode).
 */
export function buildCloudEventEnvelope(
  input: SendCloudEventInput,
  eventId: string
): Record<string, unknown> {
  return {
    specversion: '1.0',
    id: eventId,
    source: input.source,
    type: input.type,
    subject: input.subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: input.data,
  };
}

/**
 * Emit a CloudEvent: always logs; optionally POSTs to `CLOUDEVENTS_INGEST_URL` when set.
 * Distinguishes delivered vs logged-only; increments drop metric on ingest failure.
 */
export async function sendCloudEvent(
  input: SendCloudEventInput
): Promise<SendCloudEventResult> {
  const eventId = `evt_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
  const envelope = buildCloudEventEnvelope(input, eventId);
  const startTime = Date.now();

  logger.info('CloudEvent prepared', {
    eventId,
    type: input.type,
    source: input.source,
    subject: input.subject,
  });

  const ingestUrl = process.env['CLOUDEVENTS_INGEST_URL']?.trim();
  if (ingestUrl) {
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/cloudevents+json; charset=utf-8',
      };
      const token = process.env['CLOUDEVENTS_INGEST_TOKEN']?.trim();
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      const res = await fetch(ingestUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(envelope),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        logger.error('CloudEvent ingest HTTP error', {
          eventId,
          status: res.status,
          body: text.slice(0, 500),
          duration: Date.now() - startTime,
        });
        recordCloudEventDrop(input.type, `http_${res.status}`);
        return {
          eventId,
          success: false,
          deliveryMode: 'logged-only',
          error: `HTTP ${res.status}`,
        };
      }
      logger.info('CloudEvent delivered', {
        eventId,
        deliveryMode: 'delivered',
        duration: Date.now() - startTime,
      });
      recordCloudEventDelivered(input.type);
      return { eventId, success: true, deliveryMode: 'delivered' };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.error('CloudEvent ingest failed', {
        eventId,
        error: message,
        duration: Date.now() - startTime,
      });
      recordCloudEventDrop(input.type, 'network_error');
      return {
        eventId,
        success: false,
        deliveryMode: 'logged-only',
        error: message,
      };
    }
  }

  logger.info(
    'CloudEvent (log only; set CLOUDEVENTS_INGEST_URL to POST to an HTTP endpoint)',
    {
      eventId,
      type: input.type,
      subject: input.subject,
      deliveryMode: 'logged-only',
      duration: Date.now() - startTime,
    }
  );
  recordCloudEventLoggedOnly(input.type);
  return { eventId, success: true, deliveryMode: 'logged-only' };
}
