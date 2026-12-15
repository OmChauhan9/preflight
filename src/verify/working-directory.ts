import { posix as posixPath } from 'node:path';
import { hasPathTraversal, isAbsoluteOrHomePath, URL_SCHEME_RE } from './paths.js';
import {
  ENV_ASSIGNMENT_RE,
  SHELL_BUILTINS,
  splitBaselineSegments,
  tokenizeCommand,
} from './shell-text.js';

// Following `cd` through workflow shell text, so a command runs in the directory CI ran it in.

function stripLeadingEnvTokens(tokens: readonly string[]): string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === undefined || !ENV_ASSIGNMENT_RE.test(tok)) {
      break;
    }
    idx += 1;
  }
  return tokens.slice(idx);
}

function parseCdTarget(
  tokens: readonly string[],
): { ok: true; dir: string } | { ok: false } {
  if (tokens[0] !== 'cd') {
    return { ok: false };
  }
  let target: string | undefined;
  if (tokens.length === 2) {
    target = tokens[1];
  } else if (tokens.length === 3 && tokens[1] === '--') {
    target = tokens[2];
  } else {
    return { ok: false };
  }

  if (
    target === undefined ||
    target.length === 0 ||
    target === '-' ||
    target.startsWith('-') ||
    isAbsoluteOrHomePath(target) ||
    URL_SCHEME_RE.test(target) ||
    target.includes('\\')
  ) {
    return { ok: false };
  }

  // `..` segments are allowed here: combineRelativeWorkingDirectory normalises the result
  // and refuses it when it would leave the repository.
  return { ok: true, dir: target };
}

function combineRelativeWorkingDirectory(
  currentDir: string | undefined,
  nextDir: string,
): string | null {
  if (
    isAbsoluteOrHomePath(nextDir) ||
    URL_SCHEME_RE.test(nextDir) ||
    nextDir.includes('\\')
  ) {
    return null;
  }

  if (currentDir !== undefined && currentDir.trim().length > 0) {
    if (
      hasPathTraversal(currentDir) ||
      isAbsoluteOrHomePath(currentDir) ||
      URL_SCHEME_RE.test(currentDir) ||
      currentDir.includes('\\')
    ) {
      return null;
    }
    const joined = posixPath.normalize(posixPath.join(currentDir, nextDir));
    if (
      joined === '..' ||
      joined.startsWith('../') ||
      isAbsoluteOrHomePath(joined)
    ) {
      return null;
    }
    return joined;
  }

  const normalized = posixPath.normalize(nextDir);
  if (
    normalized === '..' ||
    normalized.startsWith('../') ||
    isAbsoluteOrHomePath(normalized)
  ) {
    return null;
  }
  return normalized;
}

export type BaselineSegmentAnalysis =
  | { kind: 'command'; tokens: string[] }
  | { kind: 'ignore' }
  | { kind: 'cd'; workingDirectory: string | undefined }
  | { kind: 'stop' };

// A `cd`/`pushd`/`popd` only changes directory when it is the command being run: at the
// start of the text, after a separator (`;` `&` `|` `{` `!`), or after a shell keyword
// (`then`, `do`, ...), optionally behind `VAR=value` assignments and the `builtin`,
// `command` and `eval` prefixes (`builtin cd frontend` changes directory too).
// `echo Now cd into the app` and `npm run cd` merely mention the word.
const CD_COMMAND_POSITION_SOURCE =
  '(?:^|[;&|{!]|\\b(?:then|do|else|elif|if|while|until|time)\\b)\\s*' +
  '(?:[A-Za-z_][A-Za-z0-9_]*=\\S*\\s+)*(?:(?:builtin|command|eval)\\s+)*' +
  '(?:cd|pushd|popd)(?=$|[\\s;&|])';
const CD_PREFIX_BUILTINS: ReadonlySet<string> = new Set(['builtin', 'command']);
const DIRECTORY_CHANGE_WORDS: ReadonlySet<string> = new Set(['cd', 'pushd', 'popd']);
const QUOTED_TEXT_RE = /'[^']*'|"(?:[^"\\]|\\.)*"/g;

