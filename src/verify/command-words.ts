import { posix as posixPath } from 'node:path';

/** The base name of a command token: `./node_modules/.bin/vitest` and `C:\x\vitest` -> `vitest`. */
export function toolBasename(token: string): string {
  return posixPath.basename(token.replace(/\\/g, '/'));
}

/** File base names that are tests: `*.test.*`, `*.spec.*`, `*_spec.*`, `*Spec.*`, `test_*.py`, `*_test.py`. */
export const TEST_FILE_NAME_PATTERNS: readonly RegExp[] = [
  /\.(?:test|spec)\.[^./]+$/i,
  /^test_.*\.py$/i,
  /_test\.py$/i,
  /[_-]spec\.[^./]+$/i,
  /[A-Za-z0-9]Spec\.[^./]+$/,
];

export function isTestFileName(base: string): boolean {
  return TEST_FILE_NAME_PATTERNS.some((pattern) => pattern.test(base));
}

/**
 * Test-name filter flags. A filter that matches no test runs zero tests and (for vitest,
 * jest, mocha, node --test) still exits 0. Their value is a test name, never a command.
 */
export const TEST_NAME_FILTER_FLAGS: ReadonlySet<string> = new Set([
  '-t',
  '--testNamePattern',
  '--test-name-pattern',
  '-g',
  '--grep',
  '--fgrep',
  '-k',
]);

// Runners that execute (import/require) every file path they are given, so a scoped
// positional must look like a test: `node --test scripts/release.cjs` or
// `pytest scripts/build.py` would otherwise run an arbitrary repo script.
export const FILE_EXECUTING_TEST_RUNNER_TOOLS: ReadonlySet<string> = new Set([
  'pytest',
  'py.test',
  'unittest',
  'doctest',
  'nose2',
  'nosetests',
  'mocha',
  'tape',
  'tap',
  'ava',
  'uvu',
  'jasmine',
]);
