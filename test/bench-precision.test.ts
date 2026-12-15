import { describe, expect, it } from 'vitest';
import {
  aggregateBenchMetrics,
  assessCatchability,
  buildNoLlmBaselineOutput,
  scoreBenchCase,
  type BenchCase,
  type BenchCaseResult,
} from '../src/bench/index.js';
import { parseWorkflowYaml } from '../src/gather/workflows.js';
import type { ThinkOutput } from '../src/think/index.js';
import { DEFAULT_MAX_COMMANDS, type VerifyWorkflowCommand } from '../src/verify/index.js';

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

// pre-commit/action runs `pre-commit run ...` itself, so there is no `run:` step for it.
const PYDANTIC_CI_YAML = [
  'name: CI',
  'on: [pull_request]',
  'jobs:',
  '  lint:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - uses: actions/checkout@v4',
  '      - uses: pre-commit/action@v3.0.1',
  '        with:',
  '          extra_args: --all-files',
  '  test:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: make test',
  '',
].join('\n');

function workflowCommands(file: string, yaml: string): VerifyWorkflowCommand[] {
  return parseWorkflowYaml(file, yaml).map((entry) => ({ ...entry }));
}

const expressWorkflows = workflowCommands('.github/workflows/ci.yml', EXPRESS_CI_YAML);
const pydanticWorkflows = workflowCommands('.github/workflows/ci.yml', PYDANTIC_CI_YAML);

function makeFailCase(overrides: Partial<BenchCase> = {}): BenchCase {
  return {
    id: 'fail-01-express-pr-7531',
    status: 'fail',
    repo: 'expressjs/express',
    pr: 7531,
    pr_url: 'https://github.com/expressjs/express/pull/7531',
    language: 'javascript',
    base_sha: '0dee2c52c7c873498f8ed7d8ee4ddd0a04d3ada8',
    head_sha: '5ebf19adabb6e0741eda1fecadecee9f6543ba49',
    workflow_file: '.github/workflows/ci.yml',
    run_id: 1,
    run_url: 'https://github.com/expressjs/express/actions/runs/1',
    failing_job: 'test',
    failing_command: 'npm run test-ci',
    log_excerpt: 'TypeError at test/app.listRoutes.js:165:44',
    changed_files: ['lib/application.js', 'test/app.listRoutes.js'],
    root_cause_label: 'unit_test: lib/application.js breaks test/app.listRoutes.js',
    label_verified: { checked_against_log: true, checked_against_diff: true, notes: 'ok' },
    ...overrides,
  };
}

function makePassCase(overrides: Partial<BenchCase> = {}): BenchCase {
  return makeFailCase({
    id: 'pass-01-express-pr-7578',
    status: 'pass',
    pr: 7578,
    failing_job: null,
    failing_command: null,
    log_excerpt: null,
    root_cause_label: 'passing: early return in res.links()',
    ...overrides,
  });
}

function think(overrides: Partial<ThinkOutput> = {}): ThinkOutput {
  return { likely_failures: [], affected_jobs: [], commands: [], notes: '', ...overrides };
}

describe('assessCatchability (which failing cases an allowlisted command can ever catch)', () => {
  it('is catchable when the failing command is itself a workflow run step', () => {
    expect(assessCatchability(makeFailCase(), expressWorkflows)).toEqual({
      catchable: true,
      reason: null,
    });
  });

  it('is catchable when a legal scoping of a workflow command matches the failing command', () => {
    const scoped = makeFailCase({ failing_command: 'npm run lint' });
    expect(assessCatchability(scoped, expressWorkflows).catchable).toBe(true);
  });

  it('is UNCATCHABLE by design when the failing command is not a run step (executed by a workflow action)', () => {
    const preCommit = makeFailCase({
      id: 'fail-18-pydantic-settings-pr-1051',
      repo: 'pydantic/pydantic-settings',
      language: 'python',
      failing_job: 'lint',
      failing_command: 'pre-commit run --show-diff-on-failure --color=always --all-files',
      root_cause_label: 'lint_format: ruff format fails',
    });

    const result = assessCatchability(preCommit, pydanticWorkflows);

    expect(result.catchable).toBe(false);
    expect(result.reason).toMatch(/pre-commit/);
    expect(result.reason).toMatch(/run step|does not match any CI workflow command/i);
  });

  it('is uncatchable when the repo has no workflow commands at all', () => {
    const result = assessCatchability(makeFailCase(), []);
    expect(result.catchable).toBe(false);
    expect(result.reason).toMatch(/No CI workflow commands/i);
  });

  it('is not applicable (null) for passing cases', () => {
    expect(assessCatchability(makePassCase(), expressWorkflows)).toEqual({
      catchable: null,
      reason: null,
    });
  });

  it('is uncatchable, with a reason, for a failing case that has no failing command', () => {
    const result = assessCatchability(
      makeFailCase({ failing_command: null }),
      expressWorkflows,
    );
    expect(result.catchable).toBe(false);
    expect(result.reason).toMatch(/no failing_command/);
  });
});

