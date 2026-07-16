import { z } from 'zod';
import {
  createInstallationOctokit,
  parseRepository,
} from './installation-octokit.js';

const ProofsManifestSchema = z.object({
  proofFiles: z.array(z.string().min(1)).default([]),
});

export interface DiscoverProofFilesInput {
  repository: string;
  headSha: string;
  branch: string;
  installationId: number;
  /** Explicit list from diagnosis metadata (takes precedence when non-empty). */
  diagnosisProofFiles?: string[];
}

/**
 * Discover Lean proof files for a healing tip.
 *
 * Order: diagnosis metadata → `.self-healing/proofs.json` (or override) →
 * common Lean layout hints via Contents API tree listing of `*.lean` under
 * `Proofs/` / `proofs/` when present.
 */
export async function discoverProofFiles(
  input: DiscoverProofFilesInput
): Promise<string[]> {
  const fromDiagnosis = normalizeProofPaths(input.diagnosisProofFiles);
  if (fromDiagnosis.length > 0) {
    return fromDiagnosis;
  }

  const { owner, repo } = parseRepository(input.repository);
  const octokit = await createInstallationOctokit(input.installationId);
  const ref = input.headSha || input.branch;

  const manifestPath =
    process.env['SELF_HEALING_PROOFS_MANIFEST']?.trim() ||
    '.self-healing/proofs.json';

  try {
    const file = await octokit.rest.repos.getContent({
      owner,
      repo,
      path: manifestPath,
      ref,
    });
    if (
      !Array.isArray(file.data) &&
      file.data.type === 'file' &&
      file.data.content
    ) {
      const raw = Buffer.from(
        file.data.content.replace(/\n/g, ''),
        'base64'
      ).toString('utf8');
      const parsed = ProofsManifestSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        const files = normalizeProofPaths(parsed.data.proofFiles);
        if (files.length > 0) {
          return files;
        }
      }
    }
  } catch {
    // Manifest absent is expected for most repos.
  }

  for (const dir of ['Proofs', 'proofs', 'lean/Proofs']) {
    try {
      const listing = await octokit.rest.repos.getContent({
        owner,
        repo,
        path: dir,
        ref,
      });
      if (!Array.isArray(listing.data)) {
        continue;
      }
      const leanFiles = listing.data
        .filter(
          (e): e is typeof e & { path: string; type: string } =>
            e.type === 'file' &&
            typeof e.path === 'string' &&
            e.path.toLowerCase().endsWith('.lean')
        )
        .map(e => e.path);
      if (leanFiles.length > 0) {
        return leanFiles;
      }
    } catch {
      // directory absent — try next
    }
  }

  return [];
}

function normalizeProofPaths(paths: string[] | undefined): string[] {
  if (!paths?.length) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    const cleaned = p.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (
      !cleaned ||
      cleaned.includes('..') ||
      cleaned.includes('\0') ||
      seen.has(cleaned)
    ) {
      continue;
    }
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}
