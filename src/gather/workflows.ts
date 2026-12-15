import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { workingDirectoryAfterCommand } from '../verify/working-directory.js';
import type { WorkflowCommand } from './types.js';

const POSIX_SHELL_NAMES = new Set(['sh', 'bash', 'dash', 'ash', 'ksh', 'zsh']);

function getShellExecutableName(token: string): string {
  const stripped = token.replace(/^['"]|['"]$/g, '');
  const parts = stripped.split(/[\\/]/);
  const last = parts[parts.length - 1] ?? '';
  return last.toLowerCase().replace(/\.exe$/, '');
}

function isPosixShell(shell: string | undefined): boolean {
  if (shell === undefined) {
    return true;
  }

  const trimmed = shell.trim();
  if (trimmed.length === 0) {
    return true;
  }

  const tokens = trimmed.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  let exe = getShellExecutableName(tokens[0] ?? '');
  if (exe === 'env') {
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i] ?? '';
      if (tok.startsWith('-') || tok.includes('=')) {
        continue;
      }
      exe = getShellExecutableName(tok);
      break;
    }
  }

  return POSIX_SHELL_NAMES.has(exe);
}

function hasTrailingBackslashContinuation(trimmedLine: string): boolean {
  let count = 0;
  for (let i = trimmedLine.length - 1; i >= 0; i -= 1) {
    if (trimmedLine[i] === '\\') {
      count += 1;
    } else {
      break;
    }
  }
  return count % 2 === 1;
}

interface HeredocSpec {
  word: string;
  stripTabs: boolean;
}

/**
 * Reads one shell word (the heredoc delimiter) starting at `start`, applying quote
 * removal. Returns null when the word is empty or has an unterminated quote.
 */
function readHeredocWord(
  text: string,
  start: number,
): { word: string; end: number } | null {
  let i = start;
  let word = '';
  let sawAny = false;

  while (i < text.length) {
    const ch = text[i];
    if (ch === undefined || ch === ' ' || ch === '\t' || ';|&<>()'.includes(ch)) {
      break;
    }
    sawAny = true;

    if (ch === "'") {
      const close = text.indexOf("'", i + 1);
      if (close === -1) {
        return null;
      }
      word += text.slice(i + 1, close);
      i = close + 1;
      continue;
    }

    if (ch === '"') {
      let j = i + 1;
      let closed = false;
      while (j < text.length) {
        const inner = text[j];
        if (inner === '\\' && j + 1 < text.length) {
          const escaped = text[j + 1] ?? '';
          if (escaped === '"' || escaped === '\\' || escaped === '$' || escaped === '`') {
            word += escaped;
          } else {
            word += `\\${escaped}`;
          }
          j += 2;
          continue;
        }
        if (inner === '"') {
          closed = true;
          break;
        }
        word += inner ?? '';
        j += 1;
      }
      if (!closed) {
        return null;
      }
      i = j + 1;
      continue;
    }

    if (ch === '\\') {
      if (i + 1 >= text.length) {
        return null;
      }
      word += text[i + 1] ?? '';
      i += 2;
      continue;
    }

    word += ch;
    i += 1;
  }

  return sawAny && word.length > 0 ? { word, end: i } : null;
}

/**
 * Finds the heredoc operators (`<<WORD`, `<<-WORD`) of one logical command line, in order.
 * Returns null when an operator is present but its delimiter cannot be determined, or when
 * the line ends inside an open single or double quote or an unclosed `((`: that text
 * continues on the following lines, which are therefore not commands of their own.
 * Here-strings (`<<<`), quoted text, arithmetic (`$((1 << 4))`), and trailing comments are
 * not heredocs.
 */
function parseHeredocSpecs(command: string): HeredocSpec[] | null {
  const specs: HeredocSpec[] = [];
  let quote: "'" | '"' | null = null;
  let i = 0;

  while (i < command.length) {
    const ch = command[i];
    if (ch === undefined) {
      break;
    }

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      }
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '#' && (i === 0 || command[i - 1] === ' ' || command[i - 1] === '\t')) {
      break;
    }

    // Arithmetic (`$(( ))` or `(( ))`): `<<` there is a shift, not a heredoc. Skip to the
    // matching `))`, counting nested parentheses. Anything else is not understood and
    // drops the rest of the block: a line that ends still inside `((`, or a `((` whose
    // inner `(` closes on its own (`$((cd /tmp); cat <<EOF` is a subshell inside a command
    // substitution, and skipping it as arithmetic would hide that heredoc).
    if (ch === '(' && command[i + 1] === '(') {
      let depth = 2;
      i += 2;
      while (i < command.length && depth > 0) {
        if (command[i] === '(') {
          depth += 1;
        } else if (command[i] === ')') {
          depth -= 1;
          if (depth === 1 && command[i + 1] !== ')') {
            return null;
          }
        }
        i += 1;
      }
      if (depth > 0) {
        return null;
      }
      continue;
    }

    if (ch === '<' && command[i + 1] === '<') {
      if (command[i + 2] === '<') {
        i += 3;
        continue;
      }
      let j = i + 2;
      let stripTabs = false;
      if (command[j] === '-') {
        stripTabs = true;
        j += 1;
      }
      while (command[j] === ' ' || command[j] === '\t') {
        j += 1;
      }
      const parsed = readHeredocWord(command, j);
      if (parsed === null) {
        return null;
      }
      specs.push({ word: parsed.word, stripTabs });
      i = parsed.end;
      continue;
    }

    i += 1;
  }

  if (quote !== null) {
    return null;
  }

  return specs;
}

