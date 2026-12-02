import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { defaultSleep, redactSecrets } from '../clients/http.js';
import type { LlmClient } from '../clients/types.js';
import { computeTelemetry, sanitizeBaseUrl } from '../telemetry/index.js';
import {
  runThink,
  ThinkValidationError,
  type ThinkOptions,
} from '../think/index.js';
import { loadBenchCases } from './loader.js';
import { renderBenchSummaryMarkdown } from './report.js';
import {
  aggregateBenchMetrics,
  buildDefaultCaseContext,
  buildNoLlmBaselineOutput,
  scoreBenchCase,
} from './scorer.js';
import type {
  BenchBaselineReport,
  BenchCase,
  BenchCaseContext,
  BenchCaseResult,
  BenchClientMeta,
  BenchCommandSource,
  BenchOptions,
  BenchReport,
  LoadBenchCasesOptions,
} from './types.js';
import { buildWorkflowCaseContext, parseWorkflowFiles } from './workflow-context.js';
import {
  assertCacheOutsideRepo,
  defaultWorkflowsCacheDir,
  prefetchRepoWorkflows,
  workflowRequestKey,
} from './workflows-fetch.js';

type ContextResolver = (benchCase: BenchCase) => Promise<BenchCaseContext>;

function roundOneDecimal(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return rounded === 0 ? 0 : rounded;
}

function formatReportCasesDir(cwd: string, resolvedCasesDir: string): string {
  const resolvedCwd = path.resolve(cwd);
  const relative = path.relative(resolvedCwd, resolvedCasesDir);
  if (relative === '') {
    return '.';
  }
  const isOutside =
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative);
  if (isOutside) {
    return resolvedCasesDir;
  }
  return relative.split(path.sep).join('/');
}

function serializeRedactedReportJson(
  report: BenchReport,
  secrets: readonly string[] = [],
): string {
  const json = JSON.stringify(
    report,
    (_key, value: unknown) =>
      typeof value === 'string' ? redactSecrets(value, secrets) : value,
    2,
  );
  return `${redactSecrets(json, secrets)}\n`;
}

function validateBenchOptions(options: BenchOptions): void {
  if (
    options.maxCompletionTokens !== undefined &&
    (!Number.isInteger(options.maxCompletionTokens) ||
      options.maxCompletionTokens <= 0)
  ) {
    throw new RangeError('maxCompletionTokens must be a positive integer');
  }

  if (
    options.maxInputTokens !== undefined &&
    (!Number.isFinite(options.maxInputTokens) || options.maxInputTokens < 0)
  ) {
    throw new RangeError('maxInputTokens must be a non-negative finite number');
  }

  if (
    options.delayMs !== undefined &&
    (!Number.isFinite(options.delayMs) ||
      !Number.isInteger(options.delayMs) ||
      options.delayMs < 0)
  ) {
    throw new RangeError('delayMs must be a non-negative finite integer');
  }
}

function resolveCasesDir(options: BenchOptions): string {
  return options.casesDir !== undefined && options.casesDir.trim().length > 0
    ? path.resolve(options.cwd, options.casesDir)
    : path.resolve(options.cwd, 'bench/cases');
}

function loadCasesForRun(options: BenchOptions, resolvedCasesDir: string): BenchCase[] {
  const loadOptions: LoadBenchCasesOptions = {
    cwd: options.cwd,
    casesDir: resolvedCasesDir,
  };
  if (options.caseId !== undefined) {
    loadOptions.caseId = options.caseId;
  }
  if (options.status !== undefined) {
    loadOptions.status = options.status;
  }
  if (options.language !== undefined) {
    loadOptions.language = options.language;
  }
  if (options.limit !== undefined) {
    loadOptions.limit = options.limit;
  }
  return loadBenchCases(loadOptions);
}

/**
 * Resolves, once per case, the context the model is shown and the workflow commands the
 * allowlist is checked against. In real-workflow mode (the default) every case's workflow
 * files are fetched (or read from the cache) BEFORE any LLM call, so a missing or
 * unauthenticated `gh` aborts the run immediately instead of mid-way.
 */
