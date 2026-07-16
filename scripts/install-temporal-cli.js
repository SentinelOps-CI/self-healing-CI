#!/usr/bin/env node

/**
 * Install Temporal CLI from GitHub Releases (not temporal.download).
 *
 * Prefer this path in CI and corp environments where temporal.download may
 * fail TLS/MITM interception. Never disables TLS verification.
 *
 * Usage:
 *   node scripts/install-temporal-cli.js
 *   node scripts/install-temporal-cli.js --version=1.7.2 --dir=$HOME/.temporalio/bin
 *
 * Env:
 *   TEMPORAL_CLI_VERSION  — default 1.7.2
 *   TEMPORAL_CLI_INSTALL_DIR — default ~/.temporalio/bin
 *   NODE_EXTRA_CA_CERTS — preferred corp root CA when TLS interception is present
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const { execFileSync } = require('child_process');
const os = require('os');

const DEFAULT_VERSION = '1.7.2';

function parseArgs(argv) {
  const out = {
    version: process.env.TEMPORAL_CLI_VERSION || DEFAULT_VERSION,
    dir:
      process.env.TEMPORAL_CLI_INSTALL_DIR ||
      path.join(os.homedir(), '.temporalio', 'bin'),
  };
  for (const arg of argv) {
    if (arg.startsWith('--version=')) {
      out.version = arg.slice('--version='.length);
    } else if (arg.startsWith('--dir=')) {
      out.dir = arg.slice('--dir='.length);
    }
  }
  return out;
}

function platformAsset(version) {
  const platform = process.platform;
  const arch = process.arch;
  let osName;
  let archName;
  let ext = 'tar.gz';

  if (platform === 'linux') {
    osName = 'linux';
  } else if (platform === 'darwin') {
    osName = 'darwin';
  } else if (platform === 'win32') {
    osName = 'windows';
    ext = 'zip';
  } else {
    throw new Error(`Unsupported platform: ${platform}`);
  }

  if (arch === 'x64') {
    archName = 'amd64';
  } else if (arch === 'arm64') {
    archName = 'arm64';
  } else {
    throw new Error(`Unsupported arch: ${arch}`);
  }

  const name = `temporal_cli_${version}_${osName}_${archName}.${ext}`;
  const url = `https://github.com/temporalio/cli/releases/download/v${version}/${name}`;
  return { name, url, ext };
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const get = (target, redirectsLeft) => {
      https
        .get(target, res => {
          if (
            res.statusCode &&
            res.statusCode >= 300 &&
            res.statusCode < 400 &&
            res.headers.location &&
            redirectsLeft > 0
          ) {
            res.resume();
            get(res.headers.location, redirectsLeft - 1);
            return;
          }
          if (res.statusCode !== 200) {
            reject(
              new Error(`Download failed HTTP ${res.statusCode} for ${target}`)
            );
            res.resume();
            return;
          }
          res.pipe(file);
          file.on('finish', () => {
            file.close(() => resolve());
          });
        })
        .on('error', reject);
    };
    get(url, 5);
  });
}

function extract(archivePath, ext, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (ext === 'zip') {
    if (process.platform === 'win32') {
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
        ],
        { stdio: 'inherit' }
      );
    } else {
      execFileSync('unzip', ['-o', archivePath, '-d', destDir], {
        stdio: 'inherit',
      });
    }
  } else {
    execFileSync('tar', ['-xzf', archivePath, '-C', destDir], {
      stdio: 'inherit',
    });
  }
}

async function main() {
  const { version, dir } = parseArgs(process.argv.slice(2));
  const { name, url, ext } = platformAsset(version);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'temporal-cli-'));
  const archivePath = path.join(tmpDir, name);

  console.log(`[INFO] Installing Temporal CLI v${version}`);
  console.log(`[INFO] Source: ${url}`);
  console.log(`[INFO] Dest:   ${dir}`);
  if (!process.env.NODE_EXTRA_CA_CERTS) {
    console.log(
      '[INFO] Tip: set NODE_EXTRA_CA_CERTS to your corp root CA if TLS verify fails.'
    );
  }

  try {
    await download(url, archivePath);
    extract(archivePath, ext, dir);

    const binName = process.platform === 'win32' ? 'temporal.exe' : 'temporal';
    const binPath = path.join(dir, binName);
    if (!fs.existsSync(binPath)) {
      // Some archives nest the binary; search one level.
      const entries = fs.readdirSync(dir);
      const found = entries.find(e => e === binName || e === 'temporal');
      if (!found) {
        throw new Error(`Extracted archive but ${binName} not found in ${dir}`);
      }
    }

    try {
      execFileSync(binPath, ['--version'], { stdio: 'inherit' });
    } catch {
      console.warn(
        `[WARN] temporal binary at ${binPath} could not run '--version'; PATH may need ${dir}`
      );
    }

    console.log(`[PASS] Temporal CLI installed: ${binPath}`);
    console.log(`Export PATH or set TEMPORAL_CLI_PATH=${binPath}`);
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    console.error(`[FAIL] ${message}`);
    if (/certificate|UNABLE_TO_VERIFY|CERT_/i.test(message)) {
      console.error(
        [
          '',
          'TLS trust failure talking to GitHub Releases.',
          'Fix the trust store (preferred): set NODE_EXTRA_CA_CERTS to your corp/MITM root CA PEM.',
          'Do NOT set NODE_TLS_REJECT_UNAUTHORIZED=0 in CI.',
          'See scripts/README.md (Lockfile / TLS notes).',
        ].join('\n')
      );
    }
    process.exit(1);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}

main();
