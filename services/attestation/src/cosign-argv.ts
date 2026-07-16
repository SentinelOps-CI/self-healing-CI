/**
 * Pure cosign argv builders — no shell interpolation.
 * Secrets (e.g. COSIGN_PASSWORD) must be passed via env, never argv.
 */

export interface CosignSignBlobPaths {
  keyPath: string;
  signaturePath: string;
  certificatePath: string;
  payloadPath: string;
}

export interface CosignVerifyBlobPaths {
  signaturePath: string;
  certificatePath: string;
  payloadPath: string;
  /** Optional public key path for key-based verification */
  keyPath?: string;
}

function assertSafePathArg(label: string, value: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`cosign argv: ${label} must be a non-empty string`);
  }
  if (value.includes('\0')) {
    throw new Error(`cosign argv: ${label} must not contain null bytes`);
  }
  return value;
}

/**
 * Fixed argv for `cosign sign-blob` (caller runs execFile('cosign', argv)).
 */
export function buildCosignSignBlobArgv(paths: CosignSignBlobPaths): string[] {
  return [
    'sign-blob',
    '--key',
    assertSafePathArg('keyPath', paths.keyPath),
    '--output-signature',
    assertSafePathArg('signaturePath', paths.signaturePath),
    '--output-certificate',
    assertSafePathArg('certificatePath', paths.certificatePath),
    '--yes',
    assertSafePathArg('payloadPath', paths.payloadPath),
  ];
}

/**
 * Fixed argv for `cosign verify-blob`.
 */
export function buildCosignVerifyBlobArgv(
  paths: CosignVerifyBlobPaths
): string[] {
  const argv: string[] = [
    'verify-blob',
    '--signature',
    assertSafePathArg('signaturePath', paths.signaturePath),
    '--certificate',
    assertSafePathArg('certificatePath', paths.certificatePath),
  ];

  if (paths.keyPath !== undefined) {
    argv.push('--key', assertSafePathArg('keyPath', paths.keyPath));
  }

  argv.push(assertSafePathArg('payloadPath', paths.payloadPath));
  return argv;
}

/**
 * Env for cosign sign — password never appears in argv.
 */
export function buildCosignSignEnv(
  baseEnv: NodeJS.ProcessEnv,
  cosignPassword: string
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    COSIGN_PASSWORD: cosignPassword,
  };
}
