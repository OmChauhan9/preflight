import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatBenchReport,
  renderBenchSummaryMarkdown,
  runBaselineBench,
  runBench,
  type BenchCase,
  type BenchClientMeta,
  type BenchReport,
} from '../src/bench/index.js';
import {
  buildWorkflowCaseContext,
  parseWorkflowFiles,
} from '../src/bench/workflow-context.js';
import { GhCommandError, type GhExecFn } from '../src/bench/workflows-fetch.js';
import type {
  ChatCompletionRequest,
  ChatCompletionResult,
  LlmClient,
} from '../src/clients/types.js';
import { buildBudgetedContext } from '../src/gather/budget.js';
import { loadWorkflowCommands } from '../src/gather/index.js';
import type { ThinkOutput } from '../src/think/index.js';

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

const EXPRESS_CI_YAML = [
  'name: ci',
  'on: [pull_request]',
  'jobs:',
  '  test:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - uses: actions/checkout@v4',
  '      - run: npm run test-ci',
  '  lint:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: npm run lint',
  '',
].join('\n');

const PRE_COMMIT_CI_YAML = [
  'name: CI',
  'on: [pull_request]',
  'jobs:',
  '  lint:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - uses: pre-commit/action@v3.0.1',
  '  test:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: make test',
  '',
].join('\n');

const SHA_FAIL = '5ebf19adabb6e0741eda1fecadecee9f6543ba49';
const SHA_PASS = '12cceb843d2a14f5954042453ec54640a7e6056d';
const SHA_PRECOMMIT = 'a17d05a3aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function makeCase(overrides: Partial<BenchCase> = {}): BenchCase {
  return {
    id: 'fail-01-express-pr-7531',
    status: 'fail',
    repo: 'expressjs/express',
    pr: 7531,
    pr_url: 'https://github.com/expressjs/express/pull/7531',
    language: 'javascript',
    base_sha: '0dee2c52c7c873498f8ed7d8ee4ddd0a04d3ada8',
    head_sha: SHA_FAIL,
    workflow_file: '.github/workflows/ci.yml',
    run_id: 44581270820,
    run_url: 'https://github.com/expressjs/express/actions/runs/44581270820',
    failing_job: 'Node.js 18 - ubuntu-latest',
    failing_command: 'npm run test-ci',
    log_excerpt: 'TypeError: Cannot read properties of undefined (reading router) at test/app.listRoutes.js:165:44',
    changed_files: ['lib/application.js', 'test/app.listRoutes.js'],
    root_cause_label: 'unit_test: lib/application.js sub-app router missing in test/app.listRoutes.js',
    label_verified: { checked_against_log: true, checked_against_diff: true, notes: 'ok' },
    ...overrides,
  };
}

function makePassCase(overrides: Partial<BenchCase> = {}): BenchCase {
  return makeCase({
    id: 'pass-01-express-pr-7578',
    status: 'pass',
    pr: 7578,
    head_sha: SHA_PASS,
    failing_job: null,
    failing_command: null,
    log_excerpt: null,
    changed_files: ['lib/response.js'],
    root_cause_label: 'passing: early return in res.links()',
    ...overrides,
  });
}

function makePreCommitCase(): BenchCase {
  return makeCase({
    id: 'fail-18-pydantic-settings-pr-1051',
    repo: 'pydantic/pydantic-settings',
    pr: 1051,
    language: 'python',
    head_sha: SHA_PRECOMMIT,
    failing_job: 'lint',
    failing_command: 'pre-commit run --show-diff-on-failure --color=always --all-files',
    changed_files: ['pydantic_settings/main.py'],
    root_cause_label: 'lint_format: pydantic_settings/main.py ruff format',
  });
}

function writeCases(cases: BenchCase[]): string {
  const dir = createTempDir('preflight-real-wf-cases-');
  cases.forEach((benchCase, index) => {
    writeFileSync(path.join(dir, `${String(index).padStart(2, '0')}.json`), JSON.stringify(benchCase), 'utf8');
  });
  return dir;
}

interface FakeGh {
  exec: GhExecFn;
  calls: string[][];
}