describe('scoreBenchCase with real workflow commands', () => {
  it('catches a failing case only through a command allowed by the real workflows that matches the failing command', () => {
    const score = scoreBenchCase(
      makeFailCase(),
      think({ commands: ['npm run test-ci'] }),
      expressWorkflows,
    );
    expect(score.caught).toBe(true);
    expect(score.catchable).toBe(true);
    expect(score.uncatchableReason).toBeNull();
    expect(score.allowedCommands).toEqual(['npm run test-ci']);
  });

  it('refuses a command that is not in the real workflows even if a hand-written table would allow it', () => {
    const score = scoreBenchCase(
      makeFailCase(),
      think({ commands: ['npm test', 'pytest', 'npm run test-ci'] }),
      expressWorkflows,
    );
    expect(score.refusedCommands.map((item) => item.command)).toEqual(['npm test', 'pytest']);
    expect(score.allowedCommands).toEqual(['npm run test-ci']);
  });

  it('does not count a command allowed by the workflows but unrelated to the failing command', () => {
    const score = scoreBenchCase(
      makeFailCase(),
      think({ commands: ['npm run lint'] }),
      expressWorkflows,
    );
    expect(score.allowedCommands).toEqual(['npm run lint']);
    expect(score.caught).toBe(false);
    expect(score.catchable).toBe(true);
  });

  it('reports an uncatchable case as not caught with the reason, even when the model proposes everything', () => {
    const preCommit = makeFailCase({
      repo: 'pydantic/pydantic-settings',
      language: 'python',
      failing_command: 'pre-commit run --show-diff-on-failure --color=always --all-files',
    });
    const score = scoreBenchCase(
      preCommit,
      think({
        commands: [
          'pre-commit run --show-diff-on-failure --color=always --all-files',
          'make test',
        ],
      }),
      pydanticWorkflows,
    );
    expect(score.caught).toBe(false);
    expect(score.commandCaught).toBe(false);
    expect(score.catchable).toBe(false);
    expect(score.uncatchableReason).toMatch(/pre-commit/);
    expect(score.refusedCommands.map((item) => item.command)).toEqual([
      'pre-commit run --show-diff-on-failure --color=always --all-files',
    ]);
  });

  it('leaves catchability null on passing cases and keeps the false-alarm definition (likely_failures non-empty)', () => {
    const clean = scoreBenchCase(makePassCase(), think({ commands: ['npm run lint'] }), expressWorkflows);
    expect(clean.catchable).toBeNull();
    expect(clean.falseAlarm).toBe(false);

    const alarm = scoreBenchCase(
      makePassCase(),
      think({
        likely_failures: [
          { category: 'test', target: 'lib/response.js', reason: 'changed' },
        ],
      }),
      expressWorkflows,
    );
    expect(alarm.falseAlarm).toBe(true);
  });
});

