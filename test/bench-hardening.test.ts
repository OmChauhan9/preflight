import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatBenchReport,
  runBench,
  type BenchCase,
  type BenchClientMeta,
  type BenchOptions,
} from '../src/bench/index.js';
import type { ChatCompletionResult, LlmClient } from '../src/clients/types.js';
import type { ThinkOutput } from '../src/think/index.js';

const tempDirs: string[] = [];

function createTempDir(prefix = 'preflight-bench-hardening-'): string {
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

const META: BenchClientMeta = {
  provider: 'ollama',
  model: 'qwen2.5-coder:7b',
  baseUrl: 'http://localhost:11434/v1',
};

function makeCase(id: string, status: 'fail' | 'pass' = 'fail'): BenchCase {
  return {
    id,
    status,
    repo: 'acme/widgets',
    pr: 42,
    pr_url: 'https://github.com/acme/widgets/pull/42',
    language: 'javascript',
    base_sha: 'a'.repeat(40),
    head_sha: 'b'.repeat(40),
    workflow_file: '.github/workflows/ci.yml',
    run_id: 1001,
    run_url: 'https://github.com/acme/widgets/actions/runs/1001',
    failing_job: status === 'fail' ? 'test' : null,
    failing_command: status === 'fail' ? 'npm test' : null,
    log_excerpt: status === 'fail' ? 'AssertionError at src/a.test.js:3' : null,
    changed_files: ['src/a.js'],
    root_cause_label: 'assertion mismatch',
    label_verified: { checked_against_log: true, checked_against_diff: true, notes: 'fixture' },
  };
}

function writeCases(cases: BenchCase[]): string {
  const dir = createTempDir('preflight-bench-hardening-cases-');
  cases.forEach((benchCase, index) => {
    writeFileSync(
      path.join(dir, `${String(index + 1).padStart(2, '0')}.json`),
      JSON.stringify(benchCase),
      'utf8',
    );
  });
  return dir;
}

function completion(output: ThinkOutput): ChatCompletionResult {
  const content = JSON.stringify(output);
  return {
    raw: {
      id: 'chatcmpl-hardening',
      model: META.model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      time_info: null,
    },
    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
    time_info: null,
    wallTimeMs: 5,
    status: 200,
  };
}

const OK_OUTPUT: ThinkOutput = {
  likely_failures: [
    {
      category: 'test',
      target: 'src/a.test.js',
      reason: 'src/a.js changed and its test asserts the old value',
      file: 'src/a.js',
      line: 12,
      confidence: 0.8,
    },
  ],
  affected_jobs: ['test'],
  commands: ['npm test'],
  notes: 'run the unit tests',
};

/** A client that fails the calls whose (0-based) index is listed in `failCalls`. */
function makeClient(failCalls: ReadonlySet<number>): LlmClient {
  let call = 0;
  return {
    provider: META.provider,
    model: META.model,
    baseUrl: META.baseUrl,
    chatCompletion(): Promise<ChatCompletionResult> {
      const index = call;
      call += 1;
      if (failCalls.has(index)) {
        return Promise.reject(new Error('upstream exploded'));
      }
      return Promise.resolve(completion(OK_OUTPUT));
    },
  };
}

const loadCaseContext: NonNullable<BenchOptions['loadCaseContext']> = () => ({
  budgetedContext: 'context',
  workflowCommands: [{ file: '.github/workflows/ci.yml', job: 'test', command: 'npm test' }],
});

function committedOutDir(): string {
  const dir = createTempDir('preflight-bench-hardening-out-');
  writeFileSync(path.join(dir, 'summary.md'), 'COMMITTED SUMMARY\n', 'utf8');
  writeFileSync(path.join(dir, 'results.json'), '{"committed":true}\n', 'utf8');
  return dir;
}

function expectUntouched(dir: string): void {
  expect(readFileSync(path.join(dir, 'summary.md'), 'utf8')).toBe('COMMITTED SUMMARY\n');
  expect(readFileSync(path.join(dir, 'results.json'), 'utf8')).toBe('{"committed":true}\n');
}

describe('[S1] bench does not overwrite results when the run is not trustworthy', () => {
  it('does not write summary.md / results.json when one case errored', async () => {
    const casesDir = writeCases([makeCase('case-a'), makeCase('case-b')]);
    const outDir = committedOutDir();

    const report = await runBench(
      { cwd: process.cwd(), casesDir, outDir, loadCaseContext },
      makeClient(new Set([1])),
      META,
    );

    expect(report.metrics.errors).toBe(1);
    expect(report.writtenFiles).toBeUndefined();
    expect(report.outputNotWritten).toMatch(/1 of 2 cases? errored/i);
    expectUntouched(outDir);
  });

  it('does not write when every case errored', async () => {
    const casesDir = writeCases([makeCase('case-a'), makeCase('case-b')]);
    const outDir = committedOutDir();

    const report = await runBench(
      { cwd: process.cwd(), casesDir, outDir, loadCaseContext },
      makeClient(new Set([0, 1, 2, 3])),
      META,
    );

    expect(report.metrics.errors).toBe(2);
    expect(report.writtenFiles).toBeUndefined();
    expect(report.outputNotWritten).toMatch(/2 of 2 cases? errored/i);
    expectUntouched(outDir);
  });

  it('does not write (or even create the directory) when no case matched the filters', async () => {
    const casesDir = writeCases([makeCase('case-a', 'fail')]);
    const outDir = committedOutDir();
    const freshOutDir = path.join(createTempDir(), 'never-created');

    const report = await runBench(
      { cwd: process.cwd(), casesDir, outDir, status: 'pass', loadCaseContext },
      makeClient(new Set()),
      META,
    );
    expect(report.metrics.totalCases).toBe(0);
    expect(report.writtenFiles).toBeUndefined();
    expect(report.outputNotWritten).toMatch(/no benchmark cases matched/i);
    expectUntouched(outDir);

    const second = await runBench(
      { cwd: process.cwd(), casesDir, outDir: freshOutDir, status: 'pass', loadCaseContext },
      makeClient(new Set()),
      META,
    );
    expect(second.writtenFiles).toBeUndefined();
    expect(existsSync(freshOutDir)).toBe(false);
  });

  it('still writes both files when every case succeeded', async () => {
    const casesDir = writeCases([makeCase('case-a'), makeCase('case-b', 'pass')]);
    const outDir = committedOutDir();

    const report = await runBench(
      { cwd: process.cwd(), casesDir, outDir, loadCaseContext },
      makeClient(new Set()),
      META,
    );

    expect(report.metrics.errors).toBe(0);
    expect(report.outputNotWritten).toBeUndefined();
    expect(report.writtenFiles).toEqual({
      summaryPath: path.join(outDir, 'summary.md'),
      resultsPath: path.join(outDir, 'results.json'),
    });
    expect(readFileSync(path.join(outDir, 'summary.md'), 'utf8')).toContain(
      '# Preflight Benchmark Summary',
    );
    expect(JSON.parse(readFileSync(path.join(outDir, 'results.json'), 'utf8'))).toMatchObject({
      mode: 'triage',
    });
  });

  it('formats the reason for the terminal', async () => {
    const casesDir = writeCases([makeCase('case-a')]);
    const outDir = committedOutDir();
    mkdirSync(outDir, { recursive: true });

    const report = await runBench(
      { cwd: process.cwd(), casesDir, outDir, loadCaseContext },
      makeClient(new Set([0, 1])),
      META,
    );

    const text = formatBenchReport(report);
    expect(text).toContain('Output not written');
    expect(text).toMatch(/1 of 1 cases? errored/i);
    expect(text).not.toContain('Written summary');
  });
});

describe('[F10] results.json keeps the model\'s likely_failures, not just their count', () => {
  it('persists each case\'s likely_failures contents next to likelyFailureCount', async () => {
    const casesDir = writeCases([makeCase('case-a'), makeCase('case-b', 'pass')]);
    const outDir = createTempDir('preflight-bench-hardening-out-');

    const report = await runBench(
      { cwd: process.cwd(), casesDir, outDir, loadCaseContext },
      makeClient(new Set()),
      META,
    );

    expect(report.metrics.errors).toBe(0);
    const results = JSON.parse(readFileSync(path.join(outDir, 'results.json'), 'utf8')) as {
      cases: Array<{ id: string; likelyFailureCount: number; likelyFailures: unknown }>;
    };
    expect(results.cases).toHaveLength(2);
    for (const item of results.cases) {
      expect(item.likelyFailureCount).toBe(1);
      expect(item.likelyFailures).toEqual(OK_OUTPUT.likely_failures);
    }
  });

  it('records an empty list when the model predicted no failures', async () => {
    const casesDir = writeCases([makeCase('case-a', 'pass')]);
    const quiet: LlmClient = {
      ...makeClient(new Set()),
      chatCompletion: () =>
        Promise.resolve(completion({ ...OK_OUTPUT, likely_failures: [], commands: [] })),
    };

    const report = await runBench(
      { cwd: process.cwd(), casesDir, loadCaseContext },
      quiet,
      META,
    );

    expect(report.cases[0]?.likelyFailureCount).toBe(0);
    expect(report.cases[0]?.likelyFailures).toEqual([]);
  });

  it('uses an empty list for a case that errored', async () => {
    const casesDir = writeCases([makeCase('case-a')]);
    const report = await runBench(
      { cwd: process.cwd(), casesDir, loadCaseContext },
      makeClient(new Set([0])),
      META,
    );
    expect(report.cases[0]?.error).not.toBeNull();
    expect(report.cases[0]?.likelyFailures).toEqual([]);
  });

  it('redacts secrets inside persisted likely_failures and keeps results.json valid JSON', async () => {
    const casesDir = writeCases([makeCase('case-a')]);
    const outDir = createTempDir('preflight-bench-hardening-out-');
    const customSecret = 'opaque-model-echoed-secret-7777';
    const leaky: LlmClient = {
      ...makeClient(new Set()),
      chatCompletion: () =>
        Promise.resolve(
          completion({
            ...OK_OUTPUT,
            likely_failures: [
              {
                category: 'test',
                target: 'src/a.test.js',
                reason: `request failed with Authorization: Bearer secret123 and key ${customSecret}`,
              },
            ],
          }),
        ),
    };

    await runBench(
      { cwd: process.cwd(), casesDir, outDir, loadCaseContext, secrets: [customSecret] },
      leaky,
      META,
    );

    const raw = readFileSync(path.join(outDir, 'results.json'), 'utf8');
    expect(raw).not.toContain('secret123');
    expect(raw).not.toContain(customSecret);
    const parsed = JSON.parse(raw) as {
      cases: Array<{ likelyFailures: Array<{ reason: string }> }>;
    };
    expect(parsed.cases[0]?.likelyFailures[0]?.reason).toContain('[REDACTED]');
  });
});
