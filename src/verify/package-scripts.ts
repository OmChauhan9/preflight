import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { FILE_EXECUTING_TEST_RUNNER_TOOLS } from './command-words.js';
import { isPathInsideDir } from './paths.js';

export const PACKAGE_MANAGER_SCOPEABLE_SCRIPTS: ReadonlySet<string> = new Set([
  'test',
  'test-ci',
  'test:ci',
  'test:unit',
  'test:integration',
  'lint',
  'lint:check',
  'typecheck',
  'type-check',
  'check-types',
  'types',
  'check',
  'format:check',
]);

// ---------------------------------------------------------------------------------
// package.json awareness: `npm run build src/a.ts` appends `src/a.ts` to whatever the
// script runs. If that is `tsc`, the file argument makes tsc ignore tsconfig.json.
// ---------------------------------------------------------------------------------

const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
const MAX_SCRIPT_NESTING = 10;
const TSC_IN_SCRIPT_RE = /(?:^|[\s;&|(/\\'"=:])(?:vue-)?tsc(?=$|[\s;&|)'"\\])/;
const FILTER_TEST_RUNNER_IN_SCRIPT_RE = /(?:^|[\s;&|(/\\'"=:])(?:vitest|jest)(?=$|[\s;&|)'"\\])/;
// Runners that import every file they are given (see FILE_EXECUTING_TEST_RUNNER_TOOLS),
// and `node ... --test` with any Node flags (and their values) in between.
const FILE_EXECUTING_TEST_RUNNER_IN_SCRIPT_RE = new RegExp(
  `(?:^|[\\s;&|(/\\\\'"=:])(?:${[...FILE_EXECUTING_TEST_RUNNER_TOOLS]
    .map((tool) => tool.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')})(?=$|[\\s;&|)'"\\\\])|(?:^|[\\s;&|(/\\\\'"=:])node\\s[^;&|]*?--test(?=$|[\\s;&|)'"\\\\=])`,
);
const NESTED_SCRIPT_RE =
  /\b(?:npm|pnpm|yarn|bun)(?:\s+-{1,2}[\w-]+)*\s+(?:(?:run|run-script)(?:\s+-{1,2}[\w-]+)*\s+)?([A-Za-z0-9:_.-]+)/g;

export type PackageScriptKind = 'tsc' | 'test-runner' | 'unknown' | 'clean';

/** The package.json script a package-manager command invokes, when that is unambiguous. */
export function packageScriptName(tokens: readonly string[]): string | null {
  const [first, second, third] = tokens;
  if (first === 'npm') {
    if (second === 'run' || second === 'run-script') {
      return third !== undefined && !third.startsWith('-') ? third : null;
    }
    return second === 'test' || second === 't' || second === 'tst' ? 'test' : null;
  }
  if (first === 'pnpm' || first === 'yarn') {
    if (second === 'run') {
      return third !== undefined && !third.startsWith('-') ? third : null;
    }
    return second !== undefined && PACKAGE_MANAGER_SCOPEABLE_SCRIPTS.has(second)
      ? second
      : null;
  }
  if (first === 'bun' && second === 'run') {
    return third !== undefined && !third.startsWith('-') ? third : null;
  }
  return null;
}

/**
 * The `scripts` of the package.json npm would use from `startDir`: the nearest one,
 * searching up to the repository root. Null when it is missing, too large, unparseable,
 * or has no `scripts` object.
 */
export function readNearestPackageScripts(
  startDir: string,
  repoRoot: string,
): Record<string, unknown> | null {
  let dir = startDir;
  for (;;) {
    const manifest = resolve(dir, 'package.json');
    if (existsSync(manifest)) {
      try {
        if (statSync(manifest).size > MAX_PACKAGE_JSON_BYTES) {
          return null;
        }
        const parsed: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          return null;
        }
        const scripts = (parsed as { scripts?: unknown }).scripts;
        if (typeof scripts !== 'object' || scripts === null || Array.isArray(scripts)) {
          return null;
        }
        return scripts as Record<string, unknown>;
      } catch {
        return null;
      }
    }
    const parent = dirname(dir);
    if (dir === repoRoot || parent === dir || !isPathInsideDir(repoRoot, parent)) {
      return null;
    }
    dir = parent;
  }
}

function scriptInvokes(
  scripts: Record<string, unknown>,
  name: string,
  toolRe: RegExp,
  seen: Set<string>,
  depth: number,
): boolean {
  if (depth > MAX_SCRIPT_NESTING) {
    return true;
  }
  if (seen.has(name)) {
    return false;
  }
  seen.add(name);

  const body = scripts[name];
  if (typeof body !== 'string') {
    return false;
  }
  if (toolRe.test(body)) {
    return true;
  }
  for (const match of body.matchAll(NESTED_SCRIPT_RE)) {
    const nested = match[1];
    if (nested !== undefined && scriptInvokes(scripts, nested, toolRe, seen, depth + 1)) {
      return true;
    }
  }
  return false;
}

export function classifyPackageScript(
  scripts: Record<string, unknown> | null,
  name: string,
): PackageScriptKind {
  if (scripts === null || typeof scripts[name] !== 'string') {
    return 'unknown';
  }
  if (scriptInvokes(scripts, name, TSC_IN_SCRIPT_RE, new Set<string>(), 0)) {
    return 'tsc';
  }
  return scriptInvokes(scripts, name, FILTER_TEST_RUNNER_IN_SCRIPT_RE, new Set<string>(), 0) ||
    scriptInvokes(scripts, name, FILE_EXECUTING_TEST_RUNNER_IN_SCRIPT_RE, new Set<string>(), 0)
    ? 'test-runner'
    : 'clean';
}

// Script names that usually run a test runner, or tsc (`build`, `compile`, `types`).
const TEST_RUNNER_SCRIPT_NAME_RE = /^(?:test|tests|unit|spec|specs|e2e|integration)(?:[:._-].*)?$/i;
const TSC_SCRIPT_NAME_RE = /^(?:build|compile|tsc|types?|check-types|typecheck|type-check)(?:[:._-].*)?$/i;

/**
 * The kind of a package script whose body cannot be read because no repository is on disk
 * (static `bench` scoring), guessed from its name. An approximation of what `check` reads
 * from package.json: `npm run build src/a.ts` is refused like a tsc-backed script, and
 * `npm run unit -- scripts/x.cjs` like a test-runner script.
 */
export function guessPackageScriptKind(name: string): PackageScriptKind {
  if (TSC_SCRIPT_NAME_RE.test(name)) {
    return 'tsc';
  }
  return TEST_RUNNER_SCRIPT_NAME_RE.test(name) ? 'test-runner' : 'clean';
}
