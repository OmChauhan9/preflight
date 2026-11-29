import { describe, expect, it, vi } from 'vitest';
import type {
  BenchClientMeta,
  BenchOptions,
  BenchReport,
} from '../src/bench/index.js';
import { runCli, type CliIo } from '../src/cli.js';
import type { OpenAICompatibleClientOptions } from '../src/clients/openai-compatible.js';
import type { LlmClient } from '../src/clients/types.js';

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
    provider: meta.provider,
    model: meta.model,
    baseUrl: meta.baseUrl,
    runTimestamp: '2026-01-01T00:00:00.000Z',
    casesDir: 'bench/cases',
    metrics: {
      totalCases: 2,
      failedCases: 1,
      passingCases: 1,
      caught: 1,
      commandCaught: 1,
      targetCaught: 1,
      missed: 0,
      falseAlarms: 0,
      allowlistRefusals: 0,
      errors: 0,
      medianWallMs: 1,
      p95WallMs: 1,
      medianThinkMs: 1,
      medianTokPerSec: 1,
    },
    cases: [],
  };
}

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
