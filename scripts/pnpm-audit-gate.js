#!/usr/bin/env node

/**
 * Blocking dependency audit gate (Phase 0 / VULN-012).
 *
 * pnpm 8's `pnpm audit` still hits the retired npm v1 audits endpoint (HTTP 410).
 * This script uses the bulk advisory API instead and fails on high/critical findings
 * unless listed in `.pnpm-audit-ignore`.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = process.cwd();
const AUDIT_LEVELS = new Set(['high', 'critical']);

function readIgnoreFile() {
  const ignorePath = path.join(ROOT, '.pnpm-audit-ignore');
  if (!fs.existsSync(ignorePath)) {
    return new Set();
  }
  const ids = new Set();
  for (const line of fs.readFileSync(ignorePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const id = trimmed.split(/\s+/)[0];
    if (id) {
      ids.add(id);
    }
  }
  return ids;
}

function collectPackagesFromLock() {
  const lockPath = path.join(ROOT, 'pnpm-lock.yaml');
  if (!fs.existsSync(lockPath)) {
    throw new Error('pnpm-lock.yaml not found');
  }
  const text = fs.readFileSync(lockPath, 'utf8');
  /** @type {Record<string, string[]>} */
  const payload = {};

  // Match packages: section entries like "  /lodash@4.17.21:" or "  lodash@4.17.21:"
  const re = /^\s{2}(?:\/)?(@?[^@\s:]+)@([^(:\s]+)/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    const name = m[1];
    const version = m[2];
    if (!name || !version || name.includes('/node_modules/')) {
      continue;
    }
    if (!payload[name]) {
      payload[name] = [];
    }
    if (!payload[name].includes(version)) {
      payload[name].push(version);
    }
  }

  return payload;
}

function postJson(url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = JSON.stringify(body);
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Content-Length': Buffer.byteLength(data),
        },
        timeout: 60_000,
      },
      res => {
        let raw = '';
        res.on('data', chunk => {
          raw += chunk;
        });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 400) {
            reject(
              new Error(
                `Audit API HTTP ${res.statusCode}: ${raw.slice(0, 300)}`
              )
            );
            return;
          }
          try {
            resolve(JSON.parse(raw));
          } catch (error) {
            reject(error);
          }
        });
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

async function main() {
  const ignore = readIgnoreFile();
  const packages = collectPackagesFromLock();
  const packageCount = Object.keys(packages).length;
  if (packageCount === 0) {
    console.error('[FAIL] No packages parsed from pnpm-lock.yaml');
    process.exit(1);
  }

  console.log(
    `[INFO] Auditing ${packageCount} packages via npm bulk advisory API...`
  );

  const advisories = await postJson(
    'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk',
    packages
  );

  /** @type {Array<{id: string, module: string, severity: string, title: string, url?: string}>} */
  const findings = [];

  for (const [moduleName, list] of Object.entries(advisories || {})) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (const adv of list) {
      const severity = String(adv.severity || '').toLowerCase();
      if (!AUDIT_LEVELS.has(severity)) {
        continue;
      }
      const id = String(
        adv.id ?? adv.ghsa ?? adv.url ?? `${moduleName}:${adv.title}`
      );
      findings.push({
        id,
        module: moduleName,
        severity,
        title: String(adv.title || 'Untitled advisory'),
        url: adv.url,
      });
    }
  }

  const actionable = findings.filter(f => {
    if (ignore.has(f.id) || ignore.has(String(f.id))) {
      console.warn(
        `[WARN] Ignored ${f.severity} ${f.id} (${f.module}) via .pnpm-audit-ignore`
      );
      return false;
    }
    // Also allow ignore by GHSA in title/url
    if (f.url && [...ignore].some(i => f.url.includes(i))) {
      return false;
    }
    return true;
  });

  if (actionable.length === 0) {
    console.log('[PASS] No high/critical advisories (after allowlist)');
    process.exit(0);
  }

  console.error('[FAIL] High/critical advisories found:');
  for (const f of actionable) {
    console.error(
      `  - [${f.severity}] ${f.module}: ${f.title} (${f.id})${f.url ? ` ${f.url}` : ''}`
    );
  }
  console.error(
    '\nDocument temporary exceptions in .pnpm-audit-ignore with justification and review date.'
  );
  process.exit(1);
}

main().catch(error => {
  const message = error && error.message ? error.message : String(error);
  console.error('[FAIL] Audit gate error:', message);
  if (/certificate|UNABLE_TO_VERIFY|CERT_/i.test(message)) {
    console.error(
      [
        '',
        'TLS trust failure talking to registry.npmjs.org.',
        'Fix the trust store (preferred): set NODE_EXTRA_CA_CERTS to your corp/MITM root CA PEM.',
        'Do NOT set NODE_TLS_REJECT_UNAUTHORIZED=0 in CI.',
        'See scripts/README.md (Lockfile / TLS notes).',
      ].join('\n')
    );
  }
  process.exit(1);
});
