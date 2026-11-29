import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkCommandAllowlist, type VerifyWorkflowCommand } from '../src/verify/index.js';

const tempDirs: string[] = [];

// Scripts every fixture repo gets unless it ships its own package.json. They are plain
// test runners, so they never trigger the package.json-aware rules ([N3]).
const DEFAULT_PACKAGE_JSON = JSON.stringify({
  scripts: { test: 'node --test', 'test:unit': 'vitest run' },
});

function createRepo(files: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-allowlist-hardening-'));
  tempDirs.push(dir);
  const withPackage = files.includes('package.json')
    ? files
    : [...files, 'package.json'];
  for (const rel of withPackage) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, rel === 'package.json' ? DEFAULT_PACKAGE_JSON : '// fixture\n', 'utf8');
  }
  return dir;
}

/** Repo whose package.json is `packageJson` (a string, written verbatim) or absent (null). */
function createPackageRepo(
  packageJson: string | null,
  files: string[] = ['src/a.ts', 'tests/a.test.js'],
): string {
  const dir = createRepo(files);
  rmSync(join(dir, 'package.json'), { force: true });
  if (packageJson !== null) {
    writeFileSync(join(dir, 'package.json'), packageJson, 'utf8');
  }
  return dir;
}

function scripts(map: Record<string, string>): string {
  return JSON.stringify({ name: 'fixture', scripts: map });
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

  it('does not restrict linters or formatters to test paths', () => {
    const cwd = createRepo(FILES);
    expect(allowed('npx eslint scripts/release.cjs', WORKFLOWS, cwd)).toBe(true);
    expect(allowed('npx eslint src/util.ts', WORKFLOWS, cwd)).toBe(true);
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

describe('[C4] tsc / vue-tsc / typecheck scripts are exact-match only', () => {
  const WORKFLOWS = [
    wf('tsc --noEmit'),
    wf('npx tsc --noEmit'),
    wf('pnpm exec tsc --noEmit'),
    wf('vue-tsc --noEmit'),
    wf('npm run typecheck'),
    wf('npm run check-types'),
    wf('pnpm typecheck'),
    wf('yarn type-check'),
    wf('bun run typecheck'),
    wf('npx eslint .'),
  ];

  it.each([
    // File arguments make tsc ignore tsconfig.json, so a "pass" proves nothing.
    'tsc --noEmit src/a.ts',
    'npx tsc --noEmit src/a.ts',
    'pnpm exec tsc --noEmit src/a.ts',
    'vue-tsc --noEmit src/a.ts',
    'npx tsc src/a.ts',
    // Dropping or adding flags is not "exact" either.
    'npx tsc',
    'npx tsc --noEmit --pretty',
    // Package scripts that wrap tsc forward their arguments to it.
    'npm run typecheck -- src/a.ts',
    'npm run check-types -- src/a.ts',
    'pnpm typecheck src/a.ts',
    'yarn type-check src/a.ts',
    'bun run typecheck src/a.ts',
  ])('refuses %s', (candidate) => {
    const cwd = createRepo(['src/a.ts']);
    const decision = checkCommandAllowlist(candidate, WORKFLOWS, { cwd });
    expect(decision.allowed).toBe(false);
  });

  it.each([
    'tsc --noEmit',
    'npx tsc --noEmit',
    'pnpm exec tsc --noEmit',
    'vue-tsc --noEmit',
    'npm run typecheck',
    'npm run check-types',
    'pnpm typecheck',
    'yarn type-check',
    'bun run typecheck',
  ])('still allows the unmodified CI command %s', (candidate) => {
    const cwd = createRepo(['src/a.ts']);
    expect(allowed(candidate, WORKFLOWS, cwd)).toBe(true);
  });

  it('refuses a positional even when the CI baseline carries tsc flags', () => {
    const cwd = createRepo(['src/index.ts']);
    expect(
      allowed('tsc --noEmit -t es2022 src/index.ts', [wf('tsc --noEmit -t es2022')], cwd),
    ).toBe(false);
    expect(allowed('tsc --noEmit -t es2022', [wf('tsc --noEmit -t es2022')], cwd)).toBe(true);
  });

  it('keeps scoping linters that handle file arguments correctly', () => {
    const cwd = createRepo(['src/a.ts']);
    expect(allowed('npx eslint src/a.ts', WORKFLOWS, cwd)).toBe(true);
  });
});

describe('[C8] a known boolean CI flag followed by a positional is not a flag/value pair', () => {
  const FILES = ['test/cli.test.ts', 'test/a.test.ts', 'scripts/evil.ts', 'vitest.ci.config.ts'];

  it('allows scoping `--coverage test` to a specific test file', () => {
    const cwd = createRepo(FILES);
    const workflows = [wf('npx vitest run --coverage test')];
    expect(allowed('npx vitest run --coverage test', workflows, cwd)).toBe(true);
    expect(allowed('npx vitest run --coverage test/cli.test.ts', workflows, cwd)).toBe(true);
    expect(allowed('npx vitest run test/cli.test.ts --coverage', workflows, cwd)).toBe(true);
    expect(
      allowed('npx vitest run --coverage test/cli.test.ts test/a.test.ts', workflows, cwd),
    ).toBe(true);
  });

  it('still requires the CI boolean flag to be kept', () => {
    const cwd = createRepo(FILES);
    const workflows = [wf('npx vitest run --coverage test')];
    expect(allowed('npx vitest run test/cli.test.ts', workflows, cwd)).toBe(false);
    expect(allowed('npx vitest run', workflows, cwd)).toBe(false);
  });

  it('does not let `--coverage` through when the CI command does not have it', () => {
    const cwd = createRepo(FILES);
    expect(allowed('npx vitest run --coverage test/cli.test.ts', [wf('npx vitest run test')], cwd)).toBe(
      false,
    );
  });

  it('does not treat an explicit true/false value as a positional', () => {
    const cwd = createRepo(FILES);
    const workflows = [wf('npx vitest run --coverage false')];
    expect(allowed('npx vitest run --coverage test/cli.test.ts', workflows, cwd)).toBe(false);
    expect(allowed('npx vitest run --coverage false', workflows, cwd)).toBe(true);
  });

  it('does not loosen path-valued flags: their value cannot be swapped for another repo file', () => {
    const cwd = createRepo(FILES);
    const configWorkflows = [wf('npx vitest run --config vitest.ci.config.ts')];
    expect(allowed('npx vitest run --config vitest.ci.config.ts', configWorkflows, cwd)).toBe(true);
    expect(allowed('npx vitest run --config scripts/evil.ts', configWorkflows, cwd)).toBe(false);

    const workspaceWorkflows = [wf('npx vitest run --workspace vitest.workspace.ts')];
    expect(allowed('npx vitest run --workspace scripts/evil.ts', workspaceWorkflows, cwd)).toBe(
      false,
    );
    expect(allowed('npx vitest run --workspace test/cli.test.ts', workspaceWorkflows, cwd)).toBe(
      false,
    );
  });
});

describe('[N6] Jasmine-style spec layouts count as tests', () => {
  const FILES = [
    'spec/models/userSpec.js',
    'spec/models/user_spec.rb',
    'spec/support/helper.js',
    'src/foo-spec.js',
    'src/bar_spec.ts',
    'src/widgetSpec.js',
    'scripts/release.cjs',
    'scripts/inspec.js',
    'src/specification.js',
    'myspec.js',
  ];
  const WORKFLOWS = [wf('npx jasmine'), wf('npx mocha'), wf('node --test'), wf('pytest')];

  it.each([
    'npx jasmine spec/models/userSpec.js',
    'npx jasmine spec/models',
    'npx jasmine spec',
    'npx jasmine ./spec/support/helper.js',
    'npx jasmine src/foo-spec.js',
    'npx jasmine src/widgetSpec.js',
    'npx mocha src/bar_spec.ts',
    'npx mocha spec/models/userSpec.js',
    'node --test src/foo-spec.js',
    'pytest spec/models/user_spec.rb',
  ])('allows %s', (candidate) => {
    const cwd = createRepo(FILES);
    expect(allowed(candidate, WORKFLOWS, cwd)).toBe(true);
  });

  it.each([
    'npx jasmine scripts/release.cjs',
    'npx jasmine scripts/inspec.js',
    'npx jasmine src/specification.js',
    'npx mocha myspec.js',
  ])('still refuses %s', (candidate) => {
    const cwd = createRepo(FILES);
    expect(allowed(candidate, WORKFLOWS, cwd)).toBe(false);
  });

  it('treats a plain file named spec as a file, not a directory', () => {
    const cwd = createRepo(['spec', 'scripts/release.cjs']);
    expect(allowed('npx jasmine spec', WORKFLOWS, cwd)).toBe(false);
  });
});

describe('[N2] --passWithNoTests CI commands only scope to test targets', () => {
  const FILES = ['src/env.ts', 'src/util.test.ts', 'tests/a.test.js', 'test/cli.test.ts'];

  it.each([
    ['npx vitest run --passWithNoTests', 'npx vitest run --passWithNoTests'],
    ['npx jest --passWithNoTests', 'npx jest --passWithNoTests'],
    ['npx vitest run --pass-with-no-tests', 'npx vitest run --pass-with-no-tests'],
    ['npx jest --pass-with-no-tests', 'npx jest --pass-with-no-tests'],
    ['npx vitest run --passWithNoTests test', 'npx vitest run --passWithNoTests'],
  ])('refuses a source-file positional against CI "%s"', (ci, base) => {
    const cwd = createRepo(FILES);
    const candidate = `${base} src/env.ts`;
    const decision = checkCommandAllowlist(candidate, [wf(ci)], { cwd });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.reason).toMatch(/test/i);
    }
  });

  it.each([
    ['npx vitest run --passWithNoTests', 'npx vitest run --passWithNoTests src/util.test.ts'],
    ['npx vitest run --passWithNoTests', 'npx vitest run --passWithNoTests tests/a.test.js'],
    ['npx vitest run --passWithNoTests', 'npx vitest run --passWithNoTests test'],
    ['npx jest --passWithNoTests', 'npx jest --passWithNoTests test/cli.test.ts'],
    ['npx jest --pass-with-no-tests', 'npx jest --pass-with-no-tests tests/a.test.js'],
    ['npx vitest run --passWithNoTests test', 'npx vitest run --passWithNoTests test/cli.test.ts'],
  ])('still allows test targets against CI "%s": %s', (ci, candidate) => {
    const cwd = createRepo(FILES);
    expect(allowed(candidate, [wf(ci)], cwd)).toBe(true);
  });


  it('does not let a candidate add --passWithNoTests itself', () => {
    const cwd = createRepo(FILES);
    expect(
      allowed('npx vitest run --passWithNoTests src/env.ts', [wf('npx vitest run')], cwd),
    ).toBe(false);
  });
});

describe('[N3] package scripts that run tsc are exact-match only', () => {
  it.each([
    ['tsc', 'tsc'],
    ['tsc -p', 'tsc -p tsconfig.build.json'],
    ['npx', 'npx tsc --noEmit'],
    ['&& chain', 'rm -rf dist && tsc && vite build'],
    ['; chain', 'echo start; tsc'],
    ['bin path', './node_modules/.bin/tsc --build'],
    ['env wrapper', 'cross-env NODE_ENV=production tsc'],
    ['vue-tsc', 'vue-tsc --noEmit'],
    ['quoted', 'node -e "1" && "tsc"'],
  ])('refuses file positionals for a script whose body is %s', (_label, body) => {
    const cwd = createPackageRepo(scripts({ build: body, lint: 'eslint .' }));
    const baselines = [wf('npm run build'), wf('pnpm run build'), wf('yarn run build'), wf('bun run build')];
    for (const candidate of [
      'npm run build src/a.ts',
      'npm run build -- src/a.ts',
      'npm run-script build -- src/a.ts',
      'pnpm run build src/a.ts',
      'yarn run build src/a.ts',
      'bun run build src/a.ts',
    ]) {
      expect(allowed(candidate, baselines, cwd), candidate).toBe(false);
    }
    // The unmodified CI command is still allowed.
    expect(allowed('npm run build', baselines, cwd)).toBe(true);
  });

  it('follows scripts that call other scripts', () => {
    const cwd = createPackageRepo(
      scripts({ build: 'npm run compile && vite build', compile: 'yarn run emit', emit: 'tsc -p .' }),
    );
    expect(allowed('npm run build -- src/a.ts', [wf('npm run build')], cwd)).toBe(false);
  });

  it('does not recurse forever on cyclic scripts', () => {
    const cwd = createPackageRepo(scripts({ a: 'npm run b', b: 'npm run a' }));
    expect(allowed('npm run a -- src/a.ts', [wf('npm run a')], cwd)).toBe(true);
  });

  it('does not restrict scripts that do not run tsc', () => {
    const cwd = createPackageRepo(
      scripts({ lint: 'eslint .', build: 'vite build', 'tsc-alias': 'echo no', test: 'vitest run' }),
    );
    expect(allowed('npm run lint -- src/a.ts', [wf('npm run lint')], cwd)).toBe(true);
    expect(allowed('npm run build -- src/a.ts', [wf('npm run build')], cwd)).toBe(true);
    expect(allowed('npm test -- tests/a.test.js', [wf('npm test')], cwd)).toBe(true);
  });

  it.each([
    ['no package.json', null],
    ['invalid JSON', '{ "scripts": '],
    ['JSON that is not an object', '[1, 2]'],
    ['no scripts field', '{"name":"x"}'],
    ['scripts that are not strings', '{"scripts":{"lint":["eslint","."]}}'],
    ['script missing from package.json', JSON.stringify({ scripts: { other: 'x' } })],
  ])('fails closed for positionals when the script body is unknown (%s)', (_label, pkg) => {
    const cwd = createPackageRepo(pkg);
    const baselines = [wf('npm run lint'), wf('npm test')];
    expect(allowed('npm run lint -- src/a.ts', baselines, cwd)).toBe(false);
    expect(allowed('npm test -- tests/a.test.js', baselines, cwd)).toBe(false);
    // Exact CI commands never need package.json.
    expect(allowed('npm run lint', baselines, cwd)).toBe(true);
    expect(allowed('npm test', baselines, cwd)).toBe(true);
  });

  it('keeps today\'s behaviour when no cwd is supplied (static scoring has no repo to read)', () => {
    expect(
      checkCommandAllowlist('npm run lint -- src/a.ts', [wf('npm run lint')]).allowed,
    ).toBe(true);
  });

  it('reads the nearest package.json, starting in the CI working directory', () => {
    const cwd = createPackageRepo(scripts({ build: 'tsc' }), ['frontend/src/a.ts', 'frontend/package.json']);
    writeFileSync(join(cwd, 'frontend', 'package.json'), scripts({ build: 'vite build' }), 'utf8');
    const inFrontend: VerifyWorkflowCommand = { ...wf('npm run build'), workingDirectory: 'frontend' };
    // frontend/package.json wins over the root one
    expect(allowed('npm run build -- src/a.ts', [inFrontend], cwd)).toBe(true);

    // without a package.json in frontend/, the root one applies
    rmSync(join(cwd, 'frontend', 'package.json'));
    expect(allowed('npm run build -- src/a.ts', [inFrontend], cwd)).toBe(false);
  });
});

describe('[F5] test-name filter flags are refused unless the CI command has them', () => {
  const WORKFLOWS = [
    wf('npx vitest run'),
    wf('npx jest'),
    wf('pytest'),
    wf('python -m pytest'),
    wf('npx mocha'),
    wf('npm test'),
    wf('node --test'),
  ];

  it.each([
    'npx vitest run -t xyzzynomatch',
    'npx vitest run --testNamePattern xyzzynomatch',
    'npx vitest run --testNamePattern=xyzzynomatch',
    'npx vitest run --test-name-pattern xyzzynomatch',
    'npx vitest run -t xyzzynomatch tests/a.test.js',
    'npx jest -t xyzzynomatch',
    'npx jest --testNamePattern=xyzzynomatch',
    'pytest -k xyzzynomatch',
    'pytest tests/test_a.py -k xyzzynomatch',
    'python -m pytest -k xyzzynomatch',
    'npx mocha --grep xyzzynomatch',
    'npx mocha --grep=xyzzynomatch',
    'npx mocha -g xyzzynomatch',
    'npx mocha --fgrep xyzzynomatch',
    'npx mocha -f xyzzynomatch',
    'npx mocha -f json', // mocha's -f is --fgrep, not a formatter
    'npm test -- -t xyzzynomatch',
    'node --test --test-name-pattern=xyzzynomatch',
  ])('refuses %s', (candidate) => {
    const cwd = createRepo(['tests/a.test.js', 'tests/test_a.py']);
    const decision = checkCommandAllowlist(candidate, WORKFLOWS, { cwd });
    expect(decision.allowed).toBe(false);
  });

  it('explains that a filter can run zero tests and still pass', () => {
    const cwd = createRepo([]);
    const decision = checkCommandAllowlist('npx vitest run -t xyzzynomatch', WORKFLOWS, {
      cwd,
    });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.reason).toMatch(/filter/i);
    }
  });

  it('allows the same flag and value when it appears in the CI baseline command', () => {
    const cwd = createRepo(['tests/a.test.js', 'tests/test_a.py']);
    expect(
      allowed('pytest -k "not slow" tests/test_a.py', [wf('pytest -k "not slow"')], cwd),
    ).toBe(true);
    expect(
      allowed('pytest -k "not slow"', [wf('pytest -k "not slow"')], cwd),
    ).toBe(true);
    expect(
      allowed('npx mocha --grep=unit tests/a.test.js', [wf('npx mocha --grep=unit')], cwd),
    ).toBe(true);
    expect(
      allowed('npx vitest run -t login tests/a.test.js', [wf('npx vitest run -t login')], cwd),
    ).toBe(true);
  });

  it('still refuses a different filter value than the CI command', () => {
    const cwd = createRepo(['tests/test_a.py']);
    expect(
      allowed('pytest -k other tests/test_a.py', [wf('pytest -k "not slow"')], cwd),
    ).toBe(false);
    expect(
      allowed('pytest -k "not slow" -k other', [wf('pytest -k "not slow"')], cwd),
    ).toBe(false);
  });

  it('does not touch the pytest marker flag or unrelated flags', () => {
    const cwd = createRepo(['tests/test_a.py']);
    expect(allowed('pytest -m unit tests/test_a.py', WORKFLOWS, cwd)).toBe(true);
    expect(allowed('pytest --verbose tests/test_a.py', WORKFLOWS, cwd)).toBe(true);
  });
});