function withoutQuotedText(text: string): string {
  return text.replace(QUOTED_TEXT_RE, ' ');
}

function hasCdInCommandPosition(text: string): boolean {
  return new RegExp(CD_COMMAND_POSITION_SOURCE).test(withoutQuotedText(text));
}

/**
 * Classifies one `&&`-separated segment of a workflow command. `stop` means a directory
 * change we cannot model (unsafe `cd`, `pushd`, `popd`): nothing after it in the same
 * shell may be trusted to run where we think it does.
 */
export function analyzeBaselineSegment(
  segment: string,
  currentWorkingDir: string | undefined,
): BaselineSegmentAnalysis {
  const tokenized = tokenizeCommand(segment);
  if (!tokenized.ok) {
    return hasCdInCommandPosition(segment) ? { kind: 'stop' } : { kind: 'ignore' };
  }
  let envFree = stripLeadingEnvTokens(tokenized.tokens);
  // `builtin cd x` and `command cd x` run the cd builtin itself.
  let prefixEnd = 0;
  while (CD_PREFIX_BUILTINS.has(envFree[prefixEnd] ?? '')) {
    prefixEnd += 1;
  }
  if (prefixEnd > 0 && DIRECTORY_CHANGE_WORDS.has(envFree[prefixEnd] ?? '')) {
    envFree = envFree.slice(prefixEnd);
  }
  const head = envFree[0];
  if (head === undefined) {
    return { kind: 'ignore' };
  }

  // `eval` re-parses its arguments as shell code, so a cd inside it cannot be modelled.
  if (head === 'eval' && envFree.some((token) => /\b(?:cd|pushd|popd)\b/.test(token))) {
    return { kind: 'stop' };
  }

  if (head === 'cd') {
    const cdParsed = parseCdTarget(envFree);
    if (!cdParsed.ok) {
      return { kind: 'stop' };
    }
    const combined = combineRelativeWorkingDirectory(currentWorkingDir, cdParsed.dir);
    if (combined === null) {
      return { kind: 'stop' };
    }
    return { kind: 'cd', workingDirectory: combined === '.' ? undefined : combined };
  }

  if (head === 'pushd' || head === 'popd') {
    return { kind: 'stop' };
  }

  if (SHELL_BUILTINS.has(head)) {
    return { kind: 'ignore' };
  }

  return { kind: 'command', tokens: envFree };
}

function countCdWords(text: string): number {
  return Array.from(
    withoutQuotedText(text).matchAll(new RegExp(CD_COMMAND_POSITION_SOURCE, 'g')),
  ).length;
}

export type WorkingDirectoryAfter =
  | { ok: true; workingDirectory: string | undefined }
  | { ok: false };

/**
 * Computes the working directory a shell is left in after running `command`, starting
 * from `startDir` (undefined = repository root). Used to carry `cd` across the lines of a
 * single `run:` block. Returns `ok: false` when the directory cannot be determined
 * safely, in which case the caller must not trust any later line of the same block.
 */
export function workingDirectoryAfterCommand(
  command: string,
  startDir: string | undefined,
): WorkingDirectoryAfter {
  let currentDir = startDir;
  let handledCdWords = 0;

  for (const segment of splitBaselineSegments(command)) {
    const analysis = analyzeBaselineSegment(segment, currentDir);
    if (analysis.kind === 'stop') {
      return { ok: false };
    }
    if (analysis.kind === 'cd') {
      handledCdWords += 1;
      currentDir = analysis.workingDirectory;
    }
  }

  // splitBaselineSegments stops reading a line at `;`, `|`, `>` or `<`. A cd/pushd/popd
  // hiding behind one of those (or inside `{ }`, `if`, ...) is invisible above, so its
  // presence anywhere in the raw command means we cannot know where the shell ends up.
  if (countCdWords(command) !== handledCdWords) {
    return { ok: false };
  }

  return { ok: true, workingDirectory: currentDir };
}
