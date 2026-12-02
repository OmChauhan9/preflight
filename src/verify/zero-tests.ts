import { stripAnsi } from '../explain/log-loader.js';

// A test runner can exit 0 after running no test at all (vitest/jest `passWithNoTests`,
// a node --test file with no tests, `go test` on a package without test files). That exit
// code proves nothing, so runVerify must not report it as "passed". Each pattern matches a
// whole output line (after stripping ANSI codes and surrounding whitespace) that the tool
// prints only when zero tests ran.
const ZERO_TESTS_RAN_LINE_PATTERNS: readonly RegExp[] = [
  /^No test files found, exiting with code 0$/, // vitest
  /^No tests found, exiting with code 0$/, // jest
  /^No tests found related to files changed since (?:last commit|".+")\.?$/, // jest -o
  /^Tests:\s+0 total$/, // jest summary
  /^=*\s*no tests ran in \d+(?:\.\d+)?s\s*=*$/, // pytest
  /^(?:#|ℹ)\s*tests 0$/, // node --test (tap / spec reporters)
  /^\?\s+\S+\s+\[no test files\]$/, // go test
];

// Lines that show at least one test did run. When any is present the run is not
// downgraded (for example a workspace where one package had tests and another had none).
const SOME_TESTS_RAN_LINE_PATTERNS: readonly RegExp[] = [
  /\b[1-9]\d* (?:passed|passing)\b/, // pytest, vitest, jest, mocha
  /^(?:#|ℹ)\s*(?:tests|pass) [1-9]\d*$/, // node --test
  /^ok\s+\S+/, // go test
];

/**
 * True when a command's output clearly says that zero tests ran and nothing says that
 * any test did. Used only for commands that exited 0.
 */
export function outputShowsZeroTestsRan(stdout: string, stderr: string): boolean {
  const lines = stripAnsi(`${stdout}\n${stderr}`)
    .split('\n')
    .map((line) => line.trim());
  let sawZero = false;
  for (const line of lines) {
    if (SOME_TESTS_RAN_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
      return false;
    }
    if (!sawZero && ZERO_TESTS_RAN_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
      sawZero = true;
    }
  }
  return sawZero;
}