describe('[R1] vitest/jest positionals must look like test targets even without --passWithNoTests', () => {
  // `passWithNoTests: true` in vitest.config.*, jest.config.* or package.json "jest" makes a
  // filter that matches no test file exit 0, exactly like the CLI flag, and Preflight cannot
  // see that setting from the CI command.
  const FILES = ['src/env.ts', 'src/util.test.ts', 'tests/a.test.js', 'test/cli.test.ts'];
  const WORKFLOWS = [wf('npx vitest run'), wf('npx vitest'), wf('npx jest'), wf('jest --ci')];

  it.each([
    'npx vitest run src/env.ts',
    'npx vitest src/env.ts',
    'npx jest src/env.ts',
    'jest --ci src/env.ts',
    'npx vitest run src',
    'npx jest --testPathPattern src/env.ts',
    'npx jest --testPathPattern=src/env.ts',
  ])('refuses %s', (candidate) => {
    const cwd = createRepo(FILES);
    const decision = checkCommandAllowlist(candidate, WORKFLOWS, { cwd });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.reason).toMatch(/test/i);
    }
  });

  it.each([
    'npx vitest run src/util.test.ts',
    'npx vitest run tests/a.test.js',
    'npx vitest run test',
    'npx vitest test/cli.test.ts',
    'npx jest test/cli.test.ts',
    'jest --ci tests/a.test.js',
    'npx jest --testPathPattern test/cli.test.ts',
  ])('still allows %s', (candidate) => {
    const cwd = createRepo(FILES);
    expect(allowed(candidate, WORKFLOWS, cwd)).toBe(true);
  });

  it('applies without a cwd too (static bench scoring)', () => {
    expect(checkCommandAllowlist('npx vitest run src/env.ts', WORKFLOWS).allowed).toBe(false);
    expect(checkCommandAllowlist('npx vitest run src/env.test.ts', WORKFLOWS).allowed).toBe(true);
  });

  it('exempts modes whose positionals are source files (vitest related, jest --findRelatedTests)', () => {
    const cwd = createRepo(FILES);
    expect(allowed('npx vitest related src/env.ts', [wf('npx vitest related')], cwd)).toBe(true);
    expect(allowed('npx jest --findRelatedTests src/env.ts', WORKFLOWS, cwd)).toBe(true);
    expect(
      allowed('npx jest --findRelatedTests src/env.ts', [wf('npx jest --findRelatedTests')], cwd),
    ).toBe(true);
  });

  it('refuses source positionals for a package script that runs vitest or jest', () => {
    const cwd = createPackageRepo(
      scripts({ unit: 'vitest run', specs: 'npm run unit', jst: 'jest --ci', lint: 'eslint .' }),
      FILES,
    );
    const baselines = [wf('npm run unit'), wf('npm run specs'), wf('npm run jst'), wf('npm run lint')];
    for (const candidate of [
      'npm run unit -- src/env.ts',
      'npm run specs -- src/env.ts',
      'npm run jst -- src/env.ts',
    ]) {
      expect(allowed(candidate, baselines, cwd), candidate).toBe(false);
    }
    expect(allowed('npm run unit -- src/util.test.ts', baselines, cwd)).toBe(true);
    expect(allowed('npm run jst -- tests/a.test.js', baselines, cwd)).toBe(true);
    expect(allowed('npm run lint -- src/env.ts', baselines, cwd)).toBe(true);
  });
});