/** Scripted `gh`: `repo@sha -> { name: yaml }` for the contents API; everything else is a 404. */
function makeFakeGh(trees: Record<string, Record<string, string>>): FakeGh {
  const calls: string[][] = [];
  const exec: GhExecFn = (args) => {
    calls.push([...args]);
    const endpoint = args[args.length - 1] ?? '';
    if (endpoint === 'rate_limit') {
      return Promise.resolve('{}');
    }
    const match =
      /^repos\/([^/]+\/[^/]+)\/contents\/\.github\/workflows(?:\/([^?]+))?\?ref=(.+)$/.exec(endpoint);
    const files = match === null ? undefined : trees[`${match[1] ?? ''}@${match[3] ?? ''}`];
    if (match === null || files === undefined) {
      return Promise.reject(
        new GhCommandError('gh: Not Found (HTTP 404)', { exitCode: 1, stderr: 'gh: Not Found (HTTP 404)' }),
      );
    }
    const name = match[2];
    if (name === undefined) {
      return Promise.resolve(
        JSON.stringify(
          Object.keys(files).map((fileName) => ({
            name: fileName,
            type: 'file',
            path: `.github/workflows/${fileName}`,
          })),
        ),
      );
    }
    const content = files[decodeURIComponent(name)];
    return content === undefined
      ? Promise.reject(new GhCommandError('gh: Not Found (HTTP 404)', { exitCode: 1, stderr: 'gh: Not Found (HTTP 404)' }))
      : Promise.resolve(content);
  };
  return { exec, calls };
}

const GH_TREES = {
  [`expressjs/express@${SHA_FAIL}`]: { 'ci.yml': EXPRESS_CI_YAML },
  [`expressjs/express@${SHA_PASS}`]: { 'ci.yml': EXPRESS_CI_YAML },
  [`pydantic/pydantic-settings@${SHA_PRECOMMIT}`]: { 'ci.yml': PRE_COMMIT_CI_YAML },
};

function completion(output: ThinkOutput): ChatCompletionResult {
  const content = JSON.stringify(output);
  const usage = { prompt_tokens: 300, completion_tokens: 80, total_tokens: 380 };
  return {
    raw: {
      id: 'chatcmpl-real-wf',
      model: 'test-model',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage,
      time_info: null,
    },
    usage,
    time_info: null,
    wallTimeMs: 100,
    status: 200,
  };
}

interface RecordingClient {
  client: LlmClient;
  requests: ChatCompletionRequest[];
}

function makeClient(outputs: ThinkOutput[]): RecordingClient {
  const requests: ChatCompletionRequest[] = [];
  let index = 0;
  const client: LlmClient = {
    provider: 'custom',
    model: 'test-model',
    baseUrl: 'http://localhost:1/v1',
    chatCompletion(request: ChatCompletionRequest): Promise<ChatCompletionResult> {
      requests.push(request);
      const output = outputs[Math.min(index, outputs.length - 1)];
      index += 1;
      if (output === undefined) {
        return Promise.reject(new Error('no scripted output'));
      }
      return Promise.resolve(completion(output));
    },
  };
  return { client, requests };
}

const META: BenchClientMeta = {
  provider: 'custom',
  model: 'test-model',
  baseUrl: 'http://localhost:1/v1',
};

function think(overrides: Partial<ThinkOutput> = {}): ThinkOutput {
  return { likely_failures: [], affected_jobs: [], commands: [], notes: '', ...overrides };
}

describe('parseWorkflowFiles', () => {
  it('parses cached workflow files exactly like the real loadWorkflowCommands, in file-name order', () => {
    const repoDir = createTempDir('preflight-real-wf-repo-');
    const workflowsDir = path.join(repoDir, '.github', 'workflows');
    mkdirSync(workflowsDir, { recursive: true });
    const files = [
      { name: 'z-last.yml', content: EXPRESS_CI_YAML },
      { name: 'a-first.yaml', content: PRE_COMMIT_CI_YAML },
    ];
    for (const file of files) {
      writeFileSync(path.join(workflowsDir, file.name), file.content, 'utf8');
    }

    const parsed = parseWorkflowFiles(
      files.map((file) => ({ ...file, path: `.github/workflows/${file.name}` })),
      'test',
    );

    expect(parsed).toEqual(loadWorkflowCommands(repoDir));
    expect(parsed[0]?.file).toBe('.github/workflows/a-first.yaml');
    expect(parsed.length).toBeGreaterThan(0);
  });

  it('names the workflow file and repo@sha when a file cannot be parsed', () => {
    const boom = (): never => {
      throw new Error('bad yaml');
    };
    expect(() =>
      parseWorkflowFiles([{ name: 'ci.yml', path: '.github/workflows/ci.yml', content: 'x' }], 'o/r@abc', boom),
    ).toThrow(/\.github\/workflows\/ci\.yml.*o\/r@abc.*bad yaml/s);
  });
});

