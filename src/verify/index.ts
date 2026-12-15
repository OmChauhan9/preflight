import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { planCommands } from './plan.js';
import { executeCommand } from './runner.js';
import { outputShowsZeroTestsRan } from './zero-tests.js';
import {
  DEFAULT_MAX_COMMANDS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  type CommandCheckResult,
  type RefusedCommand,
  type VerifyOptions,
  type VerifyResult,
  type VerifyVerdict,
  type VerifyVerdictMessage,
  type VerifyWorkflowCommand,
} from './types.js';

export {
  DEFAULT_MAX_COMMANDS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  maxCommandsExceededReason,
  type AllowlistDecision,
  type CheckAllowlistOptions,
  type CommandCheckResult,
  type CommandCheckStatus,
  type ExecuteCommandOptions,
  type ExecuteCommandResult,
  type RefusedCommand,
  type SpawnCommandFn,
  type TokenizeResult,
  type VerifyOptions,
  type VerifyResult,
  type VerifyVerdict,
  type VerifyVerdictMessage,
  type VerifyWorkflowCommand,
} from './types.js';
export {
  checkCommandAllowlist,
  extractCommandSignature,
  tokenizeCommand,
} from './allowlist.js';
export { executeCommand, STRIPPED_CHILD_ENV_KEYS } from './runner.js';
export { outputShowsZeroTestsRan } from './zero-tests.js';
export {
  planCommands,
  type PlanCommandsOptions,
  type PlannedCommand,
  type PlannedExecution,
  type PlannedRefusal,
} from './plan.js';

export async function runVerify(
  candidateCommands: readonly string[],
  workflowCommands: readonly VerifyWorkflowCommand[],
  options: VerifyOptions,
): Promise<VerifyResult> {
  const verifyStart = performance.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const maxCommands =
    options.maxCommands !== undefined &&
    Number.isFinite(options.maxCommands) &&
    options.maxCommands >= 0
      ? Math.floor(options.maxCommands)
      : DEFAULT_MAX_COMMANDS;
  const spawnCommand = options.spawnCommand ?? executeCommand;
  const repoRoot = resolve(options.cwd);

  const results: CommandCheckResult[] = [];
  const refusedCommands: RefusedCommand[] = [];
  let executedCount = 0;
  let passedCount = 0;
  let noTestsCount = 0;
  let hasFailure = false;

  for (const planned of planCommands(candidateCommands, workflowCommands, {
    repoRoot,
    maxCommands,
  })) {
    const { command } = planned;
    if (planned.kind === 'refused') {
      refusedCommands.push({ command, reason: planned.reason });
      results.push({
        command,
        status: 'refused',
        exitCode: null,
        durationMs: 0,
        stdout: '',
        stderr: '',
        refusalReason: planned.reason,
      });
      continue;
    }

    const execResult = await spawnCommand(planned.binary, planned.args, {
      cwd: planned.cwd ?? repoRoot,
      timeoutMs,
      maxOutputBytes,
    });
    executedCount += 1;

    const exitedZero = execResult.exitCode === 0 && execResult.status === 'passed';
    const status: 'passed' | 'failed' | 'timed_out' | 'no_tests_ran' =
      execResult.status === 'timed_out'
        ? 'timed_out'
        : !exitedZero
          ? 'failed'
          : outputShowsZeroTestsRan(execResult.stdout, execResult.stderr)
            ? 'no_tests_ran'
            : 'passed';

    if (status === 'passed') {
      passedCount += 1;
    } else if (status === 'no_tests_ran') {
      noTestsCount += 1;
    } else {
      hasFailure = true;
    }

    results.push({
      command,
      status,
      exitCode: execResult.exitCode,
      durationMs: execResult.durationMs,
      stdout: execResult.stdout,
      stderr: execResult.stderr,
      matchedWorkflowCommand: planned.matchedWorkflowCommand,
    });
  }

  let verdict: VerifyVerdict;
  let verdictMessage: VerifyVerdictMessage;

  if (hasFailure) {
    verdict = 'failed';
    verdictMessage = 'these checks failed';
  } else if (executedCount === 0) {
    verdict = 'no_checks_run';
    verdictMessage = 'no allowlisted checks were executed';
  } else if (passedCount === 0) {
    // Everything that ran exited 0 without running a single test.
    verdict = 'no_checks_run';
    verdictMessage = 'checks ran but no tests were executed';
  } else if (noTestsCount > 0) {
    // Some checks passed, but a test command ran zero tests: say so instead of a clean pass.
    verdict = 'passed';
    verdictMessage = 'these checks passed, but some ran zero tests';
  } else {
    verdict = 'passed';
    verdictMessage = 'these checks passed';
  }

  return {
    verdict,
    verdictMessage,
    results,
    refusedCommands,
    durationMs: Math.max(0, Math.round(performance.now() - verifyStart)),
  };
}
