import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { workingDirectoryAfterCommand } from '../verify/allowlist.js';
import type { WorkflowCommand } from './types.js';

interface ParsedKeyValue {
  key: string;
  value: string;
}

interface ParsedBlockScalarHeader {
  style: '|' | '>';
  explicitIndent: number | null;
}

interface PendingStep {
  stepName?: string;
  workingDirectory?: string;
  shell?: string;
  runBlocks: string[];
}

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

function countLeadingSpaces(line: string): number {
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === ' ') {
      count += 1;
    } else if (ch === '\t') {
      count += 2;
    } else {
      break;
    }
  }
  return count;
}

function stripUnquotedComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inSingle) {
      if (ch === "'") {
        if (raw[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }

    if (inDouble) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '#') {
      const prev = i > 0 ? raw[i - 1] : undefined;
      if (i === 0 || prev === ' ' || prev === '\t') {
        return raw.slice(0, i).trimEnd();
      }
    }
  }

  return raw.trimEnd();
}

function unquoteYamlScalar(raw: string): string {
  const cleaned = stripUnquotedComment(raw).trim();
  if (cleaned.length === 0) {
    return '';
  }

  if (cleaned.length >= 2 && cleaned.startsWith("'") && cleaned.endsWith("'")) {
    return cleaned.slice(1, -1).replace(/''/g, "'");
  }

  if (cleaned.length >= 2 && cleaned.startsWith('"') && cleaned.endsWith('"')) {
    const inner = cleaned.slice(1, -1);
    let out = '';
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (ch !== '\\') {
        out += ch ?? '';
        continue;
      }
      const next = inner[i + 1];
      if (next === undefined) {
        out += '\\';
        break;
      }
      i += 1;
      switch (next) {
        case 'n':
          out += '\n';
          break;
        case 'r':
          out += '\r';
          break;
        case 't':
          out += '\t';
          break;
        case '"':
          out += '"';
          break;
        case '\\':
          out += '\\';
          break;
        default:
          out += next;
          break;
      }
    }
    return out;
  }

  return cleaned;
}

function parseYamlKeyValue(trimmed: string): ParsedKeyValue | null {
  let key: string;
  let afterColonIdx: number;

  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0];
    let endQuote = -1;
    for (let i = 1; i < trimmed.length; i += 1) {
      if (quote === '"' && trimmed[i] === '\\') {
        i += 1;
        continue;
      }
      if (trimmed[i] === quote) {
        if (quote === "'" && trimmed[i + 1] === "'") {
          i += 1;
          continue;
        }
        endQuote = i;
        break;
      }
    }
    if (endQuote === -1) {
      return null;
    }
    const rest = trimmed.slice(endQuote + 1).trimStart();
    if (!rest.startsWith(':')) {
      return null;
    }
    const afterColonChar = rest[1];
    if (afterColonChar !== undefined && afterColonChar !== ' ' && afterColonChar !== '\t') {
      return null;
    }
    key = unquoteYamlScalar(trimmed.slice(0, endQuote + 1));
    afterColonIdx = trimmed.indexOf(':', endQuote + 1) + 1;
  } else {
    const match = /^([A-Za-z0-9_.-]+)\s*:(?:[ \t]+(.*)|[ \t]*)$/.exec(trimmed);
    if (!match?.[1]) {
      return null;
    }
    return {
      key: match[1],
      value: (match[2] ?? '').trim(),
    };
  }

  return {
    key,
    value: trimmed.slice(afterColonIdx).trim(),
  };
}

function parseBlockScalarHeader(rawValue: string): ParsedBlockScalarHeader | null {
  const cleaned = stripUnquotedComment(rawValue).trim();
  const match = /^([|>])(?:([+-])?([1-9])?|([1-9])?([+-])?)$/.exec(cleaned);
  if (!match) {
    return null;
  }
  const style = match[1];
  if (style !== '|' && style !== '>') {
    return null;
  }
  const digitStr = match[3] ?? match[4];
  const explicitIndent = digitStr !== undefined ? Number.parseInt(digitStr, 10) : null;
  return { style, explicitIndent };
}