describe('[D1] release, deploy and privileged commands are refused even when CI runs them', () => {
  const REFUSED = [
    'npm publish',
    'npm publish --access public',
    'pnpm publish -r --no-git-checks',
    'yarn publish',
    'bun publish',
    'npm stage publish',
    'yarn npm publish',
    'npm --workspace pkg publish',
    'npm dist-tag add pkg@1.0.0 latest',
    'npm unpublish pkg@1.0.0',
    'npm deprecate pkg@1 "old"',
    'git push',
    'git push origin main --tags',
    'git tag v1.0.0',
    'gh release create v1.0.0',
    'gh pr merge 12 --squash',
    'gh workflow run release.yml',
    'docker push ghcr.io/o/r:latest',
    'docker login ghcr.io',
    'twine upload dist/x.whl',
    'python -m twine upload dist/x.whl',
    'uvx twine upload dist/x.whl',
    'cargo publish',
    'vsce publish',
    'npx vsce publish',
    'npx @vscode/vsce publish',
    'ovsx publish',
    'npx semantic-release',
    'semantic-release',
    'npx changeset publish',
    'pnpm changeset publish',
    'sudo apt-get install -y jq',
    'sudo npm test',
    'npm run release',
    'npm run-script deploy',
    'npm run release:minor',
    'npm run deploy:prod',
    'npm run publish',
    'pnpm release',
    'pnpm run deploy',
    'yarn release',
    'yarn deploy:staging',
    'bun run publish',
    'make release',
    'poetry publish --build',
    'uv publish',
    'npx jsr publish',
    'deno publish',
    'npx pkg-pr-new publish',
    'docker buildx build --push .',
  ];

  it.each(REFUSED)('refuses %s even when the CI workflow runs it verbatim', (command) => {
    const decision = checkCommandAllowlist(command, [wf(command), wf('npm test')]);
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.reason).toMatch(/never runs/i);
    }
  });

  it.each([
    'npm test',
    'npm run lint',
    'npm run build',
    'pnpm test',
    'npx vitest run',
    'git diff --exit-code',
    'npm run test:release-notes',
    'npx vitest run test/release.test.ts',
    'pytest tests/test_publish.py',
    'npx changeset status',
    'cargo test',
    'docker build .',
  ])('still allows %s', (command) => {
    const cwd = createRepo(['test/release.test.ts', 'tests/test_publish.py']);
    expect(allowed(command, [wf(command), wf('npx vitest run'), wf('pytest')], cwd)).toBe(true);
  });
});
