import { DEFAULT_MAX_INPUT_TOKENS, formatCiCommandsSection } from '../gather/budget.js';
import type { WorkflowCommand } from '../gather/types.js';
import { parseWorkflowYaml } from '../gather/workflows.js';
import type { BenchCase, BenchCaseContext } from './types.js';
import type { WorkflowFile } from './workflows-fetch.js';

const TRUNCATION_SUFFIX = '\n...[truncated]';
const WORKFLOW_FILE_RE = /\.ya?ml$/i;

type WorkflowParser = (file: string, content: string) => WorkflowCommand[];

/**
 * Parses fetched workflow files with the project's own workflow parser, the same way
 * `loadWorkflowCommands` does for a checked-out repo: top-level `.yml`/`.yaml` files in file-name
 * order, each file's commands in document order.
 */
export function parseWorkflowFiles(
  files: readonly WorkflowFile[],
  label: string,
  parse: WorkflowParser = parseWorkflowYaml,
): WorkflowCommand[] {
  const sorted = files
    .filter((file) => WORKFLOW_FILE_RE.test(file.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const commands: WorkflowCommand[] = [];
  for (const file of sorted) {
    try {
      commands.push(...parse(file.path, file.content));
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to parse workflow ${file.path} for ${label}: ${reason}`);
    }
  }
  return commands;
}

/**
 * Builds leak-free static triage context for real-workflow mode. The CI-commands section is
 * rendered by the same function a real `preflight check` uses, from the repo's real workflow
 * commands at `head_sha`. It never embeds ground truth (`status`, `id`, `root_cause_label`,
 * `log_excerpt`, `failing_job`) and, unlike the legacy table context, does not name the case's
 * `workflow_file`, which would reveal which workflow failed.
 */
export function buildWorkflowCaseContext(
  benchCase: BenchCase,
  workflowCommands: readonly WorkflowCommand[],
  workflowFiles: readonly string[],
  maxInputTokens: number = DEFAULT_MAX_INPUT_TOKENS,
): BenchCaseContext {
  const safeMaxTokens = Number.isFinite(maxInputTokens)
    ? Math.max(0, Math.floor(maxInputTokens))
    : DEFAULT_MAX_INPUT_TOKENS;
  const maxChars = safeMaxTokens * 4;
  const commands = workflowCommands.map((entry) => ({ ...entry }));
  const files = [...workflowFiles];

  if (maxChars === 0) {
    return { budgetedContext: '', workflowCommands: commands, workflowFiles: files };
  }

  const changedFileLines =
    benchCase.changed_files.length > 0
      ? benchCase.changed_files.map((file) => `- ${file}`)
      : ['- (none)'];

  const fullContext = [
    '## Pull Request Triage Context',
    `- Repository: ${benchCase.repo}`,
    `- Pull Request: #${benchCase.pr}`,
    `- Language: ${benchCase.language}`,
    `- Base SHA: ${benchCase.base_sha}`,
    `- Head SHA: ${benchCase.head_sha}`,
    '',
    `## Changed Files (${benchCase.changed_files.length})`,
    ...changedFileLines,
    '',
    formatCiCommandsSection(commands),
  ].join('\n');

  let budgetedContext = fullContext;
  if (budgetedContext.length > maxChars) {
    budgetedContext =
      maxChars <= TRUNCATION_SUFFIX.length
        ? budgetedContext.slice(0, maxChars)
        : `${budgetedContext.slice(0, maxChars - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
  }

  return { budgetedContext, workflowCommands: commands, workflowFiles: files };
}
