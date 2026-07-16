import { applyPatch } from 'diff';
import parseDiff from 'parse-diff';
import {
  createInstallationOctokit,
  parseRepository,
} from './installation-octokit.js';
import { gitBlobSha } from './git-blob-sha.js';
import {
  assertPathsAllowed,
  evaluatePathPolicy,
  loadPathPolicyConfig,
  resolveDiffFileTarget,
} from './patch-path-policy.js';
import { withRepoPatchLock } from './repo-patch-lock.js';
import { logger } from '../utils/logger.js';

export interface GitHubPatchApplyInput {
  repository: string;
  installationId: number;
  baseBranch: string;
  healingBranch: string;
  headSha: string;
  unifiedDiff: string;
  workflowRunId: number;
}

export interface GitHubPatchApplyResult {
  success: boolean;
  /** Healing branch name. */
  branch?: string;
  /** Tip SHA after applying the patch (healing head). */
  headSha?: string;
  /** @deprecated Prefer headSha — same tip commit. */
  patchSha?: string;
  filesChanged?: string[];
  skippedUnchanged?: string[];
  prNumber?: number;
  error?: string;
}

function decodeContent(data: { content?: string; encoding?: string }): string {
  if (!data.content) {
    return '';
  }
  if (data.encoding === 'base64') {
    return Buffer.from(data.content.replace(/\n/g, ''), 'base64').toString(
      'utf8'
    );
  }
  return data.content;
}