describe('buildWorkflowCaseContext', () => {
  const workflowCommands = parseWorkflowFiles(
    [{ name: 'ci.yml', path: '.github/workflows/ci.yml', content: EXPRESS_CI_YAML }],
    'test',
  );

  it('shows the real workflow commands the way a real preflight check renders them', () => {
    const benchCase = makeCase();
    const context = buildWorkflowCaseContext(benchCase, workflowCommands, ['ci.yml']);

    expect(context.workflowCommands).toEqual(workflowCommands);
    expect(context.workflowFiles).toEqual(['ci.yml']);
    expect(context.budgetedContext).toContain('`npm run test-ci`');
    expect(context.budgetedContext).toContain('`npm run lint`');
    // The hand-written table's commands are absent from the real workflow.
    expect(context.budgetedContext).not.toContain('`npm test`');

    // Same CI-commands section that gatherContext would put in a real check's prompt.
    const real = buildBudgetedContext({
      baseRef: 'base',
      diff: '',
      changedFiles: benchCase.changed_files,
      workflowCommands,
      affectedTests: [],
      changedFileContents: [],
      neighborContents: [],
    });
    const realCiSection = /## CI Workflow Commands[\s\S]*$/.exec(real.budgetedContext)?.[0];
    expect(realCiSection).toBeDefined();
    expect(context.budgetedContext).toContain(realCiSection ?? 'missing');
  });

  it('leaks no ground truth and does not reveal which workflow file or job failed', () => {
    const benchCase = makeCase();
    const text = buildWorkflowCaseContext(benchCase, workflowCommands, ['ci.yml']).budgetedContext;

    expect(text).toContain(benchCase.repo);
    expect(text).toContain(benchCase.head_sha);
    expect(text).toContain('lib/application.js');
    expect(text).not.toContain(benchCase.root_cause_label);
    expect(text).not.toContain(benchCase.id);
    expect(text).not.toContain(benchCase.failing_job ?? 'unreachable');
    expect(text).not.toContain('Workflow File:');
    expect(text).not.toContain(benchCase.log_excerpt ?? 'unreachable');
    expect(text).not.toMatch(/\bstatus\s*:\s*(?:fail|pass)\b/i);
  });

  it('builds identical prompts for a failing and a passing case with the same workflows and files', () => {
    const failing = buildWorkflowCaseContext(makeCase(), workflowCommands, ['ci.yml']);
    const passing = buildWorkflowCaseContext(
      makePassCase({ changed_files: makeCase().changed_files, pr: makeCase().pr, head_sha: makeCase().head_sha }),
      workflowCommands,
      ['ci.yml'],
    );
    expect(failing.budgetedContext).toBe(passing.budgetedContext);
  });

  it('respects maxInputTokens', () => {
    const tiny = buildWorkflowCaseContext(makeCase(), workflowCommands, ['ci.yml'], 25);
    expect(tiny.budgetedContext.length).toBeLessThanOrEqual(100);
    expect(tiny.budgetedContext).toContain('...[truncated]');
  });
});