export function splitShellCommands(rawScript: string): string[] {
  const lines = rawScript.replace(/\r\n?/g, '\n').split('\n');
  const commands: string[] = [];
  let buffer = '';
  let pendingHeredocs: HeredocSpec[] = [];
  let dropRemainder = false;

  // A heredoc body is data, not commands. Its terminator must match exactly (a real
  // shell would otherwise keep reading the body), so any doubt drops the rest of the block.
  // The same holds for a quote left open at the end of a line: a multi-line string is data
  // too, and splitting it per line would turn its text into commands.
  const emit = (command: string): void => {
    const specs = parseHeredocSpecs(command);
    if (specs === null) {
      dropRemainder = true;
      return;
    }
    commands.push(command);
    pendingHeredocs = specs;
  };

  for (const line of lines) {
    if (dropRemainder) {
      break;
    }

    const heredoc = pendingHeredocs[0];
    if (heredoc !== undefined) {
      const comparable = heredoc.stripTabs ? line.replace(/^\t+/, '') : line;
      if (comparable === heredoc.word) {
        pendingHeredocs.shift();
      }
      continue;
    }

    const trimmed = line.trim();

    if (trimmed.length === 0) {
      if (buffer.length > 0) {
        emit(buffer);
        buffer = '';
      }
      continue;
    }

    if (buffer.length === 0 && trimmed.startsWith('#')) {
      continue;
    }

    const hasContinuation = hasTrailingBackslashContinuation(trimmed);
    const piece = hasContinuation ? trimmed.slice(0, -1).trimEnd() : trimmed;

    if (buffer.length === 0) {
      buffer = piece;
    } else if (piece.length > 0) {
      buffer = `${buffer} ${piece}`;
    }

    if (!hasContinuation && buffer.length > 0) {
      emit(buffer);
      buffer = '';
    }
  }

  if (buffer.length > 0) {
    emit(buffer);
  }

  return commands;
}

type YamlMap = Record<string, unknown>;

/**
 * Marks a value of the wrong type for its field. Whatever contains it (a step, a job, or the
 * whole workflow, depending on the field) yields no commands: preflight cannot tell which
 * shell or directory the commands would have run in, so it refuses to guess.
 */
const INVALID: unique symbol = Symbol('invalid workflow value');
type Invalid = typeof INVALID;

interface RunDefaults {
  shell: string | undefined;
  workingDirectory: string | undefined;
}

interface StepScope extends RunDefaults {
  file: string;
  job: string;
}

function isYamlMap(value: unknown): value is YamlMap {
  return Object.prototype.toString.call(value) === '[object Object]';
}

