#!/usr/bin/env node
/**
 * Soak harness — synthetic failure storm + budget ceiling.
 *
 * Simulates many concurrent self-healing budget consumptions against a mock
 * Redis sliding counter and asserts the daily ceiling is never exceeded.
 *
 * Usage:
 *   node scripts/soak-harness.js
 *   node scripts/soak-harness.js --storm=500 --budget=20
 *
 * Exit 0 on success; non-zero if the ceiling is violated or Redis-down deny fails.
 */

'use strict';

function parseArgs(argv) {
  const out = { storm: 200, budget: 20 };
  for (const arg of argv.slice(2)) {
    const m = /^--(\w+)=(\d+)$/.exec(arg);
    if (m) {
      out[m[1]] = parseInt(m[2], 10);
    }
  }
  return out;
}

/**
 * In-memory Redis facsimile matching DeduplicationService budget keys:
 * INCR + EXPIRE style daily counter.
 */
function createBudgetStore() {
  /** @type {Map<string, number>} */
  const counters = new Map();
  return {
    async incr(key) {
      const next = (counters.get(key) || 0) + 1;
      counters.set(key, next);
      return next;
    },
    async get(key) {
      return counters.get(key) || 0;
    },
  };
}

/**
 * Fail-closed when store is null (mirrors production Redis-down deny).
 * @param {ReturnType<typeof createBudgetStore> | null} store
 * @param {string} repo
 * @param {number} maxPerDay
 */
async function consumeBudget(store, repo, maxPerDay) {
  if (!store) {
    return false;
  }
  const key = `self-healing:budget:${repo}:${new Date().toISOString().slice(0, 10)}`;
  const n = await store.incr(key);
  return n <= maxPerDay;
}

async function main() {
  const { storm, budget } = parseArgs(process.argv);
  const repo = 'acme/soak-fixture';
  const store = createBudgetStore();

  let allowed = 0;
  let denied = 0;
  const tasks = Array.from({ length: storm }, async () => {
    const ok = await consumeBudget(store, repo, budget);
    if (ok) allowed += 1;
    else denied += 1;
  });
  await Promise.all(tasks);

  const finalCount = await store.get(
    `self-healing:budget:${repo}:${new Date().toISOString().slice(0, 10)}`
  );

  // Redis-down deny
  const redisDownDenied = !(await consumeBudget(null, repo, budget));

  const ceilingOk = allowed === budget && denied === storm - budget;
  const counterOk = finalCount === storm;

  console.log(
    JSON.stringify(
      {
        storm,
        budget,
        allowed,
        denied,
        finalCount,
        redisDownDenied,
        ceilingOk,
        counterOk,
      },
      null,
      2
    )
  );

  if (!ceilingOk || !counterOk || !redisDownDenied) {
    console.error('SOAK HARNESS FAILED');
    process.exit(1);
  }
  console.log('SOAK HARNESS PASSED');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
