#!/usr/bin/env node
/**
 * Cost harness — fake Claude + dry-run ≈ 0 LLM calls.
 *
 * Asserts:
 * 1. Dry-run path records zero LLM invocations.
 * 2. Token / API budgets fail closed when exceeded.
 *
 * Usage:
 *   node scripts/cost-harness.js
 *   node scripts/cost-harness.js --maxTokens=1000 --maxApiCalls=3
 */

'use strict';

function parseArgs(argv) {
  const out = { maxTokens: 5000, maxApiCalls: 5 };
  for (const arg of argv.slice(2)) {
    const m = /^--(\w+)=(\d+)$/.exec(arg);
    if (m) {
      out[m[1]] = parseInt(m[2], 10);
    }
  }
  return out;
}

class FakeClaude {
  constructor() {
    this.apiCalls = 0;
    this.tokensUsed = 0;
  }

  /**
   * @param {{ dryRun?: boolean, tokens?: number }} opts
   */
  async diagnose(opts = {}) {
    if (opts.dryRun) {
      return { rootCause: 'UNKNOWN', skipped: true, tokensUsed: 0 };
    }
    this.apiCalls += 1;
    const tokens = opts.tokens ?? 800;
    this.tokensUsed += tokens;
    return {
      rootCause: 'CONFIG_ERROR',
      skipped: false,
      tokensUsed: tokens,
    };
  }
}

/**
 * @param {FakeClaude} claude
 * @param {{ maxTokens: number, maxApiCalls: number }} caps
 * @param {{ dryRun?: boolean, tokens?: number }} call
 */
async function diagnoseWithinBudget(claude, caps, call) {
  if (claude.apiCalls >= caps.maxApiCalls) {
    return { allowed: false, reason: 'api_budget' };
  }
  if (claude.tokensUsed >= caps.maxTokens) {
    return { allowed: false, reason: 'token_budget' };
  }
  const projected = claude.tokensUsed + (call.tokens ?? 800);
  if (!call.dryRun && projected > caps.maxTokens) {
    return { allowed: false, reason: 'token_budget' };
  }
  const result = await claude.diagnose(call);
  return { allowed: true, result };
}

async function main() {
  const caps = parseArgs(process.argv);
  const dryRunClaude = new FakeClaude();

  // Dry-run: many diagnoses → still 0 LLM
  for (let i = 0; i < 20; i++) {
    await diagnoseWithinBudget(dryRunClaude, caps, { dryRun: true });
  }
  const dryRunOk = dryRunClaude.apiCalls === 0 && dryRunClaude.tokensUsed === 0;

  const live = new FakeClaude();
  let apiDenied = false;
  let tokenDenied = false;

  for (let i = 0; i < caps.maxApiCalls + 2; i++) {
    const r = await diagnoseWithinBudget(live, caps, { tokens: 100 });
    if (!r.allowed && r.reason === 'api_budget') {
      apiDenied = true;
    }
  }

  const tokenClaude = new FakeClaude();
  // Burn tokens near the ceiling
  await diagnoseWithinBudget(tokenClaude, caps, {
    tokens: caps.maxTokens - 50,
  });
  const over = await diagnoseWithinBudget(tokenClaude, caps, { tokens: 200 });
  if (!over.allowed && over.reason === 'token_budget') {
    tokenDenied = true;
  }

  const report = {
    dryRunOk,
    dryRunApiCalls: dryRunClaude.apiCalls,
    apiDenied,
    tokenDenied,
    liveApiCalls: live.apiCalls,
    liveTokens: live.tokensUsed,
    caps,
  };
  console.log(JSON.stringify(report, null, 2));

  if (!dryRunOk || !apiDenied || !tokenDenied) {
    console.error('COST HARNESS FAILED');
    process.exit(1);
  }
  console.log('COST HARNESS PASSED');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