describe('buildNoLlmBaselineOutput (the trivial strategy)', () => {
  it('proposes every distinct ALLOWED workflow command and lists every changed file as a likely failure', () => {
    const duplicated: VerifyWorkflowCommand[] = [
      ...expressWorkflows,
      { file: '.github/workflows/other.yml', job: 'again', command: 'npm run lint' },
    ];
    const output = buildNoLlmBaselineOutput(makeFailCase(), duplicated);

    expect(output.commands).toEqual(['npm run test-ci', 'npm run lint']);
    expect(output.likely_failures.map((item) => item.file)).toEqual([
      'lib/application.js',
      'test/app.listRoutes.js',
    ]);
    expect(output.affected_jobs).toEqual(['test', 'lint', 'again']);
  });

  it('does not propose workflow commands the allowlist refuses even verbatim, so the baseline has no refusals', () => {
    const withShellExpansion: VerifyWorkflowCommand[] = [
      ...expressWorkflows,
      { file: '.github/workflows/ci.yml', job: 'info', command: 'echo "Node: $(node -v)"' },
    ];
    const failing = makeFailCase();
    const output = buildNoLlmBaselineOutput(failing, withShellExpansion);

    expect(output.commands).toEqual(['npm run test-ci', 'npm run lint']);
    const score = scoreBenchCase(failing, output, withShellExpansion);
    expect(score.refusedCommands).toEqual([]);
    expect(score.caught).toBe(true);
  });

  it('catches every catchable failing case and false-alarms on every passing case, through the same scorer', () => {
    const failing = makeFailCase();
    const passing = makePassCase();
    const failScore = scoreBenchCase(
      failing,
      buildNoLlmBaselineOutput(failing, expressWorkflows),
      expressWorkflows,
    );
    const passScore = scoreBenchCase(
      passing,
      buildNoLlmBaselineOutput(passing, expressWorkflows),
      expressWorkflows,
    );
    expect(failScore.caught).toBe(true);
    expect(failScore.targetCaught).toBe(true);
    expect(passScore.falseAlarm).toBe(true);
  });

  it('still cannot catch an uncatchable case', () => {
    const preCommit = makeFailCase({
      repo: 'pydantic/pydantic-settings',
      failing_command: 'pre-commit run --show-diff-on-failure --color=always --all-files',
    });
    const score = scoreBenchCase(
      preCommit,
      buildNoLlmBaselineOutput(preCommit, pydanticWorkflows),
      pydanticWorkflows,
    );
    expect(score.caught).toBe(false);
    expect(score.catchable).toBe(false);
  });
});

function makeResult(overrides: Partial<BenchCaseResult> = {}): BenchCaseResult {
  return {
    id: 'case',
    repo: 'expressjs/express',
    pr: 1,
    language: 'javascript',
    status: 'fail',
    caught: true,
    commandCaught: true,
    targetCaught: true,
    falseAlarm: null,
    catchable: true,
    uncatchableReason: null,
    noChecksRun: false,
    predictedCommands: ['npm run test-ci'],
    allowedCommands: ['npm run test-ci'],
    refusedCommands: [],
    workflowFiles: ['ci.yml'],
    workflowCommandCount: 2,
    affectedJobs: ['test'],
    likelyFailureCount: 1,
    likelyFailures: [],
    thinkAttempts: 1,
    wallTimeMs: 100,
    thinkMs: 90,
    tokPerSec: 40,
    usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
    error: null,
    ...overrides,
  };
}

