import axios from 'axios';

export interface MorphHttpApplyRequest {
  apiKey: string;
  apiUrl: string;
  repository: string;
  headSha: string;
  branch: string;
  patch: string;
  rootCause: string;
  installationId: number;
  /** Optional client-generated id sent to Morph. */
  patchId?: string;
  /** Healing branch tip name (worker contract). */
  healingBranch?: string;
  timeoutMs?: number;
  /**
   * HTTP path for apply. Defaults to `/apply` (worker contract).
   * Some Morph deployments use `/apply-patch`.
   */
  applyPath?: string;
}

export interface MorphHttpApplyResult {
  success: boolean;
  patchSha?: string;
  /** Tip SHA when the API distinguishes headSha from patch id. */
  headSha?: string;
  branch?: string;
  filesChanged?: string[];
  error?: string;
  /** Raw change list when the API returns Morph-style `changes`. */
  changes?: Array<{ file: string; content: string; operation: string }>;
}

/**
 * Thin HTTP adapter for the Morph apply API.
 * Single entrypoint for remote apply used by MorphClient and the Temporal worker.
 */
export async function morphApplyPatchHttp(
  request: MorphHttpApplyRequest
): Promise<MorphHttpApplyResult> {
  const base = request.apiUrl.replace(/\/$/, '');
  const applyPath = request.applyPath?.trim() || '/apply';
  const path = applyPath.startsWith('/') ? applyPath : `/${applyPath}`;
  const url = `${base}${path}`;
  const timeoutMs = request.timeoutMs ?? 120_000;

  try {
    const res = await axios.post<unknown>(
      url,
      {
        patchId: request.patchId,
        repository: request.repository,
        headSha: request.headSha,
        branch: request.branch,
        patch: request.patch,
        rootCause: request.rootCause,
        installationId: request.installationId,
        healingBranch: request.healingBranch,
      },
      {
        headers: {
          Authorization: `Bearer ${request.apiKey}`,
          'Content-Type': 'application/json',
        },
        timeout: timeoutMs,
        validateStatus: () => true,
      }
    );

    if (res.status < 200 || res.status >= 300) {
      const body =
        typeof res.data === 'string'
          ? res.data.slice(0, 400)
          : JSON.stringify(res.data ?? {}).slice(0, 400);
      return {
        success: false,
        error: `Morph API HTTP ${res.status}: ${body}`,
      };
    }

    const data = (res.data ?? {}) as Record<string, unknown>;
    const changes = Array.isArray(data['changes'])
      ? (data['changes'] as Array<{
          file: string;
          content: string;
          operation: string;
        }>)
      : undefined;

    const filesChanged = Array.isArray(data['filesChanged'])
      ? (data['filesChanged'] as string[])
      : changes?.map(c => c.file);

    const patchSha =
      (typeof data['patchSha'] === 'string' && data['patchSha']) ||
      (typeof data['patchId'] === 'string' && data['patchId']) ||
      undefined;
    const headSha =
      typeof data['headSha'] === 'string' && data['headSha']
        ? data['headSha']
        : patchSha;
    const branch =
      typeof data['branch'] === 'string' && data['branch']
        ? data['branch']
        : request.healingBranch;

    return {
      success: true,
      ...(patchSha ? { patchSha } : {}),
      ...(headSha ? { headSha } : {}),
      ...(branch ? { branch } : {}),
      ...(filesChanged ? { filesChanged } : {}),
      ...(changes ? { changes } : {}),
    };
  } catch (error) {
    if (axios.isAxiosError(error)) {
      return {
        success: false,
        error: error.response?.data?.error || error.message,
      };
    }
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Morph request failed',
    };
  }
}

/** Build Morph HTTP options from environment (worker / ops convenience). */
export function morphHttpOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): {
  apiKey: string;
  apiUrl: string;
  applyPath: string;
  timeoutMs: number;
} | null {
  const apiKey = env['MORPH_API_KEY']?.trim();
  if (!apiKey) return null;
  return {
    apiKey,
    apiUrl: (env['MORPH_API_URL']?.trim() || 'https://api.morph.dev').replace(
      /\/$/,
      ''
    ),
    applyPath: env['MORPH_APPLY_PATH']?.trim() || '/apply',
    timeoutMs: parseInt(env['MORPH_TIMEOUT_MS'] || '120000', 10),
  };
}