async function createContextResolver(
  cases: readonly BenchCase[],
  options: BenchOptions,
  commandSource: BenchCommandSource,
): Promise<ContextResolver> {
  const memo = new Map<string, Promise<BenchCaseContext>>();
  const memoize = (
    benchCase: BenchCase,
    build: () => Promise<BenchCaseContext> | BenchCaseContext,
  ): Promise<BenchCaseContext> => {
    let pending = memo.get(benchCase.id);
    if (pending === undefined) {
      pending = (async () => build())();
      memo.set(benchCase.id, pending);
    }
    return pending;
  };

  const seam = options.loadCaseContext;
  if (seam !== undefined) {
    return (benchCase) => memoize(benchCase, () => seam(benchCase));
  }

  if (commandSource === 'table') {
    return (benchCase) =>
      memoize(benchCase, () => buildDefaultCaseContext(benchCase, options.maxInputTokens));
  }

  const contexts = new Map<string, BenchCaseContext>();
  if (cases.length > 0) {
    if (options.workflowsCacheDir !== undefined) {
      assertCacheOutsideRepo(options.workflowsCacheDir, options.cwd);
    }
    const cacheDir = options.workflowsCacheDir ?? defaultWorkflowsCacheDir();
    const fetched = await prefetchRepoWorkflows(
      cases.map((benchCase) => ({ repo: benchCase.repo, sha: benchCase.head_sha })),
      options.ghExec !== undefined ? { cacheDir, ghExec: options.ghExec } : { cacheDir },
    );

    for (const benchCase of cases) {
      const key = workflowRequestKey(benchCase.repo, benchCase.head_sha);
      const files = fetched.get(key)?.files ?? [];
      if (!files.some((file) => file.path === benchCase.workflow_file)) {
        throw new Error(
          `Case ${benchCase.id}: workflow_file ${benchCase.workflow_file} was not found among the ` +
            `.github/workflows files fetched for ${key} (found: ${
              files.length > 0 ? files.map((file) => file.name).join(', ') : 'none'
            })`,
        );
      }
      contexts.set(
        benchCase.id,
        buildWorkflowCaseContext(
          benchCase,
          parseWorkflowFiles(files, key),
          files.map((file) => file.name),
          options.maxInputTokens,
        ),
      );
    }
  }

  return (benchCase) =>
    memoize(benchCase, () => {
      const context = contexts.get(benchCase.id);
      if (context === undefined) {
        throw new Error(`No workflow context was prepared for case ${benchCase.id}`);
      }
      return context;
    });
}

function errorMessage(error: unknown, secrets: readonly string[]): string {
  return redactSecrets(error instanceof Error ? error.message : String(error), secrets);
}

interface ErroredResultDetails {
  wallTimeMs?: number;
  thinkMs?: number;
  thinkAttempts?: number;
  context?: BenchCaseContext | null;
}

function buildErroredResult(
  benchCase: BenchCase,
  message: string,
  details: ErroredResultDetails,
): BenchCaseResult {
  return {
    id: benchCase.id,
    repo: benchCase.repo,
    pr: benchCase.pr,
    language: benchCase.language,
    status: benchCase.status,
    caught: null,
    commandCaught: null,
    targetCaught: null,
    falseAlarm: null,
    catchable: null,
    uncatchableReason: null,
    noChecksRun: false,
    predictedCommands: [],
    allowedCommands: [],
    refusedCommands: [],
    workflowFiles: [...(details.context?.workflowFiles ?? [])],
    workflowCommandCount: details.context?.workflowCommands.length ?? 0,
    affectedJobs: [],
    likelyFailureCount: 0,
    likelyFailures: [],
    thinkAttempts: details.thinkAttempts ?? 0,
    wallTimeMs: details.wallTimeMs ?? 0,
    thinkMs: details.thinkMs ?? 0,
    tokPerSec: null,
    usage: { prompt_tokens: null, completion_tokens: null, total_tokens: null },
    error: message,
  };
}

/**
 * Scores the trivial no-LLM strategy (propose the first allowed workflow commands, up to the
 * verify cap, and list every changed file) through the same scorer and context as the model
 * run. Free and deterministic.
 */
async function scoreNoLlmBaseline(
  cases: readonly BenchCase[],
  contextFor: ContextResolver,
  secrets: readonly string[],
): Promise<BenchCaseResult[]> {
  const results: BenchCaseResult[] = [];
  for (const benchCase of cases) {
    let context: BenchCaseContext | null = null;
    try {
      context = await contextFor(benchCase);
      const output = buildNoLlmBaselineOutput(benchCase, context.workflowCommands);
      const score = scoreBenchCase(benchCase, output, context.workflowCommands);
      results.push({
        id: benchCase.id,
        repo: benchCase.repo,
        pr: benchCase.pr,
        language: benchCase.language,
        status: benchCase.status,
        caught: score.caught,
        commandCaught: score.commandCaught,
        targetCaught: score.targetCaught,
        falseAlarm: score.falseAlarm,
        catchable: score.catchable,
        uncatchableReason: score.uncatchableReason,
        noChecksRun: score.allowedCommands.length === 0,
        predictedCommands: score.predictedCommands,
        allowedCommands: score.allowedCommands,
        refusedCommands: score.refusedCommands,
        workflowFiles: [...(context.workflowFiles ?? [])],
        workflowCommandCount: context.workflowCommands.length,
        affectedJobs: [...output.affected_jobs],
        likelyFailureCount: output.likely_failures.length,
        likelyFailures: output.likely_failures.map((item) => ({ ...item })),
        thinkAttempts: 0,
        wallTimeMs: 0,
        thinkMs: 0,
        tokPerSec: null,
        usage: { prompt_tokens: null, completion_tokens: null, total_tokens: null },
        error: null,
      });
    } catch (error: unknown) {
      results.push(buildErroredResult(benchCase, errorMessage(error, secrets), { context }));
    }
  }
  return results;
}