describe('aggregateBenchMetrics precision metrics', () => {
  const uncatchable = makeResult({
    id: 'fail-uncatchable',
    caught: false,
    commandCaught: false,
    catchable: false,
    uncatchableReason: 'no run step',
    allowedCommands: ['make test'],
    predictedCommands: ['make test', 'pre-commit run'],
    refusedCommands: [{ command: 'pre-commit run', reason: 'not in workflows' }],
  });

  it('excludes uncatchable cases from the recall denominator but reports them separately', () => {
    const metrics = aggregateBenchMetrics([
      makeResult({ id: 'caught-1' }),
      makeResult({ id: 'caught-2' }),
      makeResult({ id: 'missed-1', caught: false, commandCaught: false }),
      uncatchable,
    ]);

    expect(metrics.failedCases).toBe(4);
    expect(metrics.catchableFailing).toBe(3);
    expect(metrics.uncatchableFailing).toBe(1);
    expect(metrics.caught).toBe(2);
    expect(metrics.missed).toBe(1);
    expect(metrics.recall).toBe(0.6667);
  });

  it('computes false-alarm rate on passing cases and precision = caught / (caught + false alarms)', () => {
    const pass = (id: string, falseAlarm: boolean): BenchCaseResult =>
      makeResult({
        id,
        status: 'pass',
        caught: null,
        commandCaught: null,
        targetCaught: null,
        falseAlarm,
        catchable: null,
      });
    const metrics = aggregateBenchMetrics([
      makeResult({ id: 'caught-1' }),
      makeResult({ id: 'caught-2' }),
      makeResult({ id: 'caught-3' }),
      pass('pass-1', true),
      pass('pass-2', false),
      pass('pass-3', false),
      pass('pass-4', false),
    ]);

    expect(metrics.passingCases).toBe(4);
    expect(metrics.falseAlarms).toBe(1);
    expect(metrics.falseAlarmRate).toBe(0.25);
    expect(metrics.precision).toBe(0.75);
  });

  it('counts refusals, cases with zero allowed commands (no_checks_run), and allowed commands proposed', () => {
    const metrics = aggregateBenchMetrics([
      makeResult({ id: 'a', allowedCommands: ['npm run test-ci', 'npm run lint'] }),
      makeResult({
        id: 'b',
        caught: false,
        commandCaught: false,
        allowedCommands: [],
        noChecksRun: true,
        predictedCommands: ['npm test'],
        refusedCommands: [{ command: 'npm test', reason: 'not in workflows' }],
      }),
      makeResult({
        id: 'c',
        status: 'pass',
        caught: null,
        commandCaught: null,
        targetCaught: null,
        falseAlarm: true,
        catchable: null,
        allowedCommands: [],
        noChecksRun: true,
        predictedCommands: [],
      }),
    ]);

    expect(metrics.allowlistRefusals).toBe(1);
    expect(metrics.noChecksRun).toBe(2);
    expect(metrics.allowedCommandsProposed).toBe(2);
  });

  it('returns null ratios (not NaN) when a denominator is zero', () => {
    const onlyPassing = aggregateBenchMetrics([
      makeResult({
        id: 'p',
        status: 'pass',
        caught: null,
        commandCaught: null,
        targetCaught: null,
        falseAlarm: false,
        catchable: null,
      }),
    ]);
    expect(onlyPassing.recall).toBeNull();
    expect(onlyPassing.precision).toBeNull();
    expect(onlyPassing.falseAlarmRate).toBe(0);

    const onlyFailingUncatchable = aggregateBenchMetrics([uncatchable]);
    expect(onlyFailingUncatchable.recall).toBeNull();
    expect(onlyFailingUncatchable.falseAlarmRate).toBeNull();
  });

  it('does not count errored cases as caught, missed, no_checks_run, or toward the recall denominator', () => {
    const metrics = aggregateBenchMetrics([
      makeResult({ id: 'ok' }),
      makeResult({
        id: 'err',
        caught: null,
        commandCaught: null,
        targetCaught: null,
        catchable: null,
        noChecksRun: false,
        allowedCommands: [],
        predictedCommands: [],
        error: 'HTTP 503',
      }),
    ]);
    expect(metrics.errors).toBe(1);
    expect(metrics.catchableFailing).toBe(1);
    expect(metrics.recall).toBe(1);
    expect(metrics.noChecksRun).toBe(0);
  });

  it('omits latency and throughput when telemetry is disabled (no-LLM baseline)', () => {
    const withTelemetry = aggregateBenchMetrics([makeResult()]);
    expect(withTelemetry.medianWallMs).toBe(100);

    const without = aggregateBenchMetrics([makeResult()], { includeTelemetry: false });
    expect(without.medianWallMs).toBeNull();
    expect(without.p95WallMs).toBeNull();
    expect(without.medianThinkMs).toBeNull();
    expect(without.medianTokPerSec).toBeNull();
    expect(without.caught).toBe(1);
  });
});

