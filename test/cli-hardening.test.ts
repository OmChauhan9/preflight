import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BenchClientMeta,
  BenchOptions,
  BenchReport,
} from '../src/bench/index.js';
import { runCli, type CliIo } from '../src/cli.js';
import type { OpenAICompatibleClientOptions } from '../src/clients/openai-compatible.js';
import type { LlmClient } from '../src/clients/types.js';
import { collectGitDiff, GatherGitError } from '../src/gather/index.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'preflight-cli-hardening-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createCapturedIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    },
  };
}

function createFakeClient(options: OpenAICompatibleClientOptions = {}): LlmClient {
  return {
    provider: options.provider ?? 'ollama',
    model: options.model ?? 'qwen2.5-coder:7b',
    baseUrl: 'http://localhost:11434/v1',
    chatCompletion: () => Promise.reject(new Error('chatCompletion must not be called')),
  };
}

function makeBenchReport(meta: BenchClientMeta): BenchReport {
  return {
    mode: 'triage',
    strategy: 'llm',
    commandSource: 'workflows',
    provider: meta.provider,
    model: meta.model,
    baseUrl: meta.baseUrl,
    runTimestamp: '2026-01-01T00:00:00.000Z',
    casesDir: 'bench/cases',
    metrics: {
      totalCases: 2,
      failedCases: 1,
      passingCases: 1,
      catchableFailing: 1,
      uncatchableFailing: 0,
      caught: 1,
      commandCaught: 1,
      targetCaught: 1,
      missed: 0,
      falseAlarms: 0,
      recall: 1,
      falseAlarmRate: 0,
      precision: 1,
      allowlistRefusals: 0,
      noChecksRun: 0,
      allowedCommandsProposed: 2,
      errors: 0,
      medianWallMs: 1,
      p95WallMs: 1,
      medianThinkMs: 1,
      medianTokPerSec: 1,
    },
    cases: [],
  };
}

describe('[S1] bench exit codes and messages for runs that wrote nothing', () => {
  function reportWith(
    meta: BenchClientMeta,
    overrides: Partial<BenchReport['metrics']>,
    extra: Partial<BenchReport> = {},
  ): BenchReport {
    const base = makeBenchReport(meta);
    return { ...base, metrics: { ...base.metrics, ...overrides }, ...extra };
  }

  it('exits 1 and explains when zero cases matched the filters', async () => {
    const captured = createCapturedIo();
    const code = await runCli(['bench', '--status', 'pass', '--out', 'out'], captured.io, {
      cwd: '/repo',
      env: {},
      createClient: (opts) => createFakeClient(opts),
      runBenchFn: (_options, _client, meta) =>
        Promise.resolve(
          reportWith(
            meta,
            { totalCases: 0, failedCases: 0, passingCases: 0, caught: 0, commandCaught: 0, targetCaught: 0 },
            { outputNotWritten: 'summary.md and results.json were not written: no benchmark cases matched the given filters' },
          ),
        ),
    });

    expect(code).toBe(1);
    expect(captured.stderr.join('\n')).toMatch(/No benchmark cases matched/);
    expect(captured.stdout.join('\n')).toContain('Output not written');
  });

  it('exits 1 on zero matched cases even without --out, and keeps --json parseable', async () => {
    const captured = createCapturedIo();
    const code = await runCli(['bench', '--json'], captured.io, {
      cwd: '/repo',
      env: {},
      createClient: (opts) => createFakeClient(opts),
      runBenchFn: (_options, _client, meta) =>
        Promise.resolve(reportWith(meta, { totalCases: 0, failedCases: 0, passingCases: 0 })),
    });

    expect(code).toBe(1);
    expect(captured.stderr.join('\n')).toMatch(/No benchmark cases matched/);
    const parsed = JSON.parse(captured.stdout.join('\n')) as BenchReport;
    expect(parsed.metrics.totalCases).toBe(0);
  });

  it('prints why nothing was written and exits 1 when a case errored', async () => {
    const captured = createCapturedIo();
    const code = await runCli(['bench', '--out', 'out'], captured.io, {
      cwd: '/repo',
      env: {},
      createClient: (opts) => createFakeClient(opts),
      runBenchFn: (_options, _client, meta) =>
        Promise.resolve(
          reportWith(
            meta,
            { errors: 1 },
            { outputNotWritten: 'summary.md and results.json were not written: 1 of 2 cases errored' },
          ),
        ),
    });

    expect(code).toBe(1);
    expect(captured.stdout.join('\n')).toContain(
      'Output not written: summary.md and results.json were not written: 1 of 2 cases errored',
    );
  });

  it('still exits 0 for a clean run', async () => {
    const captured = createCapturedIo();
    const code = await runCli(['bench'], captured.io, {
      cwd: '/repo',
      env: {},
      createClient: (opts) => createFakeClient(opts),
      runBenchFn: (_options, _client, meta) => Promise.resolve(makeBenchReport(meta)),
    });
    expect(code).toBe(0);
    expect(captured.stderr).toEqual([]);
  });
});

