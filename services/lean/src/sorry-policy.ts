/**
 * Policy for Lean `sorry` / `admit` placeholders.
 * These must never count as validated success unless LEAN_ALLOW_SORRY=true (dev only).
 */

const SORRY_OR_ADMIT_RE = /\b(sorry|admit)\b/;

/** Strip Lean line comments and block comments for keyword checks. */
export function stripLeanComments(source: string): string {
  // Lean block comments: /- ... -/ (nestable simplified as non-greedy)
  let out = source.replace(/\/-[\s\S]*?-\//g, ' ');
  // Also strip C-style blocks if present in mixed fixtures
  out = out.replace(/\/\*[\s\S]*?\*\//g, ' ');
  out = out.replace(/--[^\n]*/g, ' ');
  return out;
}

/**
 * True when source contains an unresolved `sorry` or `admit` tactic/keyword
 * outside of comments.
 */
export function containsSorryOrAdmit(source: string): boolean {
  return SORRY_OR_ADMIT_RE.test(stripLeanComments(source));
}

/**
 * Dev-only escape hatch. Production must leave LEAN_ALLOW_SORRY unset/false.
 */
export function isSorryAllowed(
  explicit?: boolean,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (explicit === true) return true;
  if (explicit === false) return false;
  return env['LEAN_ALLOW_SORRY']?.trim().toLowerCase() === 'true';
}

export type SorryPolicyDecision =
  | { ok: true; hasSorry: false }
  | { ok: true; hasSorry: true; allowedByEnv: true }
  | { ok: false; hasSorry: true; reason: 'sorry_or_admit_forbidden' };

/**
 * Decide whether Lean source is acceptable under the sorry/admit policy.
 * Sources without sorry/admit always pass. Sources with sorry/admit pass only
 * when allowSorry / LEAN_ALLOW_SORRY is enabled.
 */
export function evaluateSorryPolicy(
  source: string,
  options: { allowSorry?: boolean; env?: NodeJS.ProcessEnv } = {}
): SorryPolicyDecision {
  if (!containsSorryOrAdmit(source)) {
    return { ok: true, hasSorry: false };
  }
  if (isSorryAllowed(options.allowSorry, options.env)) {
    return { ok: true, hasSorry: true, allowedByEnv: true };
  }
  return { ok: false, hasSorry: true, reason: 'sorry_or_admit_forbidden' };
}
