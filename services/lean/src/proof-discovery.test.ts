import { afterEach, describe, expect, it } from '@jest/globals';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { discoverProofFiles } from './proof-discovery.js';

describe('discoverProofFiles', () => {
  let tmp: string;

  afterEach(async () => {
    if (tmp) await fs.remove(tmp).catch(() => undefined);
  });

  async function makeTmp(): Promise<string> {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lean-discover-'));
    return tmp;
  }

  it('returns none for missing workspace', async () => {
    const r = await discoverProofFiles({
      workspaceRoot: path.join(os.tmpdir(), 'does-not-exist-lean-xyz'),
    });
    expect(r.source).toBe('none');
    expect(r.proofFiles).toEqual([]);
  });

  it('prefers diagnosis metadata paths that exist', async () => {
    const root = await makeTmp();
    await fs.ensureDir(path.join(root, 'Proofs'));
    await fs.writeFile(
      path.join(root, 'Proofs', 'Foo.lean'),
      'theorem t : True := by trivial\n'
    );

    const r = await discoverProofFiles({
      workspaceRoot: root,
      diagnosisProofFiles: ['Proofs/Foo.lean', '../escape.lean'],
    });
    expect(r.source).toBe('diagnosis');
    expect(r.proofFiles).toEqual(['Proofs/Foo.lean']);
  });

  it('reads .self-healing/proofs.json when diagnosis empty', async () => {
    const root = await makeTmp();
    await fs.ensureDir(path.join(root, 'Proofs'));
    await fs.writeFile(path.join(root, 'Proofs', 'Bar.lean'), '-- bar\n');
    await fs.ensureDir(path.join(root, '.self-healing'));
    await fs.writeJson(path.join(root, '.self-healing', 'proofs.json'), {
      proofFiles: ['Proofs/Bar.lean'],
    });

    const r = await discoverProofFiles({ workspaceRoot: root });
    expect(r.source).toBe('config');
    expect(r.proofFiles).toEqual(['Proofs/Bar.lean']);
  });

  it('falls back to Proofs/**/*.lean lake layout', async () => {
    const root = await makeTmp();
    await fs.ensureDir(path.join(root, 'Proofs', 'Nested'));
    await fs.writeFile(path.join(root, 'Proofs', 'Nested', 'A.lean'), '-- a\n');

    const r = await discoverProofFiles({ workspaceRoot: root });
    expect(r.source).toBe('lake-layout');
    expect(r.proofFiles).toEqual(['Proofs/Nested/A.lean']);
  });
});
