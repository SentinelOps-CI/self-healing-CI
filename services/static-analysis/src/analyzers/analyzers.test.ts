import { describe, expect, it, jest } from '@jest/globals';
import type { ExecFileFn } from './types.js';
import { parseESLintJson, ESLintAnalyzer } from './eslint-analyzer.js';
import { parseClippyJsonLines, ClippyAnalyzer } from './clippy-analyzer.js';
import { parseRuffJson, RuffAnalyzer } from './ruff-analyzer.js';
import { parseSemgrepJson, SemgrepAnalyzer } from './semgrep-analyzer.js';
import { runAnalyzerCommand } from './run-command.js';
import { Severity, ToolType } from '../types.js';

describe('parseESLintJson', () => {
  it('maps eslint json results to AnalysisIssue', () => {
    const fixture = JSON.stringify([
      {
        filePath: '/repo/src/a.ts',
        messages: [
          {
            ruleId: 'no-unused-vars',
            severity: 2,
            message: "'x' is defined but never used.",
            line: 3,
            column: 7,
            fix: { range: [1, 2], text: '' },
          },
          {
            ruleId: 'semi',
            severity: 1,
            message: 'Missing semicolon.',
            line: 4,
            column: 2,
          },
        ],
      },
    ]);

    const issues = parseESLintJson(fixture);
    expect(issues).toHaveLength(2);
    expect(issues[0]).toMatchObject({
      tool: ToolType.ESLINT,
      severity: Severity.HIGH,
      file: '/repo/src/a.ts',
      line: 3,
      rule: 'no-unused-vars',
      fixable: true,
    });
    expect(issues[1]?.severity).toBe(Severity.MEDIUM);
  });

  it('returns empty for blank stdout', () => {
    expect(parseESLintJson('')).toEqual([]);
  });
});

describe('parseClippyJsonLines', () => {
  it('parses cargo message-format=json NDJSON', () => {
    const lines = [
      JSON.stringify({ reason: 'compiler-artifact', package_id: 'x' }),
      JSON.stringify({
        reason: 'compiler-message',
        message: {
          code: { code: 'clippy::unwrap_used' },
          level: 'warning',
          message: 'used `unwrap()` on a `Result` value',
          spans: [
            {
              file_name: 'src/lib.rs',
              line_start: 10,
              column_start: 5,
              is_primary: true,
              suggested_replacement: '?',
            },
          ],
        },
      }),
      JSON.stringify({
        reason: 'compiler-message',
        message: {
          code: null,
          level: 'note',
          message: 'secondary note',
          spans: [],
        },
      }),
    ].join('\n');

    const issues = parseClippyJsonLines(lines);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      tool: ToolType.RUST_CLIPPY,
      severity: Severity.MEDIUM,
      rule: 'clippy::unwrap_used',
      file: 'src/lib.rs',
      line: 10,
      suggestedFix: '?',
    });
  });
});

describe('parseRuffJson', () => {
  it('maps ruff diagnostics', () => {
    const fixture = JSON.stringify([
      {
        code: 'S105',
        message: 'Possible hardcoded password',
        filename: 'app.py',
        location: { row: 2, column: 1 },
        fix: null,
      },
      {
        code: 'E501',
        message: 'Line too long',
        filename: 'app.py',
        location: { row: 8, column: 89 },
        fix: { applicability: 'safe' },
      },
    ]);

    const issues = parseRuffJson(fixture);
    expect(issues).toHaveLength(2);
    expect(issues[0]).toMatchObject({
      tool: ToolType.RUFF,
      severity: Severity.HIGH,
      category: 'security',
      rule: 'S105',
    });
    expect(issues[1]?.severity).toBe(Severity.MEDIUM);
    expect(issues[1]?.fixable).toBe(true);
  });
});

describe('parseSemgrepJson', () => {
  it('maps semgrep results', () => {
    const fixture = JSON.stringify({
      results: [
        {
          check_id: 'javascript.lang.security.audit.xss',
          path: 'web.js',
          start: { line: 12, col: 3 },
          extra: {
            message: 'Potential XSS',
            severity: 'ERROR',
            metadata: { category: 'security' },
            fix: 'escape(userInput)',
          },
        },
      ],
    });

    const issues = parseSemgrepJson(fixture);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      tool: ToolType.SEMGREP,
      severity: Severity.HIGH,
      file: 'web.js',
      line: 12,
      category: 'security',
      suggestedFix: 'escape(userInput)',
    });
  });
});

