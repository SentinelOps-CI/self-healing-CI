import { afterEach, describe, expect, it } from '@jest/globals';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { LeanClient } from './lean-client.js';

describe('LeanClient validateProofFiles sorry policy', () => {
  let tmp: string;

  afterEach(async () => {
    if (tmp) await fs.remove(tmp).catch(() => undefined);
  });

  it('rejects proof files containing sorry when LEAN_ALLOW_SORRY is off', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lean-sorry-'));
    await fs.writeFile(
      path.join(tmp, 'Bad.lean'),
      'theorem t : True := by sorry\n'
    );

    const prev = process.env['LEAN_ALLOW_SORRY'];
    delete process.env['LEAN_ALLOW_SORRY'];

    const client = new LeanClient({
      workspacePath: tmp,
      config: { allowSorry: false },
    });

    const result = await client.validateProofFiles({
      repository: 'a/b',
      headSha: 'abc',
      branch: 'main',
      installationId: 0,
      proofFiles: ['Bad.lean'],
      timeout: 1000,
    });

    expect(result.success).toBe(false);
    expect(result.summary.sorry).toBe(1);
    expect(result.validatedTheorems).toHaveLength(0);

    if (prev === undefined) delete process.env['LEAN_ALLOW_SORRY'];
    else process.env['LEAN_ALLOW_SORRY'] = prev;
  });

  it('allows sorry only when allowSorry is true', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lean-sorry-allow-'));
    await fs.writeFile(
      path.join(tmp, 'Dev.lean'),
      'theorem t : True := by sorry\n'
    );

    const client = new LeanClient({
      workspacePath: tmp,
      config: {
        allowSorry: true,
        // Point at a non-existent binary so lean itself fails closed after policy pass
        leanPath: path.join(tmp, 'no-such-lean-binary'),
      },
    });

    const result = await client.validateProofFiles({
      repository: 'a/b',
      headSha: 'abc',
      branch: 'main',
      installationId: 0,
      proofFiles: ['Dev.lean'],
      timeout: 1000,
    });

    // Policy allows sorry through; missing lean binary → error, not silent success
    expect(result.summary.sorry).toBe(0);
    expect(result.success).toBe(false);
  });
});
