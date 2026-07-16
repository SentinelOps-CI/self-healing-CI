import fs from 'fs-extra';
import path from 'path';
import { z } from 'zod';
import { logger } from './logger.js';

const ProofsConfigSchema = z.object({
  proofFiles: z.array(z.string().min(1)).default([]),
});

export type ProofDiscoverySource =
  | 'diagnosis'
  | 'config'
  | 'lake-layout'
  | 'none';

export interface ProofDiscoveryInput {
  /** Absolute path to a Lean / repo workspace root. */
  workspaceRoot: string;
  /** Paths hinted by diagnosis metadata (highest priority when non-empty). */
  diagnosisProofFiles?: string[];
  /** Override config path relative to workspaceRoot. */
  configRelativePath?: string;
}

export interface ProofDiscoveryResult {
  proofFiles: string[];
  source: ProofDiscoverySource;
}

function normalizeProofPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\/+/, '');
}

function isSafeRelativeProofPath(p: string): boolean {
  const n = normalizeProofPath(p);
  if (!n || n.includes('\0')) return false;
  if (path.isAbsolute(n)) return false;
  if (n.split('/').includes('..')) return false;
  return n.endsWith('.lean');
}

/**
 * Discover Lean proof files for the worker / local validation path.
 *
 * Priority:
 * 1. Diagnosis metadata paths (non-empty, validated relative .lean paths)
 * 2. .self-healing/proofs.json ({ "proofFiles": ["..."] })
 * 3. Lake-style layout under Proofs/ (excluding .lake), recursively
 */
export async function discoverProofFiles(
  input: ProofDiscoveryInput
): Promise<ProofDiscoveryResult> {
  const root = path.resolve(input.workspaceRoot);
  if (!(await fs.pathExists(root))) {
    logger.warn('Proof discovery: workspace root missing', { root });
    return { proofFiles: [], source: 'none' };
  }

  const fromDiagnosis = (input.diagnosisProofFiles ?? [])
    .map(normalizeProofPath)
    .filter(isSafeRelativeProofPath);

  if (fromDiagnosis.length > 0) {
    const existing = await filterExistingLeanFiles(root, fromDiagnosis);
    if (existing.length > 0) {
      return { proofFiles: existing, source: 'diagnosis' };
    }
  }

  const configRel =
    input.configRelativePath ?? path.join('.self-healing', 'proofs.json');
  const configPath = path.join(root, configRel);
  if (await fs.pathExists(configPath)) {
    try {
      const raw = await fs.readJson(configPath);
      const parsed = ProofsConfigSchema.safeParse(raw);
      if (parsed.success) {
        const listed = parsed.data.proofFiles
          .map(normalizeProofPath)
          .filter(isSafeRelativeProofPath);
        const existing = await filterExistingLeanFiles(root, listed);
        if (existing.length > 0) {
          return { proofFiles: existing, source: 'config' };
        }
      } else {
        logger.warn('Proof discovery: invalid proofs.json', {
          configPath,
          issues: parsed.error.flatten(),
        });
      }
    } catch (error) {
      logger.warn('Proof discovery: failed to read proofs.json', {
        configPath,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  const lakeFiles = await findLakeProofLayout(root);
  if (lakeFiles.length > 0) {
    return { proofFiles: lakeFiles, source: 'lake-layout' };
  }

  return { proofFiles: [], source: 'none' };
}

async function filterExistingLeanFiles(
  root: string,
  relatives: string[]
): Promise<string[]> {
  const out: string[] = [];
  for (const rel of relatives) {
    const abs = path.join(root, rel);
    if (await fs.pathExists(abs)) {
      out.push(normalizeProofPath(rel));
    }
  }
  return [...new Set(out)];
}

async function findLakeProofLayout(root: string): Promise<string[]> {
  const proofsDir = path.join(root, 'Proofs');
  if (!(await fs.pathExists(proofsDir))) {
    return [];
  }
  const found: string[] = [];
  await walkLeanFiles(proofsDir, root, found);
  return found.sort();
}

async function walkLeanFiles(
  dir: string,
  root: string,
  out: string[]
): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.lake' || entry.name === 'node_modules') continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkLeanFiles(abs, root, out);
    } else if (entry.isFile() && entry.name.endsWith('.lean')) {
      out.push(normalizeProofPath(path.relative(root, abs)));
    }
  }
}
