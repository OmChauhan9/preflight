import type { LikelyFailure } from '../think/types.js';
import type { VerifyWorkflowCommand } from '../verify/index.js';
import type { GhExecFn } from './workflows-fetch.js';

export type BenchStatusFilter = 'fail' | 'pass' | 'all';

export type BenchCaseStatus = 'fail' | 'pass';

/**
 * Where the CI commands that the model sees (and that the allowlist is checked against) come from.
 * - `workflows`: the repo's real `.github/workflows/*.yml` fetched at each case's `head_sha`.
 * - `table`: LEGACY hand-written per-repo table (`REPO_BASELINE_COMMANDS` in `scorer.ts`), which
 *   includes commands absent from the real workflows. Kept only to reproduce the historical run.
 */
export type BenchCommandSource = 'workflows' | 'table';

/** `llm` runs the model; `no-llm-baseline` is the trivial strategy that needs no API key. */
export type BenchStrategy = 'llm' | 'no-llm-baseline';

export interface BenchLabelVerified {
  checked_against_log: boolean;
  checked_against_diff: boolean;
  notes: string;
}

export interface BenchCase {
  id: string;
  status: BenchCaseStatus;
  repo: string;
  pr: number;
  pr_url: string;
  language: string;
  base_sha: string;
  head_sha: string;
  workflow_file: string;
  run_id: number;
  run_url: string;
  failing_job: string | null;
  failing_command: string | null;
  log_excerpt: string | null;
  changed_files: string[];
  root_cause_label: string;
  label_verified: BenchLabelVerified;
}

export interface BenchClientMeta {
  provider: string;
  model: string;
  baseUrl: string;
}

export interface BenchCaseContext {
  budgetedContext: string;
  workflowCommands: VerifyWorkflowCommand[];
  /** Base names of the workflow files the commands were parsed from (real-workflow mode). */
  workflowFiles?: string[];
}

export interface LoadBenchCasesOptions {
  cwd: string;
  casesDir?: string;
  caseId?: string;
  status?: BenchStatusFilter;
  language?: string;
  limit?: number;
}

export interface BenchOptions {
  cwd: string;
  casesDir?: string;
  caseId?: string;
  status?: BenchStatusFilter;
  language?: string;
  limit?: number;
  outDir?: string;
  think?: boolean;
  delayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  maxCompletionTokens?: number;
  maxInputTokens?: number;
  secrets?: readonly string[];
  /** CI command source. Default `workflows` (real workflow files at each case's head SHA). */
  commandSource?: BenchCommandSource;
  /** Directory for fetched workflow files. Default `~/.cache/preflight-bench`; must be outside the repo. */
  workflowsCacheDir?: string;
  /** `gh` runner override (tests); defaults to the installed `gh` CLI. */
  ghExec?: GhExecFn;
  loadCaseContext?: (
    benchCase: BenchCase,
  ) => Promise<BenchCaseContext> | BenchCaseContext;
}

export interface BenchRefusedCommand {
  command: string;
  reason: string;
  /**
   * True when the allowlist allowed the command and only the per-run command cap dropped
   * it. Such entries are listed but not counted as allowlist refusals.
   */
  overCap?: boolean;
}

export interface BenchCaseUsage {
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
}

export interface BenchCaseScore {
  caught: boolean | null;
  commandCaught: boolean | null;
  targetCaught: boolean | null;
  falseAlarm: boolean | null;
  /**
   * Failing cases only: whether any command the allowlist permits can match the failing command.
   * `false` means uncatchable by design (e.g. the command is run by a workflow action, not a `run:` step).
   */
  catchable: boolean | null;
  uncatchableReason: string | null;
  predictedCommands: string[];
  allowedCommands: string[];
  refusedCommands: BenchRefusedCommand[];
}

export interface BenchCaseResult {
  id: string;
  repo: string;
  pr: number;
  language: string;
  status: BenchCaseStatus;
  caught: boolean | null;
  commandCaught: boolean | null;
  targetCaught: boolean | null;
  falseAlarm: boolean | null;
  catchable: boolean | null;
  uncatchableReason: string | null;
  /** True when no proposed command was allowed (the verify stage would return `no_checks_run`). */
  noChecksRun: boolean;
  predictedCommands: string[];
  allowedCommands: string[];
  refusedCommands: BenchRefusedCommand[];
  workflowFiles: string[];
  workflowCommandCount: number;
  affectedJobs: string[];
  likelyFailureCount: number;
  likelyFailures: LikelyFailure[];
  thinkAttempts: number;
  wallTimeMs: number;
  thinkMs: number;
  tokPerSec: number | null;
  usage: BenchCaseUsage;
  error: string | null;
}

export interface BenchSummaryMetrics {
  totalCases: number;
  failedCases: number;
  passingCases: number;
  /** Failing cases (not errored) that an allowlisted command could catch: the recall denominator. */
  catchableFailing: number;
  /** Failing cases uncatchable by design, reported separately and excluded from recall. */
  uncatchableFailing: number;
  caught: number;
  commandCaught: number;
  targetCaught: number;
  /** Catchable failing cases that were not caught. */
  missed: number;
  falseAlarms: number;
  /** `caught / catchableFailing`, or null when nothing is catchable. */
  recall: number | null;
  /** `falseAlarms / passingCases`, or null when there are no passing cases. */
  falseAlarmRate: number | null;
  /** `caught / (caught + falseAlarms)`, or null when both are zero. */
  precision: number | null;
  allowlistRefusals: number;
  /** Non-errored cases where no proposed command was allowed. */
  noChecksRun: number;
  /** Total allowed commands proposed across non-errored cases (a cost proxy). */
  allowedCommandsProposed: number;
  errors: number;
  medianWallMs: number | null;
  p95WallMs: number | null;
  medianThinkMs: number | null;
  medianTokPerSec: number | null;
}

export interface BenchWrittenFiles {
  summaryPath: string;
  resultsPath: string;
}

export interface BenchBaselineReport {
  strategy: 'no-llm-baseline';
  commandSource: BenchCommandSource;
  metrics: BenchSummaryMetrics;
  cases: BenchCaseResult[];
}

export interface BenchReport {
  mode: 'triage';
  strategy: BenchStrategy;
  commandSource: BenchCommandSource;
  provider: string;
  model: string;
  baseUrl: string;
  runTimestamp: string;
  casesDir: string;
  metrics: BenchSummaryMetrics;
  cases: BenchCaseResult[];
  /**
   * The no-LLM baseline scored by the same scorer in the same mode. Computed for free at the end
   * of every `llm` run; absent on `no-llm-baseline` runs, whose own metrics are the baseline.
   */
  baseline?: BenchBaselineReport;
  writtenFiles?: BenchWrittenFiles;
  /**
   * Set (instead of `writtenFiles`) when `outDir` was requested but summary.md and
   * results.json were deliberately not written because the run was not trustworthy.
   */
  outputNotWritten?: string;
}
