import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  outputShowsZeroTestsRan,
  runVerify,
  type ExecuteCommandResult,
  type SpawnCommandFn,
  type VerifyWorkflowCommand,
} from '../src/verify/index.js';

// Real outputs, captured from the tools (ANSI colour codes included where the tool emits them).
const VITEST_NO_FILES = [
  '',
  '\u001b[7m\u001b[1m\u001b[36m RUN \u001b[39m\u001b[22m\u001b[27m \u001b[36mv3.2.7 \u001b[39m\u001b[90m/repo\u001b[39m',
  '',
  'No test files found, exiting with code 0',
  '',
  '\u001b[2mfilter: \u001b[22m\u001b[33msrc/util.js\u001b[39m',
  '\u001b[2minclude: \u001b[22m\u001b[33m**/*.{test,spec}.?(c|m)[jt]s?(x)\u001b[39m',
  '',
].join('\n');
const VITEST_PASS = [
  ' RUN  v3.2.7 /repo',
  '',
  ' ✓ test/a.test.js (1 test) 2ms',
  '',
  ' Test Files  1 passed (1)',
  '      Tests  1 passed (1)',
  '   Duration  240ms',
].join('\n');
const JEST_NO_TESTS = [
  'No tests found, exiting with code 0',
].join('\n');
const JEST_ONLY_CHANGED = [
  'No tests found related to files changed since last commit.',
  'Press `a` to run all tests, or run Jest with `--watchAll`.',
].join('\n');
const JEST_PASS = [
  'PASS test/a.test.js',
  '  ✓ adds (2 ms)',
  '',
  'Test Suites: 1 passed, 1 total',
  'Tests:       1 passed, 1 total',
  'Snapshots:   0 total',
].join('\n');
const JEST_ZERO_TOTAL = ['Test Suites: 0 total', 'Tests:       0 total', 'Snapshots:   0 total'].join(
  '\n',
);
const PYTEST_NO_TESTS =
  '============================ no tests ran in 0.01s =============================';
const PYTEST_PASS = '============================== 3 passed in 0.12s ===============================';
const NODE_TEST_ZERO_SPEC = ['ℹ tests 0', 'ℹ suites 0', 'ℹ pass 0', 'ℹ fail 0'].join('\n');
const NODE_TEST_ZERO_TAP = ['TAP version 13', '1..0', '# tests 0', '# pass 0', '# fail 0'].join('\n');
const NODE_TEST_PASS = ['ℹ tests 4', 'ℹ suites 1', 'ℹ pass 4', 'ℹ fail 0'].join('\n');
const GO_NO_TEST_FILES = '?   \texample.com/m/pkg/util\t[no test files]';
const GO_MIXED = [
  'ok  \texample.com/m/pkg/a\t0.012s',
  '?   \texample.com/m/pkg/util\t[no test files]',
].join('\n');

describe('[R1] outputShowsZeroTestsRan', () => {
  it.each([
    ['vitest (passWithNoTests)', VITEST_NO_FILES, ''],
    ['vitest on stderr', '', VITEST_NO_FILES],
    ['jest (passWithNoTests)', JEST_NO_TESTS, ''],
    ['jest on stderr', '', JEST_NO_TESTS],
    ['jest --onlyChanged', JEST_ONLY_CHANGED, ''],
    ['jest summary with 0 total', JEST_ZERO_TOTAL, ''],
    ['pytest', PYTEST_NO_TESTS, ''],
    ['pytest -q', 'no tests ran in 0.00s', ''],
    ['node --test (spec reporter)', NODE_TEST_ZERO_SPEC, ''],
    ['node --test (tap reporter)', NODE_TEST_ZERO_TAP, ''],
    ['go test on a package without tests', GO_NO_TEST_FILES, ''],
  ])('detects %s', (_label, stdout, stderr) => {
    expect(outputShowsZeroTestsRan(stdout, stderr)).toBe(true);
  });

  it.each([
    ['vitest pass', VITEST_PASS, ''],
    ['jest pass', JEST_PASS, ''],
    ['pytest pass', PYTEST_PASS, ''],
    ['node --test pass', NODE_TEST_PASS, ''],
    ['go test with one tested package', GO_MIXED, ''],
    ['empty output (eslint, tsc)', '', ''],
    ['a workspace where one package had tests', `${VITEST_PASS}\n${VITEST_NO_FILES}`, ''],
    ['the phrase quoted mid-line', 'echo "No test files found, exiting with code 0" in a log', ''],
    ['jest with 10 total', 'Tests:       10 passed, 10 total', ''],
    ['vitest exiting with code 1 text', 'No test files found, exiting with code 1', ''],
  ])('does not flag %s', (_label, stdout, stderr) => {
    expect(outputShowsZeroTestsRan(stdout, stderr)).toBe(false);
  });
});

function wf(command: string): VerifyWorkflowCommand {
  return { file: '.github/workflows/ci.yml', job: 'test', command };
}

