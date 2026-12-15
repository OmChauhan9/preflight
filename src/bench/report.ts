import { redactSecrets } from '../clients/http.js';
import { sanitizeBaseUrl } from '../telemetry/index.js';
import { DEFAULT_MAX_COMMANDS } from '../verify/index.js';
import type {
  BenchCaseResult,
  BenchCommandSource,
  BenchReport,
  BenchSummaryMetrics,
} from './types.js';

const MAX_COMMANDS_PER_CELL = 6;

function formatRatio(numerator: number, denominator: number): string {
  if (denominator <= 0) {
    return `${numerator} / ${denominator} (n/a)`;
  }
  const pct = ((numerator / denominator) * 100).toFixed(1);
  return `${numerator} / ${denominator} (${pct}%)`;
}

function formatMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return 'n/a';
  }
  return `${value.toFixed(1)}ms`;
}

function formatTokPerSec(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return 'n/a';
  }
  return `${value.toFixed(1)} tok/s`;
}

function formatPerCase(total: number, cases: number): string {
  if (cases <= 0) {
    return 'n/a';
  }
  return (total / cases).toFixed(1);
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function formatBoolCell(value: boolean | null): string {
  if (value === null) {
    return '-';
  }
  return value ? 'yes' : 'no';
}

function formatOutcomeCell(item: BenchCaseResult): string {
  if (item.error !== null) {
    return 'error';
  }
  if (item.status === 'fail') {
    if (item.caught === true) {
      return 'caught';
    }
    return item.catchable === false ? 'uncatchable' : 'missed';
  }
  return item.falseAlarm === true ? 'false_alarm' : 'clean';
}

function commandSourceLabel(source: BenchCommandSource): string {
  return source === 'workflows'
    ? '`workflows` (the repo\'s real `.github/workflows/*.yml` fetched at each case\'s `head_sha`)'
    : '`table` (**LEGACY**: a hand-written per-repo table in `src/bench/scorer.ts` that includes commands absent from the real workflows)';
}

function honestyNote(report: BenchReport): string {
  if (report.commandSource === 'table') {
    return [
      '> **Honesty Note (`mode: triage`, LEGACY `commandSource: table`):** These metrics measure static Stage 2 (`Think`) triage predictions and Stage 3 (`Verify`) allowlist validation against a hand-curated per-repo baseline table (`src/bench/scorer.ts`), which includes commands absent from the repos\' workflows, using benchmark case metadata (`changed_files`, `workflow_file`) without leaking ground-truth status, logs, or root-cause labels. The model sees that table in its prompt, so this mode is easy to game and is kept only to reproduce the historical run; prefer the default `workflows` source.',
      '> `Caught` requires proposing an allowlisted command matching the failing CI check; `Target Hit` is reported separately as a diagnostic metric. This is distinct from full local repository checkout and subprocess execution (see `bench/REPRO.md` for two manual scoped reproductions, not executed by Preflight; Preflight\'s allowlist would refuse these commands against these repos\' workflows).',
    ].join('\n');
  }
  return [
    '> **Honesty Note (`mode: triage`, `commandSource: workflows`):** These metrics measure static Stage 2 (`Think`) triage and Stage 3 (`Verify`) allowlist validation against each repo\'s REAL `.github/workflows/*.yml` fetched at the case\'s `head_sha`, parsed with Preflight\'s own workflow parser and checked with the real allowlist. As in `preflight check`, the model is shown those real workflow commands plus the changed file paths; it sees no diff hunks, no logs and no ground-truth labels, and no command is executed. This is distinct from full local repository checkout and subprocess execution (see `bench/REPRO.md`).',
    '>',
    '> `Caught` requires proposing a command that the real allowlist permits AND that equals (or is a legal scoping of) the case\'s `failing_command`. Failing cases whose `failing_command` is not a workflow `run:` step (for example, it is run by a workflow action such as `pre-commit/action`) cannot be caught by any allowlisted command: they are **uncatchable by design**, listed separately below and excluded from the recall denominator. A **false alarm** is a passing PR on which the model reported at least one `likely_failures` entry (a claim-based flag, independent of the commands it proposed). `Target Hit` is a diagnostic. Like `check`, at most ' +
      String(DEFAULT_MAX_COMMANDS) +
      ' allowed commands per case are scored (the first ones proposed; later ones are listed as refused with the cap reason but not counted in allowlist_refusals). The no-LLM baseline (propose the first ' +
      String(DEFAULT_MAX_COMMANDS) +
      ' allowlisted workflow commands in file order, flag every changed file) is scored by the identical scorer so the model can be compared against the trivial strategy.',
  ].join('\n');
}

function metricsRow(
  label: string,
  metrics: BenchSummaryMetrics,
): string {
  const cells = [
    label,
    formatRatio(metrics.caught, metrics.catchableFailing),
    formatRatio(metrics.falseAlarms, metrics.passingCases),
    formatRatio(metrics.caught, metrics.caught + metrics.falseAlarms),
    String(metrics.allowlistRefusals),
    String(metrics.noChecksRun),
    formatPerCase(metrics.allowedCommandsProposed, metrics.totalCases - metrics.errors),
  ];
  return `| ${cells.join(' | ')} |`;
}

function formatCommandList(commands: readonly string[]): string {
  if (commands.length === 0) {
    return '-';
  }
  const shown = commands
    .slice(0, MAX_COMMANDS_PER_CELL)
    .map((command) => `\`${escapeMarkdownCell(command)}\``);
  const hidden = commands.length - shown.length;
  return hidden > 0 ? `${shown.join(', ')} … (+${hidden} more)` : shown.join(', ');
}

function formatRefusedList(item: BenchCaseResult): string {
  if (item.refusedCommands.length === 0) {
    return '-';
  }
  const shown = item.refusedCommands
    .slice(0, MAX_COMMANDS_PER_CELL)
    .map(
      (refused) =>
        `\`${escapeMarkdownCell(refused.command)}\` (${escapeMarkdownCell(refused.reason)})`,
    );
  const hidden = item.refusedCommands.length - shown.length;
  return hidden > 0 ? `${shown.join(', ')} … (+${hidden} more)` : shown.join(', ');
}

/**
 * Renders a crisp, secret-redacted Markdown benchmark report suitable for `bench/results/summary.md`.
 */
export function renderBenchSummaryMarkdown(
  report: BenchReport,
  secrets: readonly (string | undefined)[] = [],
): string {
  const safeProvider = redactSecrets(report.provider, secrets);
  const safeModel = redactSecrets(report.model, secrets);
  const safeBaseUrl = sanitizeBaseUrl(report.baseUrl, secrets);
  const safeCasesDir = redactSecrets(report.casesDir, secrets);
  const { metrics } = report;
  const isBaselineRun = report.strategy === 'no-llm-baseline';
  const scoredCases = metrics.totalCases - metrics.errors;

  const strategyLabel = isBaselineRun
    ? `\`no-llm-baseline\` (no model: propose the first ${DEFAULT_MAX_COMMANDS} allowlisted workflow commands, flag every changed file)`
    : '`llm` (the model proposes commands)';

  const lines: string[] = [
    '# Preflight Benchmark Summary',
    '',
    `- **Run Timestamp:** \`${report.runTimestamp}\``,
    `- **Evaluation Mode:** \`${report.mode}\``,
    `- **Strategy:** ${strategyLabel}`,
    `- **CI Command Source:** ${commandSourceLabel(report.commandSource)}`,
    `- **Provider / Model:** \`${safeProvider}\` / \`${safeModel}\``,
    `- **Base URL:** ${safeBaseUrl.length > 0 ? `\`${safeBaseUrl}\`` : 'n/a'}`,
    `- **Cases Directory:** \`${safeCasesDir}\``,
    '',
    honestyNote(report),
    '',
    '## Summary Metrics',
    '',
    '| Metric | Value |',
    '| :--- | :--- |',
    `| total_cases | ${metrics.totalCases} (${metrics.failedCases} failing, ${metrics.passingCases} passing) |`,
    `| catchable failing cases (recall denominator) | ${metrics.catchableFailing} |`,
    `| uncatchable by design (excluded from recall denominator) | ${metrics.uncatchableFailing} |`,
    `| Caught / catchable failing (recall) | ${formatRatio(metrics.caught, metrics.catchableFailing)} |`,
    `| missed / catchable failing | ${formatRatio(metrics.missed, metrics.catchableFailing)} |`,
    `| Target Hit (diagnostic) / failing | ${formatRatio(metrics.targetCaught, metrics.failedCases)} |`,
    `| false_alarms / passing (false-alarm rate) | ${formatRatio(metrics.falseAlarms, metrics.passingCases)} |`,
    `| precision = caught / (caught + false_alarms) | ${formatRatio(metrics.caught, metrics.caught + metrics.falseAlarms)} |`,
    `| allowlist_refusals | ${metrics.allowlistRefusals} |`,
    `| no_checks_run (cases with zero allowed commands) | ${formatRatio(metrics.noChecksRun, scoredCases)} |`,
    `| allowed_commands_proposed | ${metrics.allowedCommandsProposed} (${formatPerCase(metrics.allowedCommandsProposed, scoredCases)} per case) |`,
    `| errors | ${metrics.errors} |`,
    `| median_wall_ms | ${formatMs(metrics.medianWallMs)} |`,
    `| p95_wall_ms | ${formatMs(metrics.p95WallMs)} |`,
    `| median_think_ms | ${formatMs(metrics.medianThinkMs)} |`,
    `| median_tok_per_s | ${formatTokPerSec(metrics.medianTokPerSec)} |`,
    '',
  ];

  const comparisonRows: string[] = [];
  if (!isBaselineRun) {
    comparisonRows.push(metricsRow(`model (${safeProvider} / ${safeModel})`, metrics));
  }
  const baselineMetrics = isBaselineRun ? metrics : report.baseline?.metrics;
  if (baselineMetrics !== undefined) {
    comparisonRows.push(metricsRow('no-LLM baseline', baselineMetrics));
  }
  if (comparisonRows.length > 0) {
    lines.push(
      !isBaselineRun && report.baseline !== undefined
        ? '## Model vs No-LLM Baseline'
        : '## No-LLM Baseline',
      '',
      'Same cases, command source, allowlist and scorer for every row. The baseline proposes the first ' +
        String(DEFAULT_MAX_COMMANDS) +
        ' workflow commands the allowlist permits, verbatim and in workflow file order (the verify stage\'s per-run command limit, which also caps the model\'s commands), and flags every changed file as a likely failure; it needs no API key. `Allowed cmds / case` is a cost proxy: a strategy that proposes more allowed commands runs more of the CI.',
      '',
      '| Row | Recall (caught / catchable) | False alarms (passing) | Precision | Refusals | no_checks_run | Allowed cmds / case |',
      '| :--- | :---: | :---: | :---: | :---: | :---: | :---: |',
      ...comparisonRows,
      '',
    );
  }

  const uncatchable = report.cases.filter((item) => item.catchable === false);
  lines.push(
    '## Uncatchable by Design',
    '',
    'Failing cases that no command the real allowlist permits can catch: the `failing_command` is not a workflow `run:` step (typically a workflow action such as `pre-commit/action` runs it). They are reported here, not hidden, and excluded from the recall denominator.',
    '',
  );
  if (uncatchable.length === 0) {
    lines.push('None.', '');
  } else {
    lines.push('| Case ID | Repo | Why |', '| :--- | :--- | :--- |');
    for (const item of uncatchable) {
      lines.push(
        `| \`${escapeMarkdownCell(item.id)}\` | ${escapeMarkdownCell(item.repo)} | ${escapeMarkdownCell(redactSecrets(item.uncatchableReason ?? 'unknown', secrets))} |`,
      );
    }
    lines.push('');
  }

  lines.push(
    '## Proposed Commands Per Case',
    '',
    `Allowed = permitted by the allowlist; Refused = rejected, with the allowlist's reason. Each list is capped at ${MAX_COMMANDS_PER_CELL} commands here; \`results.json\` has the full lists.`,
    '',
    '| Case ID | Outcome | Allowed | Refused |',
    '| :--- | :---: | :--- | :--- |',
  );
  for (const item of report.cases) {
    lines.push(
      `| \`${escapeMarkdownCell(item.id)}\` | ${formatOutcomeCell(item)} | ${redactSecrets(formatCommandList(item.allowedCommands), secrets)} | ${redactSecrets(formatRefusedList(item), secrets)} |`,
    );
  }

  lines.push(
    '',
    '## Per-Case Results',
    '',
    '| Case ID | Repo | PR | Lang | Status | Outcome | Catchable | Command | Target Hit | Allowed | Refused | Wall (ms) | Think (ms) | tok/s | Error |',
    '| :--- | :--- | :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |',
  );

  for (const item of report.cases) {
    const errorCell =
      item.error !== null
        ? escapeMarkdownCell(redactSecrets(item.error, secrets))
        : '-';
    const tokCell =
      !isBaselineRun && item.tokPerSec !== null && Number.isFinite(item.tokPerSec)
        ? item.tokPerSec.toFixed(1)
        : 'n/a';
    const wallCell = isBaselineRun ? 'n/a' : item.wallTimeMs.toFixed(1);
    const thinkCell = isBaselineRun ? 'n/a' : item.thinkMs.toFixed(1);
    lines.push(
      `| \`${escapeMarkdownCell(item.id)}\` | ${escapeMarkdownCell(item.repo)} | #${item.pr} | ${escapeMarkdownCell(item.language)} | ${item.status} | ${formatOutcomeCell(item)} | ${formatBoolCell(item.catchable)} | ${formatBoolCell(item.commandCaught)} | ${formatBoolCell(item.targetCaught)} | ${item.allowedCommands.length} | ${item.refusedCommands.length} | ${wallCell} | ${thinkCell} | ${tokCell} | ${errorCell} |`,
    );
  }

  return redactSecrets(lines.join('\n'), secrets);
}

