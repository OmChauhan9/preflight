import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GhCommandError,
  type BenchOptions,
  type BenchReport,
  type GhExecFn,
} from '../src/bench/index.js';
import { runCli, type CliIo } from '../src/cli.js';
import type { LlmClient } from '../src/clients/types.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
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

function makeReport(overrides: Partial<BenchReport> = {}): BenchReport {
  return {
    mode: 'triage',
    strategy: 'no-llm-baseline',
    commandSource: 'workflows',
    provider: 'none',
    model: 'no-llm-baseline',
    baseUrl: '',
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
      falseAlarms: 1,
      recall: 1,
      falseAlarmRate: 1,
      precision: 0.5,
      allowlistRefusals: 0,
      noChecksRun: 0,
      allowedCommandsProposed: 4,
      errors: 0,
      medianWallMs: null,
      p95WallMs: null,
      medianThinkMs: null,
      medianTokPerSec: null,
    },
    cases: [],
    ...overrides,
  };
}

const throwingClientFactory = (): LlmClient => {
  throw new Error('createClient must not be called');
};

describe('preflight bench CLI: command source, cache and no-LLM flags', () => {
  it('defaults to the real workflows and forwards --workflows-cache as a resolved path', async () => {
    const captured = createCapturedIo();
    let seen: BenchOptions | undefined;

    const code = await runCli(['bench', '--workflows-cache', 'cache-dir'], captured.io, {
      cwd: '/repo',
      env: {},
      createClient: () => ({
        provider: 'ollama',
        model: 'qwen2.5-coder:7b',
        baseUrl: 'http://localhost:11434/v1',
        chatCompletion: () => Promise.reject(new Error('unused')),
      }),
      runBenchFn: (options) => {
        seen = options;
        return Promise.resolve(makeReport({ strategy: 'llm', provider: 'ollama' }));
      },
    });

    expect(code).toBe(0);
    expect(seen?.commandSource).toBe('workflows');
    expect(seen?.workflowsCacheDir).toBe(path.resolve('/repo', 'cache-dir'));
  });

  it('maps --baseline table to the legacy command source and rejects unknown values', async () => {
    const captured = createCapturedIo();
    let seen: BenchOptions | undefined;
    const runBenchFn = vi.fn((options: BenchOptions) => {
      seen = options;
      return Promise.resolve(makeReport({ strategy: 'llm', commandSource: 'table' }));
    });
    const deps = {
      cwd: '/repo',
      env: {},
      createClient: (): LlmClient => ({
        provider: 'ollama',
        model: 'm',
        baseUrl: 'http://localhost:11434/v1',
        chatCompletion: () => Promise.reject(new Error('unused')),
      }),
      runBenchFn,
    };

    expect(await runCli(['bench', '--baseline', 'table'], captured.io, deps)).toBe(0);
    expect(seen?.commandSource).toBe('table');
    expect(captured.stdout.join('\n')).toContain('LEGACY');

    const bad = createCapturedIo();
    expect(await runCli(['bench', '--baseline', 'bogus'], bad.io, deps)).toBe(1);
    expect(bad.stderr.join('\n')).toMatch(/Invalid value for --baseline: "bogus".*workflows, table/);
    expect(runBenchFn).toHaveBeenCalledTimes(1);
  });

  it('rejects --workflows-cache together with --baseline table', async () => {
    const captured = createCapturedIo();
    const code = await runCli(
      ['bench', '--baseline', 'table', '--workflows-cache', 'x'],
      captured.io,
      { cwd: '/repo', env: {}, createClient: throwingClientFactory },
    );
    expect(code).toBe(1);
    expect(captured.stderr.join('\n')).toMatch(/--workflows-cache cannot be combined with --baseline table/);
  });

  it('--no-llm runs the baseline without creating a client or loading any env file', async () => {
    const captured = createCapturedIo();
    const loadEnvFn = vi.fn();
    let seen: BenchOptions | undefined;
    const runBaselineBenchFn = vi.fn((options: BenchOptions) => {
      seen = options;
      return Promise.resolve(makeReport());
    });
    const runBenchFn = vi.fn();

    const code = await runCli(['bench', '--no-llm', '--out', 'out-dir'], captured.io, {
      cwd: '/repo',
      env: {},
      loadEnvFn,
      createClient: throwingClientFactory,
      runBenchFn,
      runBaselineBenchFn,
    });

    expect(code).toBe(0);
    expect(runBaselineBenchFn).toHaveBeenCalledTimes(1);
    expect(runBenchFn).not.toHaveBeenCalled();
    expect(loadEnvFn).not.toHaveBeenCalled();
    expect(seen?.commandSource).toBe('workflows');
    expect(seen?.outDir).toBe(path.resolve('/repo', 'out-dir'));
    const output = captured.stdout.join('\n');
    expect(output).toContain('no-LLM baseline');
    expect(output).toContain('Recall (caught / catchable)');
    expect(captured.stderr).toEqual([]);
  });

  it('--no-llm --json emits the baseline report and keeps the exit-code contract', async () => {
    const captured = createCapturedIo();
    const code = await runCli(['bench', '--no-llm', '--json'], captured.io, {
      cwd: '/repo',
      env: {},
      createClient: throwingClientFactory,
      runBaselineBenchFn: () => Promise.resolve(makeReport()),
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(captured.stdout.join('\n')) as BenchReport;
    expect(parsed.strategy).toBe('no-llm-baseline');
    expect(parsed.metrics.precision).toBe(0.5);

    const errored = createCapturedIo();
    expect(
      await runCli(['bench', '--no-llm'], errored.io, {
        cwd: '/repo',
        env: {},
        createClient: throwingClientFactory,
        runBaselineBenchFn: () =>
          Promise.resolve(makeReport({ metrics: { ...makeReport().metrics, errors: 1 } })),
      }),
    ).toBe(1);

    const empty = createCapturedIo();
    expect(
      await runCli(['bench', '--no-llm'], empty.io, {
        cwd: '/repo',
        env: {},
        createClient: throwingClientFactory,
        runBaselineBenchFn: () =>
          Promise.resolve(makeReport({ metrics: { ...makeReport().metrics, totalCases: 0 } })),
      }),
    ).toBe(1);
    expect(empty.stderr.join('\n')).toMatch(/No benchmark cases matched/);
  });

  it('rejects --no-llm combined with model flags or an env file, and outside the bench command', async () => {
    for (const extra of [['--provider', 'gemini'], ['--model', 'm'], ['--think'], ['--delay', '10'], ['--env-file', 'x.env']]) {
      const captured = createCapturedIo();
      const code = await runCli(['bench', '--no-llm', ...extra], captured.io, {
        cwd: '/repo',
        env: {},
        createClient: throwingClientFactory,
        loadEnvFn: () => {
          throw new Error('env must not be read');
        },
      });
      expect(code).toBe(1);
      expect(captured.stderr.join('\n')).toContain(`${extra[0] ?? ''} cannot be combined with --no-llm`);
    }

    const check = createCapturedIo();
    expect(await runCli(['check', '--no-llm'], check.io, { cwd: '/repo', env: {} })).toBe(1);
    expect(check.stderr.join('\n')).toMatch(/--no-llm not supported for "check"/);
  });

  it('documents the new flags in --help', async () => {
    const captured = createCapturedIo();
    expect(await runCli(['--help'], captured.io)).toBe(0);
    const help = captured.stdout.join('\n');
    expect(help).toContain('--baseline <workflows|table>');
    expect(help).toContain('LEGACY');
    expect(help).toContain('--workflows-cache <dir>');
    expect(help).toContain('--no-llm');
  });

  it('end to end: --no-llm over a case directory with a mocked gh writes the baseline files', async () => {
    const root = createTempDir('preflight-bench-cli-e2e-');
    const casesDir = path.join(root, 'cases');
    const outDir = path.join(root, 'out');
    const cacheDir = path.join(createTempDir('preflight-bench-cli-cache-'), 'cache');
    mkdirSync(casesDir, { recursive: true });
    const sha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    writeFileSync(
      path.join(casesDir, '01.json'),
      JSON.stringify({
        id: 'fail-e2e',
        status: 'fail',
        repo: 'expressjs/express',
        pr: 1,
        pr_url: 'https://github.com/expressjs/express/pull/1',
        language: 'javascript',
        base_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        head_sha: sha,
        workflow_file: '.github/workflows/ci.yml',
        run_id: 1,
        run_url: 'https://github.com/expressjs/express/actions/runs/1',
        failing_job: 'test',
        failing_command: 'npm run test-ci',
        log_excerpt: 'Error',
        changed_files: ['lib/application.js'],
        root_cause_label: 'unit_test: lib/application.js failed',
        label_verified: { checked_against_log: true, checked_against_diff: true, notes: 'ok' },
      }),
      'utf8',
    );
    const yaml = 'name: ci\njobs:\n  test:\n    steps:\n      - run: npm run test-ci\n';
    const ghExec: GhExecFn = (args) => {
      const endpoint = args[args.length - 1] ?? '';
      if (endpoint === 'rate_limit') {
        return Promise.resolve('{}');
      }
      if (endpoint.includes('/ci.yml?')) {
        return Promise.resolve(yaml);
      }
      return Promise.resolve(JSON.stringify([{ name: 'ci.yml', type: 'file', path: '.github/workflows/ci.yml' }]));
    };

    const captured = createCapturedIo();
    const code = await runCli(
      ['bench', '--no-llm', '--cases-dir', casesDir, '--workflows-cache', cacheDir, '--out', outDir],
      captured.io,
      { cwd: root, env: {}, createClient: throwingClientFactory, ghExec },
    );

    expect(code).toBe(0);
    const results = JSON.parse(readFileSync(path.join(outDir, 'results.json'), 'utf8')) as BenchReport;
    expect(results.strategy).toBe('no-llm-baseline');
    expect(results.metrics.caught).toBe(1);
    expect(results.cases[0]?.allowedCommands).toEqual(['npm run test-ci']);
    expect(readFileSync(path.join(outDir, 'summary.md'), 'utf8')).toContain('no-LLM baseline');
  });

  it('exits 1 with the clear gh error when gh is missing', async () => {
    const root = createTempDir('preflight-bench-cli-nogh-');
    const casesDir = path.join(root, 'cases');
    mkdirSync(casesDir, { recursive: true });
    writeFileSync(
      path.join(casesDir, '01.json'),
      JSON.stringify({
        id: 'pass-nogh',
        status: 'pass',
        repo: 'expressjs/express',
        pr: 2,
        pr_url: 'https://github.com/expressjs/express/pull/2',
        language: 'javascript',
        base_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        head_sha: 'cccccccccccccccccccccccccccccccccccccccc',
        workflow_file: '.github/workflows/ci.yml',
        run_id: 2,
        run_url: 'https://github.com/expressjs/express/actions/runs/2',
        failing_job: null,
        failing_command: null,
        log_excerpt: null,
        changed_files: ['lib/response.js'],
        root_cause_label: 'passing: tweak',
        label_verified: { checked_against_log: true, checked_against_diff: true, notes: 'ok' },
      }),
      'utf8',
    );
    const missingGh: GhExecFn = () =>
      Promise.reject(new GhCommandError('spawn gh ENOENT', { exitCode: null, stderr: '', code: 'ENOENT' }));

    const captured = createCapturedIo();
    const code = await runCli(
      [
        'bench',
        '--no-llm',
        '--cases-dir',
        casesDir,
        '--workflows-cache',
        path.join(createTempDir('preflight-bench-cli-cache-'), 'cache'),
      ],
      captured.io,
      { cwd: root, env: {}, createClient: throwingClientFactory, ghExec: missingGh },
    );

    expect(code).toBe(1);
    expect(captured.stderr.join('\n')).toMatch(/Error: GitHub CLI \(`gh`\) was not found/);
  });
});