function fakeSpawn(outputs: Record<string, Partial<ExecuteCommandResult>>): SpawnCommandFn {
  return async (binary, args) => {
    const key = [binary, ...args].join(' ');
    const out = outputs[key] ?? {};
    return {
      status: out.status ?? 'passed',
      exitCode: out.exitCode ?? 0,
      durationMs: 1,
      stdout: out.stdout ?? '',
      stderr: out.stderr ?? '',
    };
  };
}

describe('[R1] runVerify does not count a zero-test run as a pass', () => {
  const workflows = [wf('npx vitest related'), wf('npx eslint .'), wf('npm test')];

  it('reports no_checks_run when the only executed command ran zero tests', async () => {
    const result = await runVerify(['npx vitest related src/env.ts'], workflows, {
      cwd: process.cwd(),
      spawnCommand: fakeSpawn({ 'npx vitest related src/env.ts': { stdout: VITEST_NO_FILES } }),
    });
    expect(result.results[0]?.status).toBe('no_tests_ran');
    expect(result.results[0]?.exitCode).toBe(0);
    expect(result.verdict).toBe('no_checks_run');
    expect(result.verdict).not.toBe('passed');
    // The command did run, so the message must not say nothing was executed.
    expect(result.verdictMessage).toBe('checks ran but no tests were executed');
  });

  it('says nothing was executed only when nothing was', async () => {
    const result = await runVerify(['rm -rf /'], workflows, {
      cwd: process.cwd(),
      spawnCommand: fakeSpawn({}),
    });
    expect(result.verdict).toBe('no_checks_run');
    expect(result.verdictMessage).toBe('no allowlisted checks were executed');
  });

  it('keeps passed when another command really passed, but marks the zero-test one', async () => {
    const result = await runVerify(
      ['npx vitest related src/env.ts', 'npx eslint .'],
      workflows,
      {
        cwd: process.cwd(),
        spawnCommand: fakeSpawn({ 'npx vitest related src/env.ts': { stdout: VITEST_NO_FILES } }),
      },
    );
    expect(result.results.map((r) => r.status)).toEqual(['no_tests_ran', 'passed']);
    expect(result.verdict).toBe('passed');
    // A passing lint must not hide that the test command ran zero tests.
    expect(result.verdictMessage).toBe('these checks passed, but some ran zero tests');
  });

  it('still reports failed when something failed', async () => {
    const result = await runVerify(['npx vitest related src/env.ts', 'npm test'], workflows, {
      cwd: process.cwd(),
      spawnCommand: fakeSpawn({
        'npx vitest related src/env.ts': { stdout: VITEST_NO_FILES },
        'npm test': { status: 'failed', exitCode: 1, stdout: JEST_PASS },
      }),
    });
    expect(result.verdict).toBe('failed');
  });

  it('never downgrades a real pass', async () => {
    const result = await runVerify(['npm test'], workflows, {
      cwd: process.cwd(),
      spawnCommand: fakeSpawn({ 'npm test': { stdout: JEST_PASS } }),
    });
    expect(result.results[0]?.status).toBe('passed');
    expect(result.verdict).toBe('passed');
    expect(result.verdictMessage).toBe('these checks passed');
  });
});

describe('[R1] real vitest with passWithNoTests in vitest.config', () => {
  const REPO_ROOT = resolve(import.meta.dirname, '..');
  let dir = '';
  let savedOffline: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'preflight-zero-tests-'));
    const files: Record<string, string> = {
      'package.json': '{"name":"vt","type":"module","private":true}\n',
      'vitest.config.mjs': 'export default { test: { passWithNoTests: true } };\n',
      'src/util.js': 'export const u = () => 1;\n',
      'test/a.test.js': "import { test, expect } from 'vitest';\ntest('ok', () => expect(1).toBe(1));\n",
    };
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), body, 'utf8');
    }
    symlinkSync(join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
    // npx must never reach the network from a test.
    savedOffline = process.env.npm_config_offline;
    process.env.npm_config_offline = 'true';
  });

  afterEach(() => {
    if (savedOffline === undefined) {
      delete process.env.npm_config_offline;
    } else {
      process.env.npm_config_offline = savedOffline;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses `npx vitest run src/util.js` before running it', async () => {
    const result = await runVerify(['npx vitest run src/util.js'], [wf('npx vitest run')], {
      cwd: dir,
    });
    expect(result.results[0]?.status).toBe('refused');
    expect(result.verdict).toBe('no_checks_run');
  });

  it('reports `vitest related` on a file with no tests as no_checks_run, not passed', async () => {
    const result = await runVerify(['npx vitest related src/util.js'], [wf('npx vitest related')], {
      cwd: dir,
      timeoutMs: 60_000,
    });
    expect(result.results[0]?.exitCode).toBe(0);
    expect(result.results[0]?.status).toBe('no_tests_ran');
    expect(result.verdict).toBe('no_checks_run');
  }, 60_000);

  it('still reports a real vitest pass as passed', async () => {
    const result = await runVerify(['npx vitest run test/a.test.js'], [wf('npx vitest run')], {
      cwd: dir,
      timeoutMs: 60_000,
    });
    expect(result.results[0]?.status).toBe('passed');
    expect(result.verdict).toBe('passed');
  }, 60_000);
});