describe('[B1] bench scores only the commands check would execute', () => {
  // Ten distinct allowed commands, the failing one last, in one workflow file.
  const MANY = Array.from({ length: 9 }, (_, i) => `npm run lint${i}`);
  const manyWorkflows: VerifyWorkflowCommand[] = [
    ...MANY.map((command) => ({ file: '.github/workflows/ci.yml', job: 'lint', command })),
    { file: '.github/workflows/ci.yml', job: 'test', command: 'npm run test-ci' },
  ];

  it('uses the verify stage cap', () => {
    expect(DEFAULT_MAX_COMMANDS).toBe(8);
  });

  it('caps model predictions at the first DEFAULT_MAX_COMMANDS allowed commands, in proposal order', () => {
    const failing = makeFailCase();
    const score = scoreBenchCase(
      failing,
      think({ commands: [...MANY, 'npm run test-ci'] }),
      manyWorkflows,
    );
    expect(score.allowedCommands).toEqual(MANY.slice(0, DEFAULT_MAX_COMMANDS));
    // check would refuse the rest with the verify stage's cap reason, so bench does too.
    expect(score.refusedCommands.map((item) => item.command)).toEqual([
      ...MANY.slice(DEFAULT_MAX_COMMANDS),
      'npm run test-ci',
    ]);
    expect(score.refusedCommands[0]?.reason).toMatch(/maximum commands per verify run \(8\)/);
    expect(score.refusedCommands.every((item) => item.overCap === true)).toBe(true);
    expect(score.caught).toBe(false);
  });

  it('does not count commands dropped only by the cap as allowlist refusals', () => {
    const score = scoreBenchCase(
      makeFailCase(),
      think({ commands: [...MANY, 'npm run test-ci', 'rm -rf /'] }),
      manyWorkflows,
    );
    expect(score.refusedCommands).toHaveLength(3);
    const metrics = aggregateBenchMetrics([
      makeResult({
        id: 'capped',
        allowedCommands: score.allowedCommands,
        refusedCommands: score.refusedCommands,
      }),
    ]);
    // Only `rm -rf /` was refused by the allowlist; the other two were allowed but over the cap.
    expect(metrics.allowlistRefusals).toBe(1);
  });

  it('refuses file arguments to a build script without a checkout, like check does for tsc-backed scripts', () => {
    const workflows: VerifyWorkflowCommand[] = [
      { file: '.github/workflows/ci.yml', job: 'build', command: 'npm run build' },
      { file: '.github/workflows/ci.yml', job: 'test', command: 'npm test' },
    ];
    const score = scoreBenchCase(
      makeFailCase(),
      think({ commands: ['npm run build src/a.ts', 'npm test -- test/a.test.js'] }),
      workflows,
    );
    expect(score.allowedCommands).toEqual(['npm test -- test/a.test.js']);
    expect(score.refusedCommands.map((item) => item.command)).toEqual(['npm run build src/a.ts']);
  });

  it('does not count allowlist refusals or duplicates against the cap, like runVerify', () => {
    const failing = makeFailCase();
    const score = scoreBenchCase(
      failing,
      think({
        commands: ['rm -rf /', 'npm run lint0', 'npm run lint0', ...MANY.slice(1, 7), 'npm run test-ci'],
      }),
      manyWorkflows,
    );
    expect(score.allowedCommands).toEqual([...MANY.slice(0, 7), 'npm run test-ci']);
    expect(score.refusedCommands.map((item) => item.command)).toEqual(['rm -rf /']);
    expect(score.caught).toBe(true);
  });

  it('caps the no-LLM baseline at the first DEFAULT_MAX_COMMANDS allowed workflow commands, in file order', () => {
    const failing = makeFailCase();
    const output = buildNoLlmBaselineOutput(failing, manyWorkflows);
    expect(output.commands).toEqual(MANY.slice(0, DEFAULT_MAX_COMMANDS));
    const score = scoreBenchCase(failing, output, manyWorkflows);
    expect(score.refusedCommands).toEqual([]);
    expect(score.caught).toBe(false);
    // Still catchable: an allowed command could match, the baseline just never got to it.
    expect(score.catchable).toBe(true);
  });
});