/**
 * Writes `summary.md` and `results.json` unless the run is not trustworthy: a run that matched
 * nothing or hit errors must never replace results that may have been committed from a good
 * run, so output is only written when every case produced a real result.
 */
function writeReportOutputs(
  report: BenchReport,
  options: BenchOptions,
  secrets: readonly string[],
): void {
  if (options.outDir === undefined || options.outDir.trim().length === 0) {
    return;
  }
  const { cases, metrics } = report;
  const skipReason =
    cases.length === 0
      ? 'no benchmark cases matched the given filters'
      : metrics.errors > 0
        ? `${metrics.errors} of ${cases.length} ${cases.length === 1 ? 'case' : 'cases'} errored`
        : null;

  if (skipReason !== null) {
    report.outputNotWritten = `summary.md and results.json were not written: ${skipReason}`;
    return;
  }

  const resolvedOutDir = path.resolve(options.cwd, options.outDir);
  mkdirSync(resolvedOutDir, { recursive: true });
  const summaryPath = path.join(resolvedOutDir, 'summary.md');
  const resultsPath = path.join(resolvedOutDir, 'results.json');

  const summaryMarkdown = `${redactSecrets(renderBenchSummaryMarkdown(report, secrets), secrets)}\n`;
  const resultsJson = serializeRedactedReportJson(report, secrets);

  writeFileSync(summaryPath, summaryMarkdown, 'utf8');
  writeFileSync(resultsPath, resultsJson, 'utf8');
  report.writtenFiles = { summaryPath, resultsPath };
}

/**
 * Runs the sequential (single-flight) Preflight benchmark evaluation loop across
 * loaded `bench/cases/*.json` cases, scores Think outputs against workflow-derived
 * allowlists and ground-truth labels, and optionally writes `summary.md` and `results.json`.
 *
 * By default the CI commands shown to the model, and the allowlist its proposals are checked
 * against, are the repo's real `.github/workflows` at each case's `head_sha` (fetched with
 * read-only `gh api` and cached outside the repo). `commandSource: 'table'` selects the LEGACY
 * hand-written table. The free no-LLM baseline is scored through the same scorer at the end of
 * every run and attached as `report.baseline`.
 */