function foldBlockLines(lines: readonly string[]): string {
  const outputLines: string[] = [];
  let paragraph = '';

  const flushParagraph = (): void => {
    if (paragraph.length > 0) {
      outputLines.push(paragraph);
      paragraph = '';
    }
  };

  for (const line of lines) {
    if (line.trim().length === 0) {
      flushParagraph();
      continue;
    }

    if (/^\s+/.test(line)) {
      flushParagraph();
      outputLines.push(line);
      continue;
    }

    paragraph = paragraph.length === 0 ? line : `${paragraph} ${line}`;
  }

  flushParagraph();
  return outputLines.join('\n');
}

function readBlockScalar(
  lines: readonly string[],
  startIndex: number,
  parentIndent: number,
  header: ParsedBlockScalarHeader,
): { text: string; nextIndex: number } {
  const collected: Array<{ indent: number; raw: string; blank: boolean }> = [];
  let contentIndent: number | null =
    header.explicitIndent !== null ? parentIndent + header.explicitIndent : null;

  let i = startIndex;
  while (i < lines.length) {
    const rawLine = lines[i];
    if (rawLine === undefined) {
      break;
    }

    if (rawLine.trim().length === 0) {
      collected.push({ indent: 0, raw: '', blank: true });
      i += 1;
      continue;
    }

    const indent = countLeadingSpaces(rawLine);
    if (indent <= parentIndent) {
      break;
    }

    if (contentIndent === null) {
      contentIndent = indent;
    } else if (indent < contentIndent) {
      break;
    }

    collected.push({ indent, raw: rawLine, blank: false });
    i += 1;
  }

  while (collected.length > 0 && collected[collected.length - 1]?.blank) {
    collected.pop();
  }

  const effectiveIndent = contentIndent ?? parentIndent + 2;
  const dedented = collected.map((entry) => {
    if (entry.blank) {
      return '';
    }
    return entry.raw.slice(Math.min(effectiveIndent, entry.raw.length));
  });

  const text = header.style === '>' ? foldBlockLines(dedented) : dedented.join('\n');
  return { text, nextIndex: i };
}

/**
 * Reads a YAML plain (unquoted, non-block) scalar that may continue over more-indented
 * lines, folding like YAML: continuation lines are joined with a single space and each
 * blank line between them becomes a newline. `text` is null when the YAML would be
 * invalid (for example a comment followed by more scalar text, or `key: value` inside the
 * scalar), in which case the caller must not guess at a command.
 */