describe('runAnalyzerCommand', () => {
  it('returns stdout when child exits non-zero with findings', async () => {
    const execFile: ExecFileFn = async () => {
      const err = Object.assign(new Error('Command failed: eslint'), {
        code: 1,
        stdout: '[{"filePath":"a.js","messages":[]}]',
        stderr: '',
      });
      throw err;
    };

    const result = await runAnalyzerCommand('eslint', ['--format', 'json'], {
      cwd: '/tmp',
      timeoutMs: 1000,
      execFile,
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('filePath');
  });

  it('rethrows spawn failures without stdout', async () => {
    const execFile: ExecFileFn = async () => {
      const err = Object.assign(new Error('spawn eslint ENOENT'), {
        code: 'ENOENT',
      });
      throw err;
    };

    await expect(
      runAnalyzerCommand('eslint', [], {
        cwd: '/tmp',
        timeoutMs: 1000,
        execFile,
      })
    ).rejects.toThrow(/ENOENT/);
  });
});

describe('analyzers with mocked exec', () => {
  it('ESLintAnalyzer builds argv without shell interpolation', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const execFile: ExecFileFn = async (file, args) => {
      calls.push({ file, args });
      return { stdout: '[]', stderr: '' };
    };

    const analyzer = new ESLintAnalyzer({}, execFile);
    await analyzer.analyze({
      workingDirectory: '/repo',
      files: ['/repo/src/a.ts', '/repo/readme.md'],
      timeoutMs: 5000,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(
      expect.arrayContaining(['--format', 'json', '--', '/repo/src/a.ts'])
    );
    expect(calls[0]?.args.some(a => a.includes(';'))).toBe(false);
  });

  it('ClippyAnalyzer skips when no Rust files', async () => {
    const execFile = jest.fn<ExecFileFn>();
    const analyzer = new ClippyAnalyzer(
      { deny: [], warn: [], allow: [], forbid: [] },
      execFile
    );
    const issues = await analyzer.analyze({
      workingDirectory: '/repo',
      files: ['/repo/a.ts'],
      timeoutMs: 5000,
    });
    expect(issues).toEqual([]);
    expect(execFile).not.toHaveBeenCalled();
  });

  it('RuffAnalyzer invokes ruff check with json output', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const execFile: ExecFileFn = async (file, args) => {
      calls.push({ file, args });
      return {
        stdout: JSON.stringify([
          {
            code: 'F401',
            message: 'unused import',
            filename: 'm.py',
            location: { row: 1, column: 1 },
          },
        ]),
        stderr: '',
      };
    };

    const analyzer = new RuffAnalyzer(
      {
        select: ['E', 'F'],
        ignore: [],
        lineLength: 100,
        targetVersion: 'py312',
      },
      execFile
    );
    const issues = await analyzer.analyze({
      workingDirectory: '/repo',
      files: ['/repo/m.py'],
      timeoutMs: 5000,
    });

    expect(calls[0]?.file).toBe('ruff');
    expect(calls[0]?.args.slice(0, 3)).toEqual([
      'check',
      '--output-format',
      'json',
    ]);
    expect(issues[0]?.rule).toBe('F401');
  });

  it('SemgrepAnalyzer passes --json and config via argv', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const execFile: ExecFileFn = async (file, args) => {
      calls.push({ file, args });
      return { stdout: '{"results":[]}', stderr: '' };
    };

    const analyzer = new SemgrepAnalyzer(
      {
        rules: ['p/ci'],
        severity: [],
        categories: [],
        excludePatterns: ['vendor'],
      },
      execFile
    );
    await analyzer.analyze({
      workingDirectory: '/repo',
      files: ['/repo/a.js'],
      timeoutMs: 5000,
    });

    expect(calls[0]?.file).toBe('semgrep');
    expect(calls[0]?.args).toEqual(
      expect.arrayContaining([
        '--json',
        '--config',
        'p/ci',
        '--exclude',
        'vendor',
        '--',
        '/repo/a.js',
      ])
    );
  });
});