function extractSingleFileDiff(fullDiff: string, filePath: string): string {
  const headerRe = new RegExp(
    `^diff --git (?:a/${escapeRegExp(filePath)} b/\\S+|a/\\S+ b/${escapeRegExp(filePath)})$`,
    'm'
  );
  const match = headerRe.exec(fullDiff);
  let idx = match?.index ?? -1;

  if (idx < 0) {
    const simple = `diff --git a/${filePath} b/${filePath}`;
    idx = fullDiff.indexOf(simple);
  }

  if (idx < 0) {
    return '';
  }
  const rest = fullDiff.slice(idx);
  const next = rest.indexOf('\ndiff --git ', 1);
  return next > 0 ? rest.slice(0, next).trim() : rest.trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Apply a unified diff on a new branch and ensure an open PR exists.
 * Fail-closed when any file path violates patch path policy.
 * Skips Contents writes when the blob SHA is unchanged; serializes via Redis lock.
 */
export async function applyUnifiedDiffOnGitHub(
  input: GitHubPatchApplyInput
): Promise<GitHubPatchApplyResult> {
  return withRepoPatchLock(input.repository, () =>
    applyUnifiedDiffOnGitHubUnlocked(input)
  );
}

async function applyUnifiedDiffOnGitHubUnlocked(
  input: GitHubPatchApplyInput
): Promise<GitHubPatchApplyResult> {
  const { owner, repo } = parseRepository(input.repository);
  const octokit = await createInstallationOctokit(input.installationId);
  const pathPolicy = loadPathPolicyConfig();

  const files = parseDiff(input.unifiedDiff);
  if (files.length === 0) {
    return { success: false, error: 'No parseable files in unified diff' };
  }

  const targets: Array<{
    action: 'write' | 'delete';
    path: string;
    file: (typeof files)[number];
  }> = [];

  for (const file of files) {
    let target: ReturnType<typeof resolveDiffFileTarget>;
    try {
      target = resolveDiffFileTarget(file);
    } catch (error) {
      return {
        success: false,
        error: `Invalid diff path: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (!target) {
      continue;
    }
    targets.push({ ...target, file });
  }

  if (targets.length === 0) {
    return {
      success: false,
      error: 'No writable file targets in unified diff',
    };
  }

  try {
    assertPathsAllowed(
      targets.map(t => t.path),
      pathPolicy
    );
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  try {
    await octokit.rest.git.getRef({
      owner,
      repo,
      ref: `heads/${input.healingBranch}`,
    });
  } catch {
    await octokit.rest.git.createRef({
      owner,
      repo,
      ref: `refs/heads/${input.healingBranch}`,
      sha: input.headSha,
    });
  }

  const changed: string[] = [];
  const skippedUnchanged: string[] = [];

  for (const target of targets) {
    const policy = evaluatePathPolicy(target.path, pathPolicy);
    if (!policy.allowed) {
      return {
        success: false,
        error: `Patch path policy violation for "${target.path}": ${policy.reason}`,
      };
    }
    const path = policy.path;

    if (target.action === 'delete') {
      let sha: string | undefined;
      try {
        const cur = await octokit.rest.repos.getContent({
          owner,
          repo,
          path,
          ref: input.healingBranch,
        });
        if (!Array.isArray(cur.data) && 'sha' in cur.data) {
          sha = cur.data.sha;
        }
      } catch {
        logger.warn('Delete target missing on branch; skipping', { path });
        continue;
      }
      if (!sha) {
        continue;
      }
      await octokit.rest.repos.deleteFile({
        owner,
        repo,
        path,
        message: `chore(self-healing): delete ${path}`,
        branch: input.healingBranch,
        sha,
      });
      changed.push(path);
      continue;
    }

    const fileDiff = extractSingleFileDiff(input.unifiedDiff, path);
    if (!fileDiff) {
      logger.warn('Skipping file with no diff block', { path });
      continue;
    }

    let current = '';
    let existingBlobSha: string | undefined;
    try {
      const existing = await octokit.rest.repos.getContent({
        owner,
        repo,
        path,
        ref: input.healingBranch,
      });
      if (!Array.isArray(existing.data) && existing.data.type === 'file') {
        current = decodeContent(existing.data);
        if ('sha' in existing.data && typeof existing.data.sha === 'string') {
          existingBlobSha = existing.data.sha;
        }
      }
    } catch {
      current = '';
      existingBlobSha = undefined;
    }

    const nextContent = applyPatch(current, fileDiff);
    if (nextContent === false) {
      return {
        success: false,
        error: `Could not apply unified diff to ${path}`,
      };
    }

    const nextBlobSha = gitBlobSha(nextContent);
    if (existingBlobSha && existingBlobSha === nextBlobSha) {
      logger.info('Skipping no-op Contents write (blob SHA unchanged)', {
        path,
        blobSha: existingBlobSha,
      });
      skippedUnchanged.push(path);
      continue;
    }

    await octokit.rest.repos.createOrUpdateFileContents({
      owner,
      repo,
      path,
      message: `chore(self-healing): update ${path}`,
      content: Buffer.from(nextContent, 'utf8').toString('base64'),
      branch: input.healingBranch,
      ...(existingBlobSha ? { sha: existingBlobSha } : {}),
    });

    changed.push(path);
  }

  const branchInfo = await octokit.rest.repos.getBranch({
    owner,
    repo,
    branch: input.healingBranch,
  });
  const tipSha = branchInfo.data.commit.sha;

  const prNumber = await ensurePullRequest(octokit, {
    owner,
    repo,
    head: input.healingBranch,
    base: input.baseBranch,
    title: `fix(ci): self-healing run ${input.workflowRunId}`,
    body: `Automated patch from Self-Healing CI.\n\n- Workflow run: ${input.workflowRunId}\n- Base: \`${input.baseBranch}\`\n- Head: \`${input.healingBranch}\``,
  });

  return {
    success: true,
    branch: input.healingBranch,
    headSha: tipSha,
    patchSha: tipSha,
    filesChanged: changed,
    skippedUnchanged,
    prNumber,
  };
}

async function ensurePullRequest(
  octokit: Awaited<ReturnType<typeof createInstallationOctokit>>,
  opts: {
    owner: string;
    repo: string;
    head: string;
    base: string;
    title: string;
    body: string;
  }
): Promise<number | undefined> {
  const existing = await octokit.rest.pulls.list({
    owner: opts.owner,
    repo: opts.repo,
    state: 'open',
    head: `${opts.owner}:${opts.head}`,
    per_page: 10,
  });

  if (existing.data.length > 0) {
    return existing.data[0]?.number;
  }

  const created = await octokit.rest.pulls.create({
    owner: opts.owner,
    repo: opts.repo,
    title: opts.title,
    head: opts.head,
    base: opts.base,
    body: opts.body,
  });
  return created.data.number;
}
