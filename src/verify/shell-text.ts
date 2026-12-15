import type { TokenizeResult } from './types.js';

// Shell text handling shared by the allowlist and working-directory tracking: tokenizing a
// single command without a shell, and splitting a workflow `run:` line at `&&`.

const UNQUOTED_FORBIDDEN_CHARS: ReadonlySet<string> = new Set([
  ';',
  '|',
  '&',
  '`',
  '$',
  '>',
  '<',
  '(',
  ')',
  '\\',
]);

export const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*/;

export const SHELL_BUILTINS: ReadonlySet<string> = new Set([
  'cd',
  'export',
  'set',
  'unset',
  'pushd',
  'popd',
  'source',
  '.',
  'echo',
  'true',
  'false',
  'pwd',
  'umask',
  'alias',
  'unalias',
  'eval',
  'exec',
  'shift',
  'exit',
  'return',
  'local',
  'readonly',
  'declare',
  'trap',
  ':',
  'builtin',
  'command',
]);

export function tokenizeCommand(command: string): TokenizeResult {
  if (command.includes('\n') || command.includes('\r')) {
    return {
      ok: false,
      reason: 'Command contains disallowed newline characters',
    };
  }
  if (command.includes('\0')) {
    return {
      ok: false,
      reason: 'Command contains disallowed NUL character',
    };
  }
  if (command.trim().length === 0) {
    return { ok: false, reason: 'Command is empty' };
  }

  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === undefined) {
      continue;
    }

    if (ch === '`') {
      return {
        ok: false,
        reason: 'Disallowed shell metacharacter "`" (command substitution) in command',
      };
    }
    if (ch === '$' && command[i + 1] === '(') {
      return {
        ok: false,
        reason: 'Disallowed shell metacharacter "$(" (command substitution) in command',
      };
    }
    if (ch === '$' && command[i + 1] === '{') {
      return {
        ok: false,
        reason: 'Disallowed shell metacharacter "${" (variable expansion) in command',
      };
    }

    if (quote === null) {
      if (ch === ' ' || ch === '\t') {
        if (inToken) {
          tokens.push(current);
          current = '';
          inToken = false;
        }
        continue;
      }

      if (ch === "'" || ch === '"') {
        quote = ch;
        inToken = true;
        continue;
      }

      if (UNQUOTED_FORBIDDEN_CHARS.has(ch)) {
        const next = command[i + 1];
        if (ch === '&' && next === '&') {
          return {
            ok: false,
            reason: 'Disallowed shell operator "&&" in command',
          };
        }
        if (ch === '|' && next === '|') {
          return {
            ok: false,
            reason: 'Disallowed shell operator "||" in command',
          };
        }
        return {
          ok: false,
          reason: `Disallowed shell metacharacter "${ch}" in command`,
        };
      }

      if (!inToken && ch === '~') {
        return {
          ok: false,
          reason: 'Disallowed shell tilde expansion "~" in command',
        };
      }

      current += ch;
      inToken = true;
      continue;
    }

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    // Inside double quotes
    if (ch === '"') {
      quote = null;
      continue;
    }
    if (ch === '$') {
      return {
        ok: false,
        reason: 'Disallowed variable expansion "$" inside double quotes',
      };
    }
    if (ch === '\\') {
      const next = command[i + 1];
      if (next === undefined) {
        return {
          ok: false,
          reason: 'Unterminated escape sequence in command',
        };
      }
      if (next === '"' || next === '\\') {
        current += next;
        i += 1;
        continue;
      }
      current += ch;
      continue;
    }
    current += ch;
  }

  if (quote !== null) {
    return {
      ok: false,
      reason: `Unclosed ${quote === "'" ? 'single' : 'double'} quote in command`,
    };
  }

  if (inToken) {
    tokens.push(current);
  }

  if (tokens.length === 0) {
    return { ok: false, reason: 'Command is empty' };
  }

  return { ok: true, tokens };
}

export function splitBaselineSegments(rawCommand: string): string[] {
  const segments: string[] = [];
  const lines = rawCommand.split(/\r?\n/);

  for (const line of lines) {
    let current = '';
    let quote: "'" | '"' | null = null;

    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === undefined) {
        continue;
      }

      if (quote === null) {
        if (ch === "'" || ch === '"') {
          quote = ch;
          current += ch;
          continue;
        }
        if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
          break;
        }
        if (ch === '&' && line[i + 1] === '&') {
          if (current.trim().length > 0) {
            segments.push(current.trim());
          }
          current = '';
          i += 1;
          continue;
        }
        if (ch === '|' || ch === ';' || ch === '>' || ch === '<') {
          break;
        }
        current += ch;
        continue;
      }

      if (quote === "'") {
        if (ch === "'") {
          quote = null;
        }
        current += ch;
        continue;
      }

      if (ch === '\\' && line[i + 1] !== undefined) {
        current += ch + (line[i + 1] ?? '');
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
      }
      current += ch;
    }

    if (current.trim().length > 0) {
      segments.push(current.trim());
    }
  }

  return segments;
}