function readPlainScalar(
  lines: readonly string[],
  startIndex: number,
  parentIndent: number,
  rawFirstValue: string,
): { text: string | null; nextIndex: number } {
  const firstTrimmed = rawFirstValue.trim();
  const firstClean = stripUnquotedComment(rawFirstValue).trim();
  let text = firstClean;
  let ended = firstClean !== firstTrimmed;
  let invalid = false;
  let blankLines = 0;

  let i = startIndex;
  while (i < lines.length) {
    const rawLine = lines[i];
    if (rawLine === undefined) {
      break;
    }

    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      if (!ended) {
        blankLines += 1;
      }
      i += 1;
      continue;
    }

    if (countLeadingSpaces(rawLine) <= parentIndent) {
      break;
    }

    if (trimmed.startsWith('#')) {
      if (text.length > 0) {
        ended = true;
      }
      i += 1;
      continue;
    }

    if (ended) {
      invalid = true;
      i += 1;
      continue;
    }

    const clean = stripUnquotedComment(trimmed).trim();
    if (/:(?:[ \t]|$)/.test(clean)) {
      invalid = true;
    }
    if (clean !== trimmed) {
      ended = true;
    }

    if (text.length === 0) {
      text = clean;
    } else if (blankLines > 0) {
      text = `${text}${'\n'.repeat(blankLines)}${clean}`;
    } else {
      text = `${text} ${clean}`;
    }
    blankLines = 0;
    i += 1;
  }

  return { text: invalid ? null : text, nextIndex: i };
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
 * the line ends inside an open single or double quote: the quoted text continues on the
 * following lines, which are therefore not commands of their own.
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
    // matching `))`, counting nested parentheses.
    if (ch === '(' && command[i + 1] === '(') {
      let depth = 2;
      i += 2;
      while (i < command.length && depth > 0) {
        if (command[i] === '(') {
          depth += 1;
        } else if (command[i] === ')') {
          depth -= 1;
        }
        i += 1;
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

export function parseWorkflowYaml(file: string, content: string): WorkflowCommand[] {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const results: WorkflowCommand[] = [];

  let workflowDefaultWorkingDir: string | undefined;
  let workflowDefaultShell: string | undefined;
  let inTopDefaults = false;
  let topDefaultsIndent = -1;
  let inTopDefaultsRun = false;
  let topDefaultsRunIndent = -1;

  let inJobs = false;
  let jobsIndent = -1;

  let currentJob: string | null = null;
  let jobIdIndent = -1;
  let jobPropIndent = -1;
  let jobWorkingDir: string | undefined;
  let jobShell: string | undefined;
  let inJobDefaults = false;
  let jobDefaultsIndent = -1;
  let inJobDefaultsRun = false;
  let jobDefaultsRunIndent = -1;

  let inSteps = false;
  let stepsKeyIndent = -1;
  let stepDashIndent = -1;
  let stepKeyIndent = -1;
  let currentStep: PendingStep | null = null;

  const flushStep = (): void => {
    if (!currentStep || currentJob === null) {
      currentStep = null;
      return;
    }

    const effectiveShell = currentStep.shell ?? jobShell ?? workflowDefaultShell;
    if (!isPosixShell(effectiveShell)) {
      currentStep = null;
      return;
    }

    const effectiveWorkingDir =
      currentStep.workingDirectory ?? jobWorkingDir ?? workflowDefaultWorkingDir;

    for (const block of currentStep.runBlocks) {
      // A run block is one shell: a `cd` on one line applies to the lines after it.
      let blockWorkingDir =
        effectiveWorkingDir !== undefined && effectiveWorkingDir.length > 0
          ? effectiveWorkingDir
          : undefined;

      for (const command of splitShellCommands(block)) {
        const entry: WorkflowCommand = {
          file,
          job: currentJob,
          command,
        };
        if (currentStep.stepName !== undefined && currentStep.stepName.length > 0) {
          entry.stepName = currentStep.stepName;
        }
        if (blockWorkingDir !== undefined) {
          entry.workingDirectory = blockWorkingDir;
        }
        results.push(entry);

        const after = workingDirectoryAfterCommand(command, blockWorkingDir);
        if (!after.ok) {
          // Unsafe or unknown directory change: later lines would run somewhere we
          // cannot model, so none of them may become allowlisted commands.
          break;
        }
        blockWorkingDir = after.workingDirectory;
      }
    }

    currentStep = null;
  };

  const resetJobState = (): void => {
    flushStep();
    currentJob = null;
    jobPropIndent = -1;
    jobWorkingDir = undefined;
    jobShell = undefined;
    inJobDefaults = false;
    jobDefaultsIndent = -1;
    inJobDefaultsRun = false;
    jobDefaultsRunIndent = -1;
    inSteps = false;
    stepsKeyIndent = -1;
    stepDashIndent = -1;
    stepKeyIndent = -1;
  };

  const applyStepKeyValue = (
    kv: ParsedKeyValue,
    blockParentIndent: number,
    lineIndex: number,
  ): number => {
    if (!currentStep) {
      return lineIndex + 1;
    }

    if (kv.key === 'name') {
      const value = unquoteYamlScalar(kv.value);
      if (value.length > 0) {
        currentStep.stepName = value;
      }
      return lineIndex + 1;
    }

    if (kv.key === 'working-directory') {
      const value = unquoteYamlScalar(kv.value);
      if (value.length > 0) {
        currentStep.workingDirectory = value;
      }
      return lineIndex + 1;
    }

    if (kv.key === 'shell') {
      const value = unquoteYamlScalar(kv.value);
      if (value.length > 0) {
        currentStep.shell = value;
      }
      return lineIndex + 1;
    }

    if (kv.key === 'run') {
      const blockHeader = parseBlockScalarHeader(kv.value);
      if (blockHeader !== null) {
        const { text, nextIndex } = readBlockScalar(
          lines,
          lineIndex + 1,
          blockParentIndent,
          blockHeader,
        );
        currentStep.runBlocks.push(text);
        return nextIndex;
      }
      const startsQuoted = kv.value.startsWith('"') || kv.value.startsWith("'");
      if (startsQuoted) {
        const scalar = unquoteYamlScalar(kv.value);
        if (scalar.length > 0) {
          currentStep.runBlocks.push(scalar);
        }
        return lineIndex + 1;
      }
      // A plain scalar continues only on lines indented past the `run` key itself. The
      // dash column (what block scalars use) would swallow sibling keys such as
      // `working-directory:` that sit at the key column of a `- run:` step.
      const plain = readPlainScalar(lines, lineIndex + 1, stepKeyIndent, kv.value);
      if (plain.text !== null && plain.text.length > 0) {
        currentStep.runBlocks.push(plain.text);
      }
      return plain.nextIndex;
    }

    return lineIndex + 1;
  };

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i];
    if (rawLine === undefined) {
      break;
    }

    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') {
      i += 1;
      continue;
    }

    const indent = countLeadingSpaces(rawLine);

    if (inTopDefaults && indent <= topDefaultsIndent) {
      inTopDefaults = false;
      inTopDefaultsRun = false;
      topDefaultsIndent = -1;
      topDefaultsRunIndent = -1;
    } else if (inTopDefaultsRun && indent <= topDefaultsRunIndent) {
      inTopDefaultsRun = false;
      topDefaultsRunIndent = -1;
    }

    if (inJobs && indent <= jobsIndent) {
      resetJobState();
      inJobs = false;
      jobsIndent = -1;
      jobIdIndent = -1;
    }

    if (!inJobs) {
      const kv = parseYamlKeyValue(trimmed);
      if (kv !== null) {
        if (indent === 0 && kv.key === 'jobs') {
          inJobs = true;
          jobsIndent = indent;
          jobIdIndent = -1;
          i += 1;
          continue;
        }
        if (indent === 0 && kv.key === 'defaults') {
          inTopDefaults = true;
          topDefaultsIndent = indent;
          i += 1;
          continue;
        }
        if (inTopDefaults && !inTopDefaultsRun && indent > topDefaultsIndent && kv.key === 'run') {
          inTopDefaultsRun = true;
          topDefaultsRunIndent = indent;
          i += 1;
          continue;
        }
        if (inTopDefaultsRun && indent > topDefaultsRunIndent) {
          if (kv.key === 'working-directory') {
            const val = unquoteYamlScalar(kv.value);
            if (val.length > 0) {
              workflowDefaultWorkingDir = val;
            }
          } else if (kv.key === 'shell') {
            const val = unquoteYamlScalar(kv.value);
            if (val.length > 0) {
              workflowDefaultShell = val;
            }
          }
        }
      }
      i += 1;
      continue;
    }

    if (jobIdIndent === -1) {
      jobIdIndent = indent;
    }

    if (indent === jobIdIndent) {
      resetJobState();
      const kv = parseYamlKeyValue(trimmed);
      if (kv !== null) {
        currentJob = kv.key;
      }
      i += 1;
      continue;
    }

    if (currentJob === null) {
      i += 1;
      continue;
    }

    if (jobPropIndent === -1 && indent > jobIdIndent) {
      jobPropIndent = indent;
    }

    if (inJobDefaults && indent <= jobDefaultsIndent) {
      inJobDefaults = false;
      inJobDefaultsRun = false;
      jobDefaultsIndent = -1;
      jobDefaultsRunIndent = -1;
    } else if (inJobDefaultsRun && indent <= jobDefaultsRunIndent) {
      inJobDefaultsRun = false;
      jobDefaultsRunIndent = -1;
    }

    if (inSteps) {
      const isSequenceDash = trimmed === '-' || /^-[ \t]/.test(trimmed);
      const leavesSteps =
        indent < stepsKeyIndent ||
        (indent === stepsKeyIndent && !isSequenceDash) ||
        (stepDashIndent !== -1 && indent < stepDashIndent);

      if (leavesSteps) {
        flushStep();
        inSteps = false;
        stepsKeyIndent = -1;
        stepDashIndent = -1;
        stepKeyIndent = -1;
      }
    }

    if (inSteps) {
      const isSequenceDash = trimmed === '-' || /^-[ \t]/.test(trimmed);
      if (isSequenceDash && (stepDashIndent === -1 || indent === stepDashIndent)) {
        flushStep();
        stepDashIndent = indent;
        currentStep = { runBlocks: [] };

        if (trimmed === '-') {
          stepKeyIndent = -1;
          i += 1;
          continue;
        }

        const afterDash = trimmed.slice(1);
        const spacesAfterDash = countLeadingSpaces(afterDash);
        stepKeyIndent = indent + 1 + spacesAfterDash;
        const remainder = afterDash.trim();
        const kv = parseYamlKeyValue(remainder);
        if (kv !== null) {
          i = applyStepKeyValue(kv, stepDashIndent, i);
          continue;
        }

        i += 1;
        continue;
      }

      if (currentStep !== null) {
        if (stepKeyIndent === -1 && indent > stepDashIndent) {
          stepKeyIndent = indent;
        }
        if (indent === stepKeyIndent) {
          const kv = parseYamlKeyValue(trimmed);
          if (kv !== null) {
            i = applyStepKeyValue(kv, stepKeyIndent, i);
            continue;
          }
        }
      }

      i += 1;
      continue;
    }

    const kv = parseYamlKeyValue(trimmed);
    if (kv !== null) {
      if (inJobDefaultsRun && indent > jobDefaultsRunIndent) {
        if (kv.key === 'working-directory') {
          const val = unquoteYamlScalar(kv.value);
          if (val.length > 0) {
            jobWorkingDir = val;
          }
          i += 1;
          continue;
        }
        if (kv.key === 'shell') {
          const val = unquoteYamlScalar(kv.value);
          if (val.length > 0) {
            jobShell = val;
          }
          i += 1;
          continue;
        }
      }

      if (inJobDefaults && !inJobDefaultsRun && indent > jobDefaultsIndent && kv.key === 'run') {
        inJobDefaultsRun = true;
        jobDefaultsRunIndent = indent;
        i += 1;
        continue;
      }

      if (indent === jobPropIndent && !inJobDefaults) {
        if (kv.key === 'steps') {
          inSteps = true;
          stepsKeyIndent = indent;
          stepDashIndent = -1;
          stepKeyIndent = -1;
          i += 1;
          continue;
        }

        if (kv.key === 'defaults') {
          inJobDefaults = true;
          jobDefaultsIndent = indent;
          i += 1;
          continue;
        }

        if (kv.key === 'working-directory') {
          const val = unquoteYamlScalar(kv.value);
          if (val.length > 0) {
            jobWorkingDir = val;
          }
          i += 1;
          continue;
        }
      }
    }

    i += 1;
  }

  flushStep();
  return results;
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