/**
 * Formats a BenchReport into concise, secret-redacted terminal output.
 */
export function formatBenchReport(
  report: BenchReport,
  secrets: readonly (string | undefined)[] = [],
): string {
  const safeProvider = redactSecrets(report.provider, secrets);
  const safeModel = redactSecrets(report.model, secrets);
  const safeBaseUrl = sanitizeBaseUrl(report.baseUrl, secrets);
  const { metrics } = report;
  const isBaselineRun = report.strategy === 'no-llm-baseline';
  const scoredCases = metrics.totalCases - metrics.errors;

  const providerHeader = isBaselineRun
    ? `none (no-LLM baseline: first ${DEFAULT_MAX_COMMANDS} allowed workflow commands, every changed file)`
    : safeBaseUrl.length > 0
      ? `${safeProvider} / ${safeModel} (${safeBaseUrl})`
      : `${safeProvider} / ${safeModel}`;
  const sourceHeader =
    report.commandSource === 'workflows'
      ? 'commandSource: workflows (real .github/workflows at each head_sha)'
      : 'commandSource: table (LEGACY hand-written table, not the real workflows)';

  const lines: string[] = [
    `Preflight Benchmark (${report.mode})`,
    `  Provider                    : ${providerHeader}`,
    `  CI command source           : ${sourceHeader}`,
    `  Timestamp                   : ${report.runTimestamp}`,
    `  Cases                       : ${metrics.totalCases} total (${metrics.failedCases} failed, ${metrics.passingCases} passing)`,
    `  Recall (caught / catchable) : ${formatRatio(metrics.caught, metrics.catchableFailing)} [missed ${metrics.missed}/${metrics.catchableFailing}]`,
    `  Uncatchable by design       : ${metrics.uncatchableFailing} (excluded from the recall denominator)`,
    `  Target Hit (diagnostic)     : ${formatRatio(metrics.targetCaught, metrics.failedCases)}`,
    `  False alarms (pass)         : ${formatRatio(metrics.falseAlarms, metrics.passingCases)}`,
    `  Precision                   : ${formatRatio(metrics.caught, metrics.caught + metrics.falseAlarms)}`,
    `  Allowlist refusals          : ${metrics.allowlistRefusals}`,
    `  no_checks_run               : ${formatRatio(metrics.noChecksRun, scoredCases)}`,
    `  Errors                      : ${metrics.errors}${metrics.errors > 0 ? ' (errored cases are excluded from recall)' : ''}`,
  ];

  if (!isBaselineRun) {
    lines.push(
      `  Wall time                   : median ${formatMs(metrics.medianWallMs)} | p95 ${formatMs(metrics.p95WallMs)}`,
      `  Think / throughput          : median think ${formatMs(metrics.medianThinkMs)} | median ${formatTokPerSec(metrics.medianTokPerSec)}`,
    );
  }

  if (report.baseline !== undefined) {
    const baseline = report.baseline.metrics;
    lines.push(
      `  No-LLM baseline             : recall ${formatRatio(baseline.caught, baseline.catchableFailing)} | false alarms ${formatRatio(baseline.falseAlarms, baseline.passingCases)} | precision ${formatRatio(baseline.caught, baseline.caught + baseline.falseAlarms)} | refusals ${baseline.allowlistRefusals} | no_checks_run ${baseline.noChecksRun}`,
    );
  }

  const erroredCases = report.cases.filter((item) => item.error !== null);
  if (erroredCases.length > 0) {
    lines.push('', 'Case errors:');
    for (const item of erroredCases) {
      lines.push(`  - ${item.id}: ${redactSecrets(item.error ?? '', secrets)}`);
    }
  }

  if (report.writtenFiles !== undefined) {
    lines.push(
      '',
      `Written summary : ${redactSecrets(report.writtenFiles.summaryPath, secrets)}`,
      `Written results : ${redactSecrets(report.writtenFiles.resultsPath, secrets)}`,
    );
  }

  if (report.outputNotWritten !== undefined) {
    lines.push('', `Output not written: ${redactSecrets(report.outputNotWritten, secrets)}`);
  }

  lines.push(
    '',
    'Note: mode=triage evaluates static Think predictions + workflow allowlist validation (distinct from local repo checkout execution).',
  );

  return redactSecrets(lines.join('\n'), secrets);
}
