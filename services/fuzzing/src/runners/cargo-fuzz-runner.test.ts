import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { CargoFuzzRunner } from './cargo-fuzz-runner';

describe('CargoFuzzRunner', () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cargo-fuzz-test-'));
  });

  afterEach(async () => {
    await fs.remove(workDir);
  });

  it('buildArgs uses argv array with validated target', () => {
    const runner = new CargoFuzzRunner({
      targets: ['parse'],
      maxLen: 128,
      timeout: 5,
      runs: 10,
      corpusDir: 'fuzz/corpus',
      artifactDir: 'fuzz/artifacts',
      seedCorpus: [],
    });

    const args = runner.buildArgs('parse', path.join(workDir, 'artifacts'));
    expect(args[0]).toBe('fuzz');
    expect(args[1]).toBe('run');
    expect(args[2]).toBe('parse');
    expect(args).toContain('--');
    expect(args).toContain('-max_len=128');
    expect(args).toContain('-timeout=5');
    expect(args).toContain('-runs=10');
    expect(args.some(a => a.startsWith('-artifact_prefix='))).toBe(true);
  });

  it('rejects unsafe target names in buildArgs', () => {
    const runner = new CargoFuzzRunner({
      targets: ['ok'],
      maxLen: 128,
      timeout: 5,
      runs: 10,
      corpusDir: 'fuzz/corpus',
      artifactDir: 'fuzz/artifacts',
      seedCorpus: [],
    });
    expect(() => runner.buildArgs('../evil', workDir)).toThrow(/Invalid/);
  });

  it('runs cargo via injected execFile and captures crash artifacts', async () => {
    const artifactDir = path.join(workDir, 'fuzz', 'artifacts', 'parse');
    await fs.ensureDir(artifactDir);
    await fs.writeFile(
      path.join(artifactDir, 'crash-deadbeef'),
      Buffer.from([1, 2, 3])
    );

    const execFile = jest.fn(async (file: string, args: readonly string[]) => {
      expect(file).toBe('cargo');
      expect(args[0]).toBe('fuzz');
      return { stdout: 'Done', stderr: '' };
    });

    const runner = new CargoFuzzRunner(
      {
        targets: ['parse'],
        maxLen: 64,
        timeout: 1,
        runs: 5,
        corpusDir: 'fuzz/corpus',
        artifactDir: 'fuzz/artifacts',
        seedCorpus: [],
      },
      { execFile }
    );

    const result = await runner.run(workDir, 'post-patch');

    expect(execFile).toHaveBeenCalledTimes(1);
    expect(result.tool).toBe('cargo-fuzz');
    expect(result.crashes).toBeGreaterThanOrEqual(1);
    expect(result.success).toBe(false);
    expect(result.issues.some(i => i.type === 'crash')).toBe(true);
  });

  it('returns structured failure when cargo exits non-zero', async () => {
    const execFile = jest.fn(async () => {
      const err = new Error('cargo fuzz exited 1');
      throw err;
    });

    const runner = new CargoFuzzRunner(
      {
        targets: ['parse'],
        maxLen: 64,
        timeout: 1,
        runs: 5,
        corpusDir: 'fuzz/corpus',
        artifactDir: 'fuzz/artifacts',
        seedCorpus: [],
      },
      { execFile }
    );

    const result = await runner.run(workDir, 'pre-patch');
    expect(result.success).toBe(false);
    expect(result.crashes).toBeGreaterThanOrEqual(1);
    expect(result.issues[0]?.type).toBe('crash');
  });

  it('reports missing targets without invoking cargo', async () => {
    const execFile = jest.fn();
    const runner = new CargoFuzzRunner(
      {
        targets: [],
        maxLen: 64,
        timeout: 1,
        runs: 5,
        corpusDir: 'fuzz/corpus',
        artifactDir: 'fuzz/artifacts',
        seedCorpus: [],
      },
      { execFile }
    );

    const result = await runner.run(workDir, 'pre-patch');
    expect(execFile).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.issues[0]?.message).toMatch(/No cargo-fuzz targets/);
  });
});
