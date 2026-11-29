import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkCommandAllowlist, type VerifyWorkflowCommand } from '../src/verify/index.js';

const tempDirs: string[] = [];

function createRepo(files: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-allowlist-hardening-'));
  tempDirs.push(dir);
  for (const rel of files) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, '// fixture\n', 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function wf(command: string): VerifyWorkflowCommand {
  return { file: '.github/workflows/ci.yml', job: 'verify', command };
}

function allowed(
  candidate: string,
  workflows: VerifyWorkflowCommand[],
  cwd: string,
): boolean {
  return checkCommandAllowlist(candidate, workflows, { cwd }).allowed;
}

describe('[C3] test-runner positionals must look like test targets', () => {
  const FILES = [
    'scripts/release.cjs',
    'scripts/build.py',
    'scripts/run.rb',
    'src/util.ts',
    'src/util.test.ts',
    'src/util.spec.js',
    'tests/a.test.js',
    'tests/test_a.py',
    'tests/helpers/shared.py',
    'test/x.js',
    'pkg/__tests__/b.js',
    'test_foo.py',
    'foo_test.py',
  ];

  const WORKFLOWS = [
    wf('node --test'),
    wf('pytest'),
    wf('python -m pytest'),
    wf('uv run pytest'),
    wf('python -m unittest'),
    wf('npx mocha'),
    wf('npm test'),
    wf('npm run test:unit'),
    wf('pnpm test'),
    wf('bun test'),
    wf('npx eslint .'),
    wf('npx vitest run'),
    wf('npx jest'),
  ];

  it.each([
    'node --test scripts/release.cjs',
    'node --test src/util.ts',
    'pytest scripts/build.py',
    'pytest scripts',
    'pytest .',
    'python -m pytest scripts/build.py',
    'uv run pytest scripts/build.py',
    'python -m unittest scripts/build.py',
    'npx mocha scripts/release.cjs',
    'npm test -- scripts/release.cjs',
    'npm run test:unit -- scripts/release.cjs',
    'pnpm test scripts/release.cjs',
    'bun test scripts/release.cjs',
  ])('refuses %s (arbitrary repo file as a test target)', (candidate) => {
    const cwd = createRepo(FILES);
    const decision = checkCommandAllowlist(candidate, WORKFLOWS, { cwd });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.reason).toMatch(/test/i);
    }
  });

  it.each([
    'node --test tests/a.test.js',
    'node --test src/util.test.ts',
    'node --test src/util.spec.js',
    'node --test test/x.js',
    'node --test pkg/__tests__/b.js',
    'node --test ./tests/a.test.js',
    'node --test tests',
    'pytest tests/test_a.py',
    'pytest tests/test_a.py::test_x',
    'pytest tests/test_a.py:12',
    'pytest tests/helpers/shared.py',
    'pytest test_foo.py',
    'pytest foo_test.py',
    'pytest tests',
    'python -m pytest tests/test_a.py',
    'uv run pytest tests/test_a.py',
    'python -m unittest tests/test_a.py',
    'npx mocha tests/a.test.js',
    'npm test -- tests/a.test.js',
    'npm run test:unit -- src/util.test.ts',
    'pnpm test tests/a.test.js',
    'bun test tests/a.test.js',
  ])('still allows %s', (candidate) => {
    const cwd = createRepo(FILES);
    expect(allowed(candidate, WORKFLOWS, cwd)).toBe(true);
  });

  it('does not restrict linters, formatters, or filter-only runners to test paths', () => {
    const cwd = createRepo(FILES);
    expect(allowed('npx eslint scripts/release.cjs', WORKFLOWS, cwd)).toBe(true);
    expect(allowed('npx eslint src/util.ts', WORKFLOWS, cwd)).toBe(true);
    expect(allowed('npx vitest run src/util.ts', WORKFLOWS, cwd)).toBe(true);
    expect(allowed('npx jest src/util.ts', WORKFLOWS, cwd)).toBe(true);
  });

  it('keeps accepting a positional that appears verbatim in the CI command', () => {
    const cwd = createRepo(FILES);
    expect(
      allowed('node --test scripts/release.cjs', [wf('node --test scripts/release.cjs')], cwd),
    ).toBe(true);
    expect(
      allowed('pytest scripts/build.py', [wf('pytest scripts/build.py -q')], cwd),
    ).toBe(false); // -q was dropped, still refused for that reason
    expect(
      allowed('pytest scripts/build.py -q', [wf('pytest scripts/build.py -q')], cwd),
    ).toBe(true);
  });

  it('only treats a bare `test`/`tests` positional as a directory, not a same-named file', () => {
    const cwd = createRepo(['tests', 'scripts/x.js']);
    // `tests` here is a regular file, not a directory.
    expect(allowed('node --test tests', [wf('node --test')], cwd)).toBe(false);
  });
});
