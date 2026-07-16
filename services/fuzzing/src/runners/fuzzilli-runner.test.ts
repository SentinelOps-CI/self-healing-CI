import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { FuzzilliRunner } from './fuzzilli-runner';

describe('FuzzilliRunner', () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fuzzilli-test-'));
  });

  afterEach(async () => {
    await fs.remove(workDir);
  });

  it('buildInvocations uses node + harness argv when customHarnesses set', () => {
    const harnessRel = path.join('harnesses', 'js-fuzz.js');
    const runner = new FuzzilliRunner({
      target: 'js',
      maxIterations: 100,
      timeout: 5,
      maxMemory: 512,
      seedCorpus: ['seed1'],
      customHarnesses: [harnessRel],
    });

    const artifactDir = path.join(workDir, 'fuzzilli-artifacts');
    const invs = runner.buildInvocations(workDir, artifactDir);

    expect(invs).toHaveLength(1);
    expect(invs[0]!.file).toBe(process.execPath);
    expect(invs[0]!.args[0]).toBe(path.join(workDir, harnessRel));
    expect(invs[0]!.args).toContain('--max-iterations');
    expect(invs[0]!.args).toContain('100');
    expect(invs[0]!.args).toContain('--artifact-dir');
    expect(invs[0]!.args).toContain(artifactDir);
    expect(invs[0]!.args).toContain('--seed');
    expect(invs[0]!.args).toContain('seed1');
  });

  it('buildInvocations falls back to fuzzilli binary', () => {
    const runner = new FuzzilliRunner({
      target: 'jsc',
      maxIterations: 50,
      timeout: 10,
      maxMemory: 256,
      seedCorpus: [],
      customHarnesses: [],
    });

    const invs = runner.buildInvocations(workDir, path.join(workDir, 'out'));
    expect(invs).toHaveLength(1);
    expect(invs[0]!.file).toBe('fuzzilli');
    expect(invs[0]!.args).toEqual(
      expect.arrayContaining([
        '--target',
        'jsc',
        '--iterations',
        '50',
        '--storagePath',
      ])
    );
  });

  it('runs via injected execFile and captures crash artifacts', async () => {
    const artifactDir = path.join(workDir, 'fuzzilli-artifacts');
    await fs.ensureDir(artifactDir);
    await fs.writeFile(
      path.join(artifactDir, 'crash-001.js'),
      'throw new Error("boom")'
    );

    const execFile = jest.fn(async (file: string, args: readonly string[]) => {
      expect(file).toBe('fuzzilli');
      expect(args).toContain('--target');
      return { stdout: 'ok', stderr: '' };
    });

    const runner = new FuzzilliRunner(
      {
        target: 'jsc',
        maxIterations: 10,
        timeout: 2,
        maxMemory: 128,
        seedCorpus: [],
        customHarnesses: [],
      },
      { execFile }
    );

    const result = await runner.run(workDir, 'post-patch');
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(result.tool).toBe('fuzzilli');
    expect(result.crashes).toBeGreaterThanOrEqual(1);
    expect(result.success).toBe(false);
    expect(result.issues.some(i => i.type === 'crash')).toBe(true);
  });

  it('records timeout issues when exec is killed', async () => {
    const execFile = jest.fn(async () => {
      const err = new Error('spawn ETIMEDOUT') as NodeJS.ErrnoException;
      err.killed = true;
      throw err;
    });

    const runner = new FuzzilliRunner(
      {
        target: 'jsc',
        maxIterations: 10,
        timeout: 1,
        maxMemory: 128,
        seedCorpus: [],
        customHarnesses: [],
      },
      { execFile }
    );

    const result = await runner.run(workDir, 'pre-patch');
    expect(result.timeouts).toBe(1);
    expect(result.issues[0]?.type).toBe('timeout');
  });
});