export async function runBench(
  options: BenchOptions,
  client: LlmClient,
  clientMeta: BenchClientMeta,
): Promise<BenchReport> {
  validateBenchOptions(options);

  const resolvedCasesDir = resolveCasesDir(options);
  const cases = loadCasesForRun(options, resolvedCasesDir);
  const commandSource = options.commandSource ?? 'workflows';
  const contextFor = await createContextResolver(cases, options, commandSource);

  const runTimestamp = new Date().toISOString();
  const secrets = options.secrets ?? [];
  const safeProvider = redactSecrets(clientMeta.provider, secrets);
  const safeModel = redactSecrets(clientMeta.model, secrets);
  const safeBaseUrl = sanitizeBaseUrl(clientMeta.baseUrl, secrets);

  const thinkOptions: ThinkOptions = {};
  if (options.think !== undefined) {
    thinkOptions.think = options.think;
  }
  if (options.maxCompletionTokens !== undefined) {
    thinkOptions.maxCompletionTokens = options.maxCompletionTokens;
  }
  if (
    clientMeta.model.trim().length > 0 &&
    clientMeta.model !== client.model
  ) {
    thinkOptions.model = clientMeta.model;
  }

  const delayMs = options.delayMs ?? 0;
  const sleep = options.sleepFn ?? defaultSleep;
  const results: BenchCaseResult[] = [];

  // Strictly sequential single-flight execution across benchmark cases.
  for (const [index, benchCase] of cases.entries()) {
    if (index > 0 && delayMs > 0) {
      await sleep(delayMs);
    }

    const caseStartMs = performance.now();
    let thinkStartMs: number | null = null;
    let context: BenchCaseContext | null = null;

    try {
      context = await contextFor(benchCase);

      thinkStartMs = performance.now();
      const thinkResult = await runThink(
        {
          budgetedContext: context.budgetedContext,
          workflowCommands: context.workflowCommands,
          changedFiles: benchCase.changed_files,
        },
        client,
        thinkOptions,
      );
      const measuredThinkMs = Math.max(0, performance.now() - thinkStartMs);
      const thinkMs = Math.max(measuredThinkMs, thinkResult.wallTimeMs);

      const score = scoreBenchCase(
        benchCase,
        thinkResult.output,
        context.workflowCommands,
      );

      const measuredWallMs = Math.max(0, performance.now() - caseStartMs);
      const totalWallMs = Math.max(measuredWallMs, thinkMs);

      const telemetry = computeTelemetry({
        provider: safeProvider,
        model: safeModel,
        base_url: safeBaseUrl,
        usage: thinkResult.usage,
        time_info: thinkResult.timeInfo,
        timing_ms: {
          gather_ms: 0,
          think_ms: thinkMs,
          verify_ms: 0,
          total_wall_ms: totalWallMs,
        },
        secrets,
      });

      results.push({
        id: benchCase.id,
        repo: benchCase.repo,
        pr: benchCase.pr,
        language: benchCase.language,
        status: benchCase.status,
        caught: score.caught,
        commandCaught: score.commandCaught,
        targetCaught: score.targetCaught,
        falseAlarm: score.falseAlarm,
        catchable: score.catchable,
        uncatchableReason: score.uncatchableReason,
        noChecksRun: score.allowedCommands.length === 0,
        predictedCommands: score.predictedCommands,
        allowedCommands: score.allowedCommands,
        refusedCommands: score.refusedCommands,
        workflowFiles: [...(context.workflowFiles ?? [])],
        workflowCommandCount: context.workflowCommands.length,
        affectedJobs: [...thinkResult.output.affected_jobs],
        likelyFailureCount: thinkResult.output.likely_failures.length,
        likelyFailures: thinkResult.output.likely_failures.map((item) => ({ ...item })),
        thinkAttempts: thinkResult.attempts,
        wallTimeMs: telemetry.timing_ms.total_wall_ms,
        thinkMs: telemetry.timing_ms.think_ms,
        tokPerSec: telemetry.tok_per_s,
        usage: telemetry.usage,
        error: null,
      });
    } catch (error: unknown) {
      const nowMs = performance.now();
      results.push(
        buildErroredResult(benchCase, errorMessage(error, secrets), {
          wallTimeMs: roundOneDecimal(Math.max(0, nowMs - caseStartMs)),
          thinkMs:
            thinkStartMs !== null
              ? roundOneDecimal(Math.max(0, nowMs - thinkStartMs))
              : 0,
          thinkAttempts: error instanceof ThinkValidationError ? error.attempts : 0,
          context,
        }),
      );
    }
  }

  const metrics = aggregateBenchMetrics(results);

  const baselineResults = await scoreNoLlmBaseline(cases, contextFor, secrets);
  const baseline: BenchBaselineReport = {
    strategy: 'no-llm-baseline',
    commandSource,
    metrics: aggregateBenchMetrics(baselineResults, { includeTelemetry: false }),
    cases: baselineResults,
  };

  const report: BenchReport = {
    mode: 'triage',
    strategy: 'llm',
    commandSource,
    provider: safeProvider,
    model: safeModel,
    baseUrl: safeBaseUrl,
    runTimestamp,
    casesDir: formatReportCasesDir(options.cwd, resolvedCasesDir),
    metrics,
    cases: results,
    baseline,
  };

  writeReportOutputs(report, options, secrets);
  return report;
}

/**
 * Runs ONLY the trivial no-LLM strategy (propose the first allowed workflow commands, up to the
 * verify cap, and list every changed file) through the same context, scorer and metrics as
 * {@link runBench}. Needs no API key and
 * makes no LLM call; real-workflow mode still needs an authenticated `gh` (or a warm cache).
 * Its numbers are the bar a model has to beat.
 */
export async function runBaselineBench(options: BenchOptions): Promise<BenchReport> {
  validateBenchOptions(options);

  const resolvedCasesDir = resolveCasesDir(options);
  const cases = loadCasesForRun(options, resolvedCasesDir);
  const commandSource = options.commandSource ?? 'workflows';
  const contextFor = await createContextResolver(cases, options, commandSource);

  const runTimestamp = new Date().toISOString();
  const secrets = options.secrets ?? [];
  const results = await scoreNoLlmBaseline(cases, contextFor, secrets);

  const report: BenchReport = {
    mode: 'triage',
    strategy: 'no-llm-baseline',
    commandSource,
    provider: 'none',
    model: 'no-llm-baseline',
    baseUrl: '',
    runTimestamp,
    casesDir: formatReportCasesDir(options.cwd, resolvedCasesDir),
    metrics: aggregateBenchMetrics(results, { includeTelemetry: false }),
    cases: results,
  };

  writeReportOutputs(report, options, secrets);
  return report;
}