describe('[S6] bench --language is validated like --status', () => {
  it.each(['rust', 'go', 'ruby', 'js', 'py', 'java script'])(
    'rejects --language %s without running the benchmark',
    async (language) => {
      const captured = createCapturedIo();
      const runBenchFn = vi.fn(
        (_options: BenchOptions, _client: LlmClient, meta: BenchClientMeta) =>
          Promise.resolve(makeBenchReport(meta)),
      );

      const code = await runCli(['bench', '--language', language], captured.io, {
        cwd: '/repo',
        env: {},
        createClient: (opts) => createFakeClient(opts),
        runBenchFn,
      });

      expect(code).toBe(1);
      expect(runBenchFn).not.toHaveBeenCalled();
      expect(captured.stdout).toEqual([]);
      const stderr = captured.stderr.join('\n');
      expect(stderr).toContain('Invalid value for --language');
      expect(stderr).toContain('javascript, typescript, python');
    },
  );

  it('rejects the = form as well', async () => {
    const captured = createCapturedIo();
    const code = await runCli(['bench', '--language=rust'], captured.io, {
      cwd: '/repo',
      env: {},
      createClient: (opts) => createFakeClient(opts),
    });
    expect(code).toBe(1);
    expect(captured.stderr.join('\n')).toContain('Invalid value for --language');
  });

  it.each([
    ['javascript', 'javascript'],
    ['typescript', 'typescript'],
    ['python', 'python'],
    ['Python', 'python'],
    ['TYPESCRIPT', 'typescript'],
    [' javascript ', 'javascript'],
  ])('accepts --language %j and forwards %j', async (input, expected) => {
    const captured = createCapturedIo();
    let seen: BenchOptions | undefined;

    const code = await runCli(['bench', '--language', input], captured.io, {
      cwd: '/repo',
      env: {},
      createClient: (opts) => createFakeClient(opts),
      runBenchFn: (options, _client, meta) => {
        seen = options;
        return Promise.resolve(makeBenchReport(meta));
      },
    });

    expect(code).toBe(0);
    expect(seen?.language).toBe(expected);
    expect(captured.stderr).toEqual([]);
  });

  it('documents the supported languages in --help', async () => {
    const captured = createCapturedIo();
    const code = await runCli(['bench', '--help'], captured.io);
    expect(code).toBe(0);
    expect(captured.stdout.join('\n')).toContain('javascript, typescript, python');
  });
});

describe('[S7] running outside a git repository says so', () => {
  it('collectGitDiff reports "not a git repository" instead of a base-ref problem', () => {
    const dir = createTempDir();
    let error: unknown;
    try {
      collectGitDiff({ cwd: dir });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(GatherGitError);
    const message = (error as Error).message;
    expect(message).toMatch(/not a git repository/i);
    expect(message).not.toMatch(/Could not detect a valid base ref/);
  });

  it('also covers an explicit --base ref', () => {
    const dir = createTempDir();
    let message = '';
    try {
      collectGitDiff({ cwd: dir, baseRef: 'main' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/not a git repository/i);
    expect(message).not.toMatch(/Invalid base ref/);
  });

  it('`preflight check` prints the clear message and exits 1', async () => {
    const dir = createTempDir();
    const captured = createCapturedIo();
    const code = await runCli(['check'], captured.io, {
      cwd: dir,
      env: {},
      createClient: (opts) => createFakeClient(opts),
    });
    expect(code).toBe(1);
    expect(captured.stdout).toEqual([]);
    const stderr = captured.stderr.join('\n');
    expect(stderr).toMatch(/not a git repository/i);
    expect(stderr).not.toMatch(/Could not detect a valid base ref/);
  });

  it('keeps the base-ref message for a real repository that has no commits yet', () => {
    const dir = createTempDir();
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
    let message = '';
    try {
      collectGitDiff({ cwd: dir });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/Could not detect a valid base ref/);
    expect(message).not.toMatch(/not a git repository/i);
  });
});