describe('runBench in real-workflow mode (the default)', () => {
  it('shows the model the real workflow commands and scores its commands against the real allowlist', async () => {
    const casesDir = writeCases([makeCase(), makePassCase()]);
    const cacheDir = createTempDir('preflight-real-wf-cache-');
    const gh = makeFakeGh(GH_TREES);
    const { client, requests } = makeClient([
      think({
        likely_failures: [{ category: 'test', target: 'test/app.listRoutes.js', reason: 'changed' }],
        // `npm test` is in the legacy table but not in the real workflow.
        commands: ['npm test', 'npm run test-ci'],
      }),
      think({ commands: [] }),
    ]);

    const report = await runBench(
      { cwd: process.cwd(), casesDir, workflowsCacheDir: cacheDir, ghExec: gh.exec },
      client,
      META,
    );

    const prompt = requests[0]?.messages[1]?.content ?? '';
    expect(prompt).toContain('Allowed CI workflow commands');
    expect(prompt).toContain('npm run test-ci');
    expect(prompt).toContain('npm run lint');
    expect(prompt).not.toMatch(/`npm test`|: npm test\b/);

    expect(report.commandSource).toBe('workflows');
    expect(report.strategy).toBe('llm');
    const failResult = report.cases[0];
    expect(failResult?.predictedCommands).toEqual(['npm test', 'npm run test-ci']);
    expect(failResult?.allowedCommands).toEqual(['npm run test-ci']);
    expect(failResult?.refusedCommands.map((item) => item.command)).toEqual(['npm test']);
    expect(failResult?.caught).toBe(true);
    expect(failResult?.catchable).toBe(true);
    expect(failResult?.workflowFiles).toEqual(['ci.yml']);
    expect(failResult?.workflowCommandCount).toBe(2);
    expect(report.cases[1]?.noChecksRun).toBe(true);
    expect(report.metrics.noChecksRun).toBe(1);
    expect(report.metrics.allowlistRefusals).toBe(1);
  });

  it('fails fast, before any LLM call, when gh is missing', async () => {
    const casesDir = writeCases([makeCase()]);
    const cacheDir = createTempDir('preflight-real-wf-cache-');
    const missingGh: GhExecFn = () =>
      Promise.reject(new GhCommandError('spawn gh ENOENT', { exitCode: null, stderr: '', code: 'ENOENT' }));
    const { client, requests } = makeClient([think()]);

    await expect(
      runBench({ cwd: process.cwd(), casesDir, workflowsCacheDir: cacheDir, ghExec: missingGh }, client, META),
    ).rejects.toThrow(/GitHub CLI \(`gh`\) was not found/);
    expect(requests).toHaveLength(0);
  });

  it('fails fast, before any LLM call, when gh is not authenticated', async () => {
    const casesDir = writeCases([makeCase()]);
    const cacheDir = createTempDir('preflight-real-wf-cache-');
    const unauthenticated: GhExecFn = () =>
      Promise.reject(new GhCommandError('To get started with GitHub CLI, please run:  gh auth login', { exitCode: 4, stderr: 'gh auth login' }));
    const { client, requests } = makeClient([think()]);

    await expect(
      runBench({ cwd: process.cwd(), casesDir, workflowsCacheDir: cacheDir, ghExec: unauthenticated }, client, META),
    ).rejects.toThrow(/not authenticated/);
    expect(requests).toHaveLength(0);
  });

  it('reuses the cache on a second run (no gh needed) and stores fetched files only in the cache directory', async () => {
    const casesDir = writeCases([makeCase()]);
    const cacheDir = createTempDir('preflight-real-wf-cache-');
    const gh = makeFakeGh(GH_TREES);
    await runBench(
      { cwd: process.cwd(), casesDir, workflowsCacheDir: cacheDir, ghExec: gh.exec },
      makeClient([think()]).client,
      META,
    );
    expect(gh.calls.length).toBeGreaterThan(0);

    const missingGh: GhExecFn = () => Promise.reject(new Error('gh must not run on a warm cache'));
    const second = await runBench(
      { cwd: process.cwd(), casesDir, workflowsCacheDir: cacheDir, ghExec: missingGh },
      makeClient([think()]).client,
      META,
    );
    expect(second.cases[0]?.workflowFiles).toEqual(['ci.yml']);
    // Fetched files live in the cache directory (outside the repo), keyed by repo and sha.
    expect(existsSync(path.join(cacheDir, 'expressjs', 'express', SHA_FAIL, 'ci.yml'))).toBe(true);
  });

  it('refuses an explicit cache directory inside the working tree', async () => {
    const repoDir = createTempDir('preflight-real-wf-repo-');
    const casesDir = writeCases([makeCase()]);
    const { client, requests } = makeClient([think()]);

    await expect(
      runBench(
        { cwd: repoDir, casesDir, workflowsCacheDir: path.join(repoDir, 'bench-cache'), ghExec: makeFakeGh(GH_TREES).exec },
        client,
        META,
      ),
    ).rejects.toThrow(/inside the repository/);
    expect(requests).toHaveLength(0);
  });

  it('aborts when a case\'s own workflow_file is missing at its head sha instead of scoring against nothing', async () => {
    const casesDir = writeCases([makeCase({ workflow_file: '.github/workflows/missing.yml' })]);
    const cacheDir = createTempDir('preflight-real-wf-cache-');
    const { client, requests } = makeClient([think()]);

    await expect(
      runBench(
        { cwd: process.cwd(), casesDir, workflowsCacheDir: cacheDir, ghExec: makeFakeGh(GH_TREES).exec },
        client,
        META,
      ),
    ).rejects.toThrow(/fail-01-express-pr-7531.*\.github\/workflows\/missing\.yml/s);
    expect(requests).toHaveLength(0);
  });

  it('keeps the legacy hand-written table behind commandSource "table" without touching gh', async () => {
    const casesDir = writeCases([makeCase()]);
    const gh = makeFakeGh({});
    const { client, requests } = makeClient([think({ commands: ['npm test'] })]);

    const report = await runBench(
      { cwd: process.cwd(), casesDir, commandSource: 'table', ghExec: gh.exec },
      client,
      META,
    );

    expect(gh.calls).toHaveLength(0);
    expect(report.commandSource).toBe('table');
    expect(requests[0]?.messages[1]?.content).toContain('Workflow File: .github/workflows/ci.yml');
    expect(report.cases[0]?.allowedCommands).toEqual(['npm test']);
    expect(renderBenchSummaryMarkdown(report)).toMatch(/LEGACY/);
  });

  it('classifies cases whose failing command is run by a workflow action as uncatchable and excludes them from recall', async () => {
    const casesDir = writeCases([makeCase(), makePreCommitCase()]);
    const cacheDir = createTempDir('preflight-real-wf-cache-');
    const { client } = makeClient([
      think({ commands: ['npm run test-ci'] }),
      think({ commands: ['pre-commit run --show-diff-on-failure --color=always --all-files', 'make test'] }),
    ]);

    const report = await runBench(
      { cwd: process.cwd(), casesDir, workflowsCacheDir: cacheDir, ghExec: makeFakeGh(GH_TREES).exec },
      client,
      META,
    );

    expect(report.metrics.failedCases).toBe(2);
    expect(report.metrics.catchableFailing).toBe(1);
    expect(report.metrics.uncatchableFailing).toBe(1);
    expect(report.metrics.caught).toBe(1);
    expect(report.metrics.recall).toBe(1);
    const uncatchable = report.cases.find((item) => item.catchable === false);
    expect(uncatchable?.id).toBe('fail-18-pydantic-settings-pr-1051');
    expect(uncatchable?.caught).toBe(false);
    expect(uncatchable?.uncatchableReason).toMatch(/pre-commit/);
    expect(uncatchable?.refusedCommands).toHaveLength(1);
  });

  it('computes the no-LLM baseline for free at the end of every run and prints it next to the model row', async () => {
    const casesDir = writeCases([makeCase(), makePassCase(), makePreCommitCase()]);
    const cacheDir = createTempDir('preflight-real-wf-cache-');
    const outDir = path.join(createTempDir('preflight-real-wf-out-'), 'run');
    const { client, requests } = makeClient([
      think({ likely_failures: [{ category: 'test', target: 'lib/application.js', reason: 'changed' }], commands: [] }),
      think({ commands: [] }),
      think({ commands: [] }),
    ]);

    const report = await runBench(
      { cwd: process.cwd(), casesDir, outDir, workflowsCacheDir: cacheDir, ghExec: makeFakeGh(GH_TREES).exec },
      client,
      META,
    );

    // The baseline made no LLM calls: one request per case, no more.
    expect(requests).toHaveLength(3);
    const baseline = report.baseline;
    expect(baseline?.strategy).toBe('no-llm-baseline');
    expect(baseline?.commandSource).toBe('workflows');
    expect(baseline?.metrics.caught).toBe(1);
    expect(baseline?.metrics.catchableFailing).toBe(1);
    expect(baseline?.metrics.uncatchableFailing).toBe(1);
    expect(baseline?.metrics.recall).toBe(1);
    expect(baseline?.metrics.falseAlarms).toBe(1);
    expect(baseline?.metrics.precision).toBe(0.5);
    expect(baseline?.metrics.medianWallMs).toBeNull();
    // The model proposed nothing, so it caught nothing.
    expect(report.metrics.caught).toBe(0);
    expect(report.metrics.noChecksRun).toBe(3);

    const summary = readFileSync(path.join(outDir, 'summary.md'), 'utf8');
    expect(summary).toContain('## Model vs No-LLM Baseline');
    expect(summary).toMatch(/\| model \(custom \/ test-model\) \|/);
    expect(summary).toMatch(/\| no-LLM baseline \|/);

    const results = JSON.parse(readFileSync(path.join(outDir, 'results.json'), 'utf8')) as BenchReport;
    expect(results.baseline?.metrics.recall).toBe(1);
    expect(results.baseline?.cases).toHaveLength(3);
    expect(results.cases[0]?.allowedCommands).toEqual([]);
    expect(results.cases[0]?.refusedCommands).toEqual([]);
  });
});

