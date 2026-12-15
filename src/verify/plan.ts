import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, posix as posixPath, resolve } from 'node:path';
import { checkCommandAllowlist } from './allowlist.js';
import { hasPathTraversal, isPathInsideDir } from './paths.js';
import { maxCommandsExceededReason, type VerifyWorkflowCommand } from './types.js';

export interface PlannedExecution {
  kind: 'execute';
  command: string;
  binary: string;
  args: string[];
  /** Absolute directory to run in; null when planning without a repository on disk. */
  cwd: string | null;
  matchedWorkflowCommand: string;
}

export interface PlannedRefusal {
  kind: 'refused';
  command: string;
  reason: string;
  /** True when the allowlist allowed the command and only the command cap dropped it. */
  overCap: boolean;
}

export type PlannedCommand = PlannedExecution | PlannedRefusal;

export interface PlanCommandsOptions {
  /** The repository on disk. Omitted (bench), package scripts and paths cannot be read. */
  repoRoot?: string;
  maxCommands: number;
}

function resolveExecutionCwd(
  repoRoot: string,
  workingDirectory?: string,
): { ok: true; cwd: string } | { ok: false; reason: string } {
  if (workingDirectory === undefined || workingDirectory.trim().length === 0) {
    return { ok: true, cwd: repoRoot };
  }

  if (
    hasPathTraversal(workingDirectory) ||
    isAbsolute(workingDirectory) ||
    /^[A-Za-z]:/.test(workingDirectory) ||
    workingDirectory.startsWith('~') ||
    workingDirectory.startsWith('\\')
  ) {
    return {
      ok: false,
      reason: `Unsafe workflow workingDirectory "${workingDirectory}": must stay inside repository root`,
    };
  }

  const resolved = resolve(repoRoot, workingDirectory);
  if (!isPathInsideDir(repoRoot, resolved)) {
    return {
      ok: false,
      reason: `Unsafe workflow workingDirectory "${workingDirectory}": escapes repository root`,
    };
  }

  if (existsSync(repoRoot)) {
    let realRoot: string;
    let realTarget: string;
    try {
      realRoot = realpathSync(repoRoot);
      realTarget = realpathSync(resolved);
      if (!statSync(realTarget).isDirectory()) {
        return {
          ok: false,
          reason: `Unsafe workflow workingDirectory "${workingDirectory}": target is not a directory`,
        };
      }
    } catch {
      return {
        ok: false,
        reason: `Unsafe workflow workingDirectory "${workingDirectory}": directory does not exist inside repository`,
      };
    }

    if (!isPathInsideDir(realRoot, realTarget)) {
      return {
        ok: false,
        reason: `Unsafe workflow workingDirectory "${workingDirectory}": symlink resolves outside repository root`,
      };
    }
  }

  return { ok: true, cwd: resolved };
}

/**
 * Decides, in proposal order, which candidate commands a verify run executes: duplicates
 * (same text, or the same binary, arguments and directory) are skipped, allowlist and
 * working-directory refusals are refused, and allowed commands beyond `maxCommands` are
 * refused with the cap reason. `runVerify` executes exactly the `execute` entries; `bench`
 * scores them. Without `repoRoot` (bench has no checkout) the allowlist cannot read
 * package.json, so it guesses a package script's kind from its name, and paths are not
 * checked on disk.
 */
export function planCommands(
  candidates: readonly string[],
  workflowCommands: readonly VerifyWorkflowCommand[],
  options: PlanCommandsOptions,
): PlannedCommand[] {
  const repoRoot = options.repoRoot === undefined ? undefined : resolve(options.repoRoot);
  const planned: PlannedCommand[] = [];
  const seenCommands = new Set<string>();
  const seenExecutions = new Set<string>();
  let executions = 0;

  for (const command of candidates) {
    const normalizedCommand = command.trim();
    if (seenCommands.has(normalizedCommand)) {
      continue;
    }
    seenCommands.add(normalizedCommand);

    const decision = checkCommandAllowlist(
      command,
      workflowCommands,
      repoRoot === undefined ? {} : { cwd: repoRoot },
    );
    if (!decision.allowed) {
      planned.push({ kind: 'refused', command, reason: decision.reason, overCap: false });
      continue;
    }

    let cwd: string | null = null;
    let directoryKey: string;
    if (repoRoot !== undefined) {
      const cwdResolution = resolveExecutionCwd(repoRoot, decision.workingDirectory);
      if (!cwdResolution.ok) {
        planned.push({ kind: 'refused', command, reason: cwdResolution.reason, overCap: false });
        continue;
      }
      cwd = cwdResolution.cwd;
      directoryKey = cwd;
    } else {
      directoryKey = posixPath.normalize(decision.workingDirectory?.trim() || '.');
    }

    const executionKey = JSON.stringify([directoryKey, decision.binary, ...decision.args]);
    if (seenExecutions.has(executionKey)) {
      continue;
    }
    seenExecutions.add(executionKey);

    if (executions >= options.maxCommands) {
      planned.push({
        kind: 'refused',
        command,
        reason: maxCommandsExceededReason(options.maxCommands),
        overCap: true,
      });
      continue;
    }
    executions += 1;
    planned.push({
      kind: 'execute',
      command,
      binary: decision.binary,
      args: decision.args,
      cwd,
      matchedWorkflowCommand: decision.matchedWorkflowCommand,
    });
  }
  return planned;
}
