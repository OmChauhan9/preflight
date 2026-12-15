export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 32_768;
/**
 * The most commands one verify run executes; later allowed commands are refused. `bench`
 * applies the same cap so it scores only what `check` would actually run.
 */
export const DEFAULT_MAX_COMMANDS = 8;

export function maxCommandsExceededReason(maxCommands: number): string {
  return `Exceeded maximum commands per verify run (${maxCommands})`;
}

export interface CheckAllowlistOptions {
  cwd?: string;
}

export interface VerifyWorkflowCommand {
  file: string;
  job: string;
  command: string;
  workingDirectory?: string;
}

export type TokenizeResult =
  | {
      ok: true;
      tokens: string[];
    }
  | {
      ok: false;
      reason: string;
    };

export type AllowlistDecision =
  | {
      allowed: true;
      binary: string;
      args: string[];
      matchedWorkflowCommand: string;
      workingDirectory?: string;
    }
  | {
      allowed: false;
      reason: string;
    };

/**
 * `no_tests_ran`: the command exited 0 but its output says it ran zero tests, so it is
 * not counted as a pass.
 */
export type CommandCheckStatus = 'passed' | 'failed' | 'timed_out' | 'refused' | 'no_tests_ran';

export interface CommandCheckResult {
  command: string;
  status: CommandCheckStatus;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  matchedWorkflowCommand?: string;
  refusalReason?: string;
}

export type VerifyVerdict = 'passed' | 'failed' | 'no_checks_run';

/**
 * `passed` carries "these checks passed, but some ran zero tests" when at least one check
 * passed and another exited 0 without running a test. `no_checks_run` carries "checks ran
 * but no tests were executed" when checks ran and every one of them ran zero tests.
 */
export type VerifyVerdictMessage =
  | 'these checks passed'
  | 'these checks passed, but some ran zero tests'
  | 'these checks failed'
  | 'no allowlisted checks were executed'
  | 'checks ran but no tests were executed';

export interface RefusedCommand {
  command: string;
  reason: string;
}

export interface VerifyResult {
  verdict: VerifyVerdict;
  verdictMessage: VerifyVerdictMessage;
  results: CommandCheckResult[];
  refusedCommands: RefusedCommand[];
  durationMs: number;
}

export interface ExecuteCommandOptions {
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
}

export interface ExecuteCommandResult {
  status: 'passed' | 'failed' | 'timed_out';
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
}

export type SpawnCommandFn = (
  binary: string,
  args: readonly string[],
  options: ExecuteCommandOptions,
) => Promise<ExecuteCommandResult>;

export interface VerifyOptions {
  cwd: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxCommands?: number;
  spawnCommand?: SpawnCommandFn;
}