describe('runBaselineBench (--no-llm)', () => {
  it('runs the trivial strategy through the same scorer with no client and no API key', async () => {
    const casesDir = writeCases([makeCase(), makePassCase(), makePreCommitCase()]);
    const cacheDir = createTempDir('preflight-real-wf-cache-');

    const report = await runBaselineBench({
      cwd: process.cwd(),
      casesDir,
      workflowsCacheDir: cacheDir,
      ghExec: makeFakeGh(GH_TREES).exec,
    });

    expect(report.strategy).toBe('no-llm-baseline');
    expect(report.mode).toBe('triage');
    expect(report.commandSource).toBe('workflows');
    expect(report.provider).toBe('none');
    expect(report.baseline).toBeUndefined();
    expect(report.metrics.totalCases).toBe(3);
    expect(report.metrics.catchableFailing).toBe(1);
    expect(report.metrics.uncatchableFailing).toBe(1);
    expect(report.metrics.caught).toBe(1);
    expect(report.metrics.recall).toBe(1);
    expect(report.metrics.falseAlarmRate).toBe(1);
    expect(report.metrics.precision).toBe(0.5);
    expect(report.metrics.errors).toBe(0);
    expect(report.metrics.medianWallMs).toBeNull();
    expect(report.metrics.medianTokPerSec).toBeNull();

    const failing = report.cases.find((item) => item.id === 'fail-01-express-pr-7531');
    expect(failing?.allowedCommands).toEqual(['npm run test-ci', 'npm run lint']);
    expect(failing?.refusedCommands).toEqual([]);
    expect(failing?.error).toBeNull();
    expect(failing?.usage).toEqual({ prompt_tokens: null, completion_tokens: null, total_tokens: null });

    const preCommit = report.cases.find((item) => item.id === 'fail-18-pydantic-settings-pr-1051');
    expect(preCommit?.catchable).toBe(false);
    expect(preCommit?.allowedCommands).toEqual(['make test']);
  });

  it('shows only the baseline row in summary.md and writes it to the requested directory', async () => {
    const casesDir = writeCases([makeCase(), makePassCase()]);
    const cacheDir = createTempDir('preflight-real-wf-cache-');
    const outDir = path.join(createTempDir('preflight-real-wf-out-'), 'baseline');

    const report = await runBaselineBench({
      cwd: process.cwd(),
      casesDir,
      outDir,
      workflowsCacheDir: cacheDir,
      ghExec: makeFakeGh(GH_TREES).exec,
    });

    expect(report.writtenFiles?.summaryPath).toBe(path.join(outDir, 'summary.md'));
    const summary = readFileSync(path.join(outDir, 'summary.md'), 'utf8');
    expect(summary).toContain('`no-llm-baseline`');
    expect(summary).toMatch(/\| no-LLM baseline \|/);
    expect(summary).not.toMatch(/\| model \(/);
    // [B1] the baseline is capped like check, and the report says so.
    expect(summary).not.toMatch(/not capped|every workflow command/i);
    expect(summary).toContain('first 8');
    expect(formatBenchReport(report)).toContain('first 8');
    expect(summary).toContain('n/a');
    expect(existsSync(path.join(outDir, 'results.json'))).toBe(true);
  });

  it('keeps the --out safety: no files when no case matched or a case errored', async () => {
    const casesDir = writeCases([makeCase()]);
    const cacheDir = createTempDir('preflight-real-wf-cache-');
    const outDir = path.join(createTempDir('preflight-real-wf-out-'), 'never');

    const none = await runBaselineBench({
      cwd: process.cwd(),
      casesDir,
      outDir,
      status: 'pass',
      workflowsCacheDir: cacheDir,
      ghExec: makeFakeGh(GH_TREES).exec,
    });
    expect(none.metrics.totalCases).toBe(0);
    expect(none.writtenFiles).toBeUndefined();
    expect(none.outputNotWritten).toMatch(/no benchmark cases matched/i);

    const errored = await runBaselineBench({
      cwd: process.cwd(),
      casesDir,
      outDir,
      loadCaseContext: () => {
        throw new Error('context exploded');
      },
    });
    expect(errored.metrics.errors).toBe(1);
    expect(errored.cases[0]?.error).toMatch(/context exploded/);
    expect(errored.writtenFiles).toBeUndefined();
    expect(errored.outputNotWritten).toMatch(/1 of 1 case errored/);
    expect(existsSync(outDir)).toBe(false);
  });

  it('can reproduce the legacy table baseline with commandSource "table" and no gh', async () => {
    const casesDir = writeCases([makeCase(), makePassCase()]);
    const gh = makeFakeGh({});

    const report = await runBaselineBench({
      cwd: process.cwd(),
      casesDir,
      commandSource: 'table',
      ghExec: gh.exec,
    });

    expect(gh.calls).toHaveLength(0);
    expect(report.commandSource).toBe('table');
    expect(report.metrics.caught).toBe(1);
    expect(report.metrics.falseAlarms).toBe(1);
  });

  it('fails clearly when gh is missing (the baseline still needs the real workflows)', async () => {
    const casesDir = writeCases([makeCase()]);
    const cacheDir = createTempDir('preflight-real-wf-cache-');
    const missingGh: GhExecFn = () =>
      Promise.reject(new GhCommandError('spawn gh ENOENT', { exitCode: null, stderr: '', code: 'ENOENT' }));

    await expect(
      runBaselineBench({ cwd: process.cwd(), casesDir, workflowsCacheDir: cacheDir, ghExec: missingGh }),
    ).rejects.toThrow(/GitHub CLI \(`gh`\) was not found/);
  });
});

describe('summary.md and terminal report content', () => {
  async function modelReport(): Promise<BenchReport> {
    const casesDir = writeCases([makeCase(), makePassCase(), makePreCommitCase()]);
    const cacheDir = createTempDir('preflight-real-wf-cache-');
    return runBench(
      { cwd: process.cwd(), casesDir, workflowsCacheDir: cacheDir, ghExec: makeFakeGh(GH_TREES).exec },
      makeClient([
        think({
          likely_failures: [{ category: 'test', target: 'test/app.listRoutes.js', reason: 'changed' }],
          commands: ['npm test', 'npm run test-ci'],
        }),
        think({ commands: ['npm run lint'] }),
        think({ commands: ['make test'] }),
      ]).client,
      META,
    );
  }

  it('defines the metrics, lists uncatchable cases separately, and shows per-case proposed commands', async () => {
    const summary = renderBenchSummaryMarkdown(await modelReport());

    expect(summary).toContain('`workflows`');
    expect(summary).toContain('Caught / catchable failing (recall)');
    expect(summary).toContain('1 / 1 (100.0%)');
    expect(summary).toContain('uncatchable by design (excluded from recall denominator)');
    expect(summary).toContain('## Uncatchable by Design');
    expect(summary).toContain('fail-18-pydantic-settings-pr-1051');
    expect(summary).toContain('false_alarms / passing (false-alarm rate)');
    expect(summary).toContain('precision = caught / (caught + false_alarms)');
    expect(summary).toContain('allowlist_refusals');
    expect(summary).toContain('no_checks_run');
    expect(summary).toContain('## Proposed Commands Per Case');
    expect(summary).toContain('`npm run test-ci`');
    // The refused command and its reason are visible.
    expect(summary).toMatch(/`npm test` \(.*does not match any CI workflow command/);
    // Telemetry rows are kept.
    expect(summary).toContain('median_wall_ms');
    expect(summary).toContain('median_tok_per_s');
  });

  it('prints the model row and the no-LLM baseline row side by side', async () => {
    const summary = renderBenchSummaryMarkdown(await modelReport());
    const section = /## Model vs No-LLM Baseline[\s\S]*?(?=\n## )/.exec(summary)?.[0] ?? '';

    expect(section).toMatch(/\| model \(custom \/ test-model\) \|/);
    expect(section).toMatch(/\| no-LLM baseline \|/);
    expect(section).toContain('Recall');
    expect(section).toContain('Precision');
    expect(section).toContain('False alarms');
    expect(section).toContain('Refusals');
    expect(section).toContain('no_checks_run');
  });

  it('adds the same headline numbers to the terminal report', async () => {
    const text = formatBenchReport(await modelReport());

    expect(text).toContain('Recall (caught / catchable)');
    expect(text).toContain('Uncatchable by design');
    expect(text).toContain('Precision');
    expect(text).toContain('no_checks_run');
    expect(text).toContain('No-LLM baseline');
    expect(text).toContain('commandSource: workflows');
  });
});