/** `map[key]` when the key is the map's own property (never an inherited one). */
function getOwn(map: YamlMap, key: string): unknown {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/** Absent, null (`key:` with no value), and `''` all mean "not set". */
function optionalString(value: unknown): string | undefined | Invalid {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  return typeof value === 'string' ? value : INVALID;
}

/** Step names are display-only, so plain numbers and booleans are accepted as text. */
function optionalName(value: unknown): string | undefined | Invalid {
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return optionalString(value);
}

/** Reads `defaults.run.shell` and `defaults.run.working-directory` from a `defaults` value. */
function readRunDefaults(defaults: unknown): RunDefaults | Invalid {
  const none: RunDefaults = { shell: undefined, workingDirectory: undefined };
  if (defaults === undefined || defaults === null) {
    return none;
  }
  if (!isYamlMap(defaults)) {
    return INVALID;
  }

  const run = getOwn(defaults, 'run');
  if (run === undefined || run === null) {
    return none;
  }
  if (!isYamlMap(run)) {
    return INVALID;
  }

  const shell = optionalString(getOwn(run, 'shell'));
  const workingDirectory = optionalString(getOwn(run, 'working-directory'));
  if (shell === INVALID || workingDirectory === INVALID) {
    return INVALID;
  }
  return { shell, workingDirectory };
}

function commandsForStep(step: unknown, scope: StepScope): WorkflowCommand[] {
  if (!isYamlMap(step)) {
    return [];
  }

  // A step without `run:` (for example `uses:`) has nothing to extract, and a `run:` that is
  // not a string is not something we can split, so both yield no commands.
  const run = getOwn(step, 'run');
  if (typeof run !== 'string') {
    return [];
  }

  const stepName = optionalName(getOwn(step, 'name'));
  const stepShell = optionalString(getOwn(step, 'shell'));
  const stepWorkingDirectory = optionalString(getOwn(step, 'working-directory'));
  if (stepName === INVALID || stepShell === INVALID || stepWorkingDirectory === INVALID) {
    return [];
  }

  if (!isPosixShell(stepShell ?? scope.shell)) {
    return [];
  }

  // A run block is one shell: a `cd` on one line applies to the lines after it.
  let workingDirectory = stepWorkingDirectory ?? scope.workingDirectory;
  const commands: WorkflowCommand[] = [];

  for (const command of splitShellCommands(run)) {
    const entry: WorkflowCommand = { file: scope.file, job: scope.job, command };
    if (stepName !== undefined) {
      entry.stepName = stepName;
    }
    if (workingDirectory !== undefined) {
      entry.workingDirectory = workingDirectory;
    }
    commands.push(entry);

    const after = workingDirectoryAfterCommand(command, workingDirectory);
    if (!after.ok) {
      // Unsafe or unknown directory change: later lines would run somewhere we
      // cannot model, so none of them may become allowlisted commands.
      break;
    }
    workingDirectory = after.workingDirectory;
  }

  return commands;
}

function commandsForJob(
  file: string,
  jobId: string,
  job: unknown,
  workflowDefaults: RunDefaults,
): WorkflowCommand[] {
  if (!isYamlMap(job)) {
    return [];
  }

  const steps = getOwn(job, 'steps');
  if (!Array.isArray(steps)) {
    return [];
  }

  const defaults = readRunDefaults(getOwn(job, 'defaults'));
  // `working-directory` directly on a job is not a GitHub Actions key, but it has always been
  // honoured here; `defaults.run.working-directory` wins when both are present.
  const jobWorkingDirectory = optionalString(getOwn(job, 'working-directory'));
  if (defaults === INVALID || jobWorkingDirectory === INVALID) {
    return [];
  }

  const scope: StepScope = {
    file,
    job: jobId,
    shell: defaults.shell ?? workflowDefaults.shell,
    workingDirectory:
      defaults.workingDirectory ?? jobWorkingDirectory ?? workflowDefaults.workingDirectory,
  };
  return steps.flatMap((step: unknown) => commandsForStep(step, scope));
}

/**
 * Extracts the POSIX-shell `run:` commands of one workflow file. The YAML is parsed with
 * js-yaml's default (safe) schema, so no custom types or code can come from the document.
 * Fails closed: a file that does not parse, is not a single mapping, or has a value of the
 * wrong type where preflight needs to know the shell or directory yields no commands for
 * that step, job, or (when it affects every job) the whole workflow.
 */
export function parseWorkflowYaml(file: string, content: string): WorkflowCommand[] {
  let document: unknown;
  try {
    document = loadYaml(content);
  } catch {
    return [];
  }

  if (!isYamlMap(document)) {
    return [];
  }

  const workflowDefaults = readRunDefaults(getOwn(document, 'defaults'));
  const jobs = getOwn(document, 'jobs');
  if (workflowDefaults === INVALID || !isYamlMap(jobs)) {
    return [];
  }

  return Object.entries(jobs).flatMap(([jobId, job]) =>
    commandsForJob(file, jobId, job, workflowDefaults),
  );
}

export function loadWorkflowCommands(cwd: string): WorkflowCommand[] {
  const workflowsDir = join(cwd, '.github', 'workflows');
  let entries: Array<{ name: string; isFile: () => boolean }>;
  try {
    entries = readdirSync(workflowsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const workflowFiles = entries
    .filter((entry) => {
      if (!entry.isFile()) {
        return false;
      }
      const lower = entry.name.toLowerCase();
      return lower.endsWith('.yml') || lower.endsWith('.yaml');
    })
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const commands: WorkflowCommand[] = [];
  for (const fileName of workflowFiles) {
    const fullPath = join(workflowsDir, fileName);
    let content: string;
    try {
      content = readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }
    const repoRelPath = `.github/workflows/${fileName}`;
    commands.push(...parseWorkflowYaml(repoRelPath, content));
  }

  return commands;
}
