import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildBudgetedContext,
  collectGitDiff,
  DEFAULT_MAX_INPUT_TOKENS,
  estimateTokens,
  extractPythonImports,
  findAffectedTestsAndNeighbors,
  gatherContext,
  GatherGitError,
  loadWorkflowCommands,
  parseChangedFilesFromDiff,
  parseWorkflowYaml,
  readFileContentSafe,
  resolveBaseRef,
  splitShellCommands,
  type BudgetContextParts,
  type GitExecFn,
} from '../src/gather/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const tempDirs: string[] = [];

function createTempDir(prefix = 'preflight-gather-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRepoFile(root: string, relPath: string, content: string): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('workflow YAML parser & loader', () => {
  it('parses single-line, quoted, and multiline block scalar run commands with working-directory inheritance', () => {
    const yaml = [
      'name: Full CI',
      'defaults:',
      '  run:',
      '    working-directory: packages/default',
      '',
      'jobs:',
      '  js-checks:',
      '    runs-on: ubuntu-latest',
      '    defaults:',
      '      run:',
      '        working-directory: packages/web',
      '    strategy:',
      '      matrix:',
      '        working-directory: should-be-ignored',
      '    steps:',
      '      - name: Checkout',
      '        uses: actions/checkout@v4',
      '        with:',
      '          name: ignored-with-name',
      '          run: echo should-not-appear',
      '      - name: Single line',
      '        run: npm run lint # trailing comment',
      '      - name: Quoted hash preserved',
      '        run: \'pytest -k "test_a#1"\'',
      '      - run: |',
      '          # Run typecheck and tests',
      '          npm run typecheck',
      '',
      '          npx vitest run \\',
      '            test/unit \\',
      '            --reporter=verbose',
      '        name: Multiline block',
      '        working-directory: packages/core',
      '      - name: Folded scalar',
      '        run: >-',
      '          npx eslint',
      '          src',
      '  py-checks:',
      '    working-directory: services/api',
      '    steps:',
      '    - name: Compact list',
      '      run: |-',
      '        # Python checks',
      '        ruff check .',
      '        pytest tests',
    ].join('\n');

    const commands = parseWorkflowYaml('.github/workflows/full.yml', yaml);

    expect(commands).toEqual([
      {
        file: '.github/workflows/full.yml',
        job: 'js-checks',
        stepName: 'Single line',
        command: 'npm run lint',
        workingDirectory: 'packages/web',
      },
      {
        file: '.github/workflows/full.yml',
        job: 'js-checks',
        stepName: 'Quoted hash preserved',
        command: 'pytest -k "test_a#1"',
        workingDirectory: 'packages/web',
      },
      {
        file: '.github/workflows/full.yml',
        job: 'js-checks',
        stepName: 'Multiline block',
        command: 'npm run typecheck',
        workingDirectory: 'packages/core',
      },
      {
        file: '.github/workflows/full.yml',
        job: 'js-checks',
        stepName: 'Multiline block',
        command: 'npx vitest run test/unit --reporter=verbose',
        workingDirectory: 'packages/core',
      },
      {
        file: '.github/workflows/full.yml',
        job: 'js-checks',
        stepName: 'Folded scalar',
        command: 'npx eslint src',
        workingDirectory: 'packages/web',
      },
      {
        file: '.github/workflows/full.yml',
        job: 'py-checks',
        stepName: 'Compact list',
        command: 'ruff check .',
        workingDirectory: 'services/api',
      },
      {
        file: '.github/workflows/full.yml',
        job: 'py-checks',
        stepName: 'Compact list',
        command: 'pytest tests',
        workingDirectory: 'services/api',
      },
    ]);
  });

  it('splits shell commands skipping comments and joining line continuations', () => {
    const script = [
      '# header comment',
      '  ',
      'npm run lint',
      'pytest \\',
      '  tests/test_a.py \\',
      '  -q',
      '# mid comment \\',
      'echo done',
    ].join('\n');

    expect(splitShellCommands(script)).toEqual([
      'npm run lint',
      'pytest tests/test_a.py -q',
      'echo done',
    ]);
  });

  it('returns an empty array when .github/workflows directory is missing', () => {
    const dir = createTempDir();
    expect(loadWorkflowCommands(dir)).toEqual([]);
  });

  it('loads both .yml and .yaml files in deterministic order', () => {
    const dir = createTempDir();
    writeRepoFile(
      dir,
      '.github/workflows/b-lint.yaml',
      ['jobs:', '  lint:', '    steps:', '      - run: npm run lint'].join('\n'),
    );
    writeRepoFile(
      dir,
      '.github/workflows/a-test.yml',
      ['jobs:', '  test:', '    steps:', '      - run: npm test'].join('\n'),
    );
    writeRepoFile(dir, '.github/workflows/README.md', '# ignored');

    const commands = loadWorkflowCommands(dir);
    expect(commands).toEqual([
      { file: '.github/workflows/a-test.yml', job: 'test', command: 'npm test' },
      { file: '.github/workflows/b-lint.yaml', job: 'lint', command: 'npm run lint' },
    ]);
  });

  it('parses the real Preflight .github/workflows/ci.yml cleanly', () => {
    const commands = loadWorkflowCommands(REPO_ROOT);
    const ciCommands = commands.filter((cmd) => cmd.file === '.github/workflows/ci.yml');

    expect(ciCommands).toEqual([
      {
        file: '.github/workflows/ci.yml',
        job: 'verify',
        stepName: 'Install dependencies',
        command: 'npm ci',
      },
      {
        file: '.github/workflows/ci.yml',
        job: 'verify',
        stepName: 'Lint',
        command: 'npm run lint',
      },
      {
        file: '.github/workflows/ci.yml',
        job: 'verify',
        stepName: 'Typecheck',
        command: 'npm run typecheck',
      },
      {
        file: '.github/workflows/ci.yml',
        job: 'verify',
        stepName: 'Build',
        command: 'npm run build',
      },
      {
        file: '.github/workflows/ci.yml',
        job: 'verify',
        stepName: 'Test',
        command: 'npm test',
      },
    ]);
  });

  it('skips steps with non-POSIX step or job default shells while keeping unset and POSIX shells', () => {
    const yaml = [
      'name: Shell Filtering',
      'jobs:',
      '  mixed:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Unset shell',
      '        run: npm run lint',
      '      - name: Bash shell',
      '        shell: bash',
      '        run: npm test',
      '      - name: Sh shell',
      '        shell: sh',
      '        run: npm run build',
      '      - name: Custom bash template',
      '        shell: bash -e {0}',
      '        run: npm run typecheck',
      '      - name: Python shell',
      '        shell: python',
      '        run: print("skip python")',
      '      - name: Pwsh shell',
      '        shell: pwsh',
      '        run: Write-Host "skip pwsh"',
      '      - name: Cmd shell',
      '        shell: cmd',
      '        run: dir /b',
      '      - name: PowerShell shell',
      '        shell: powershell',
      '        run: Get-ChildItem',
      '      - name: Late shell key',
      '        run: print("skip late python")',
      '        shell: python',
      '  python-default:',
      '    runs-on: ubuntu-latest',
      '    defaults:',
      '      run:',
      '        shell: python',
      '    steps:',
      '      - name: Inherited python',
      '        run: import sys; sys.exit(0)',
      '      - name: Override back to bash',
      '        shell: bash',
      '        run: pytest -q',
      '  after-python-default:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Unset after job default',
      '        run: npm run check',
    ].join('\n');

    const commands = parseWorkflowYaml('.github/workflows/shells.yml', yaml);

    expect(commands).toEqual([
      {
        file: '.github/workflows/shells.yml',
        job: 'mixed',
        stepName: 'Unset shell',
        command: 'npm run lint',
      },
      {
        file: '.github/workflows/shells.yml',
        job: 'mixed',
        stepName: 'Bash shell',
        command: 'npm test',
      },
      {
        file: '.github/workflows/shells.yml',
        job: 'mixed',
        stepName: 'Sh shell',
        command: 'npm run build',
      },
      {
        file: '.github/workflows/shells.yml',
        job: 'mixed',
        stepName: 'Custom bash template',
        command: 'npm run typecheck',
      },
      {
        file: '.github/workflows/shells.yml',
        job: 'python-default',
        stepName: 'Override back to bash',
        command: 'pytest -q',
      },
      {
        file: '.github/workflows/shells.yml',
        job: 'after-python-default',
        stepName: 'Unset after job default',
        command: 'npm run check',
      },
    ]);
  });

  it('skips steps inheriting a non-POSIX workflow defaults.run.shell unless overridden to a POSIX shell', () => {
    const yaml = [
      'name: Workflow Default Shell',
      'defaults:',
      '  run:',
      '    shell: pwsh',
      '    working-directory: packages/app',
      '',
      'jobs:',
      '  inherited-pwsh:',
      '    runs-on: windows-latest',
      '    steps:',
      '      - name: Inherits workflow pwsh',
      '        run: Write-Output "skip"',
      '      - name: Overrides workflow pwsh with bash template',
      '        shell: bash -e {0}',
      '        run: npm test',
      '  job-sh-override:',
      '    runs-on: ubuntu-latest',
      '    defaults:',
      '      run:',
      '        shell: sh',
      '    steps:',
      '      - name: Uses job sh default',
      '        run: npm run lint',
      '      - name: Overrides job sh with cmd',
      '        shell: cmd',
      '        run: echo skip-cmd',
    ].join('\n');

    const commands = parseWorkflowYaml('.github/workflows/default-shell.yml', yaml);

    expect(commands).toEqual([
      {
        file: '.github/workflows/default-shell.yml',
        job: 'inherited-pwsh',
        stepName: 'Overrides workflow pwsh with bash template',
        command: 'npm test',
        workingDirectory: 'packages/app',
      },
      {
        file: '.github/workflows/default-shell.yml',
        job: 'job-sh-override',
        stepName: 'Uses job sh default',
        command: 'npm run lint',
        workingDirectory: 'packages/app',
      },
    ]);
  });

  it('keeps block scalars indented past the run key when - run: | appears directly on the sequence dash line', () => {
    const yaml = [
      'name: Dash Run Block',
      'jobs:',
      '  verify:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: |',
      '          npm test',
      '          npm run lint',
      '      - name: Next step',
      '        run: npm run build',
      '  compact:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '    - run: |-',
      '        # run unit tests',
      '        npx vitest run \\',
      '          test/gather.test.ts',
      '    - run: >',
      '        npx eslint',
      '        src',
      '    - run: |',
      '        npm run typecheck',
      '      name: Four-space with sibling',
    ].join('\n');

    const commands = parseWorkflowYaml('.github/workflows/dash-run.yml', yaml);

    expect(commands).toEqual([
      {
        file: '.github/workflows/dash-run.yml',
        job: 'verify',
        command: 'npm test',
      },
      {
        file: '.github/workflows/dash-run.yml',
        job: 'verify',
        command: 'npm run lint',
      },
      {
        file: '.github/workflows/dash-run.yml',
        job: 'verify',
        stepName: 'Next step',
        command: 'npm run build',
      },
      {
        file: '.github/workflows/dash-run.yml',
        job: 'compact',
        command: 'npx vitest run test/gather.test.ts',
      },
      {
        file: '.github/workflows/dash-run.yml',
        job: 'compact',
        command: 'npx eslint src',
      },
      {
        file: '.github/workflows/dash-run.yml',
        job: 'compact',
        stepName: 'Four-space with sibling',
        command: 'npm run typecheck',
      },
    ]);
  });

  it('fails closed on a block scalar whose content is not indented past the run key', () => {
    // The old line parser accepted these (it measured the indent from the dash). They are
    // not valid YAML: the content lines sit at the `run` key column, so js-yaml rejects the
    // whole document and no command may be derived from it.
    const yaml = [
      'name: Two-Space Dash Run Block',
      'jobs:',
      '  verify:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: |',
      '        npm test',
      '        npm run lint',
      '      - name: Next step',
      '        run: npm run build',
    ].join('\n');
    expect(parseWorkflowYaml('.github/workflows/dash-run.yml', yaml)).toEqual([]);

    const compact = [
      'jobs:',
      '  compact:',
      '    steps:',
      '    - run: |-',
      '      npx vitest run',
    ].join('\n');
    expect(parseWorkflowYaml('.github/workflows/dash-run.yml', compact)).toEqual([]);
  });
});

describe('static import graph (JS/TS & Python)', () => {
  it('discovers direct and transitive affected tests and 1-hop neighbors in a JS/TS repo', () => {
    const dir = createTempDir();

    writeRepoFile(dir, 'src/util.ts', 'export const scale = (n: number) => n * 2;\n');
    writeRepoFile(
      dir,
      'src/core.ts',
      [
        "import { scale } from './util.js';",
        'export const compute = (x: number) => scale(x) + 1;',
      ].join('\n'),
    );
    writeRepoFile(
      dir,
      'src/service.ts',
      [
        "import { compute } from './core.js';",
        'export const runService = (n: number) => compute(n);',
      ].join('\n'),
    );
    writeRepoFile(
      dir,
      'src/handler.ts',
      [
        "import { runService } from './service';",
        'export const handle = (n: number) => runService(n);',
      ].join('\n'),
    );
    writeRepoFile(dir, 'src/barrel/index.ts', "export * from '../core.js';\n");
    writeRepoFile(dir, 'src/cjs-user.cjs', "const core = require('./core');\nmodule.exports = core;\n");
    writeRepoFile(
      dir,
      'src/dyn-user.ts',
      "export async function loadCore() { return import('./core.js'); }\n",
    );
    writeRepoFile(dir, 'src/unrelated.ts', 'export const noop = () => undefined;\n');
    writeRepoFile(
      dir,
      'test/handler.test.ts',
      [
        "import { handle } from '../src/handler.js';",
        'export const ok = handle(2);',
      ].join('\n'),
    );
    writeRepoFile(
      dir,
      'src/consumer.spec.ts',
      [
        "import { compute } from './barrel';",
        'export const ok = compute(3);',
      ].join('\n'),
    );
    writeRepoFile(
      dir,
      'test/unrelated.test.ts',
      [
        "// import { compute } from '../src/core.js';",
        "import { noop } from '../src/unrelated.js';",
        'export const ok = noop();',
      ].join('\n'),
    );

    // Ignored directories should never appear
    writeRepoFile(
      dir,
      'node_modules/pkg/index.test.ts',
      "import { compute } from '../../src/core.js';\nexport const x = compute(1);\n",
    );
    writeRepoFile(
      dir,
      'dist/core.test.js',
      "import { compute } from '../src/core.js';\nexport const x = compute(1);\n",
    );
    writeRepoFile(
      dir,
      'bench/cases/sample.test.ts',
      "import { compute } from '../../src/core.js';\nexport const x = compute(1);\n",
    );

    const { affectedTests, neighborContents } = findAffectedTestsAndNeighbors(dir, [
      'src/core.ts',
    ]);

    expect(affectedTests.map((t) => t.path)).toEqual([
      'src/consumer.spec.ts',
      'test/handler.test.ts',
    ]);
    expect(neighborContents.map((n) => n.path)).toEqual([
      'src/barrel/index.ts',
      'src/cjs-user.cjs',
      'src/dyn-user.ts',
      'src/service.ts',
      'src/util.ts',
    ]);
  });

  it('includes directly changed test files in affectedTests', () => {
    const dir = createTempDir();
    writeRepoFile(dir, 'test/direct.test.ts', 'export const direct = true;\n');

    const { affectedTests, neighborContents } = findAffectedTestsAndNeighbors(dir, [
      'test/direct.test.ts',
    ]);

    expect(affectedTests.map((t) => t.path)).toEqual(['test/direct.test.ts']);
    expect(neighborContents).toEqual([]);
  });

  it('discovers direct and transitive affected tests and 1-hop neighbors in a Python src-layout repo', () => {
    const dir = createTempDir();

    writeRepoFile(dir, 'src/myapp/__init__.py', '');
    writeRepoFile(dir, 'src/myapp/helpers.py', 'def clamp(x):\n    return max(0, x)\n');
    writeRepoFile(
      dir,
      'src/myapp/math_ops.py',
      'from .helpers import clamp\n\ndef add(a, b):\n    return clamp(a + b)\n',
    );
    writeRepoFile(
      dir,
      'src/myapp/calculator.py',
      [
        'from .math_ops import (',
        '    add,',
        ')',
        'def calc(a, b):',
        '    return add(a, b)',
      ].join('\n'),
    );
    writeRepoFile(
      dir,
      'src/myapp/api.py',
      'from myapp.calculator import calc\n\ndef handle():\n    return calc(1, 2)\n',
    );
    writeRepoFile(
      dir,
      'tests/calculator_test.py',
      'import myapp.calculator\n\ndef test_calc():\n    assert myapp.calculator.calc(1, 2) == 3\n',
    );
    writeRepoFile(
      dir,
      'tests/test_api.py',
      'from myapp.api import handle\n\ndef test_api():\n    assert handle() == 3\n',
    );
    writeRepoFile(
      dir,
      'tests/test_unrelated.py',
      '# from myapp.math_ops import add\nimport os\n\ndef test_ok():\n    assert os is not None\n',
    );
    writeRepoFile(
      dir,
      '.venv/lib/test_ignored.py',
      'from myapp.math_ops import add\n',
    );
    writeRepoFile(
      dir,
      '__pycache__/test_cached.py',
      'from myapp.math_ops import add\n',
    );

    const { affectedTests, neighborContents } = findAffectedTestsAndNeighbors(dir, [
      'src/myapp/math_ops.py',
    ]);

    expect(affectedTests.map((t) => t.path)).toEqual([
      'tests/calculator_test.py',
      'tests/test_api.py',
    ]);
    expect(neighborContents.map((n) => n.path)).toEqual([
      'src/myapp/calculator.py',
      'src/myapp/helpers.py',
    ]);
  });

  it('ignores fake imports and unbalanced parens inside assigned, prefixed, and call-argument multiline triple-quoted Python strings', () => {
    const source = [
      'from textwrap import dedent',
      '',
      'TEMPLATE = """',
      'Section (1: intro',
      'import fake_assigned',
      'from .fake_mod import fake_fn',
      '"""',
      '',
      'RAW_DOC = r"""',
      'Section (2: raw',
      'import fake_raw',
      'from fake_raw_mod import fake_raw_fn',
      '"""',
      '',
      "MSG = f'''",
      'Section (3: formatted',
      'import fake_fstring',
      'from fake_fmod import fake_ffn',
      "'''",
      '',
      'HELP = dedent("""',
      '    Section (4: call arg',
      '    import fake_dedent',
      '    from fake_dedent_mod import fake_dedent_fn',
      '""")',
      '',
      'from .real_mod import real_fn',
      'import real_pkg',
    ].join('\n');

    expect(extractPythonImports(source)).toEqual([
      { kind: 'from', dots: 0, module: 'textwrap', names: ['dedent'] },
      { kind: 'from', dots: 1, module: 'real_mod', names: ['real_fn'] },
      { kind: 'import', dots: 0, module: 'real_pkg', names: [] },
    ]);
  });

  it('ignores fake imports inside triple-quoted Python strings without unbalanced parens and handles prefixed docstrings and escapes', () => {
    const source = [
      'r"""',
      'import fake_docstring',
      '"""',
      '',
      'TEXT = """',
      'import fake_no_paren',
      'from .fake_no_paren import nope',
      '"""',
      '',
      'CALL = dedent("""',
      '    import fake_call',
      '""")',
      '',
      'ESCAPED = """',
      'keep going \\"\\"\\"',
      'import fake_after_escaped',
      '"""',
      '',
      'TRAILING_BS = """',
      'import fake_trailing_bs',
      '\\\\"""',
      '',
      'INLINE = dedent("""inline (""")',
      '',
      'from .real_mod import real_fn',
      'import real_pkg',
    ].join('\n');

    expect(extractPythonImports(source)).toEqual([
      { kind: 'from', dots: 1, module: 'real_mod', names: ['real_fn'] },
      { kind: 'import', dots: 0, module: 'real_pkg', names: [] },
    ]);
  });
});

describe('token estimation & 5-tier context budgeting', () => {
  it('estimates tokens with Math.ceil(text.length / 4)', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('a')).toBe(1);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
  });

  it('drops lowest-priority tiers strictly in order 5 -> 4 -> 3 -> 2 -> 1 and always obeys maxInputTokens', () => {
    const parts: BudgetContextParts = {
      baseRef: 'main',
      diff: `diff --git a/src/a.ts b/src/a.ts\n+DIFF_SENTINEL ${'d'.repeat(600)}`,
      changedFiles: ['src/a.ts'],
      workflowCommands: Array.from({ length: 8 }, (_, idx) => ({
        file: '.github/workflows/ci.yml',
        job: 'verify',
        stepName: `Step ${idx + 1}`,
        command: `npm run check-${idx + 1} --flag=CI_CMD_SENTINEL_${idx + 1}`,
      })),
      affectedTests: [
        { path: 'test/a.test.ts', content: `TEST_SENTINEL\n${'t'.repeat(1600)}` },
      ],
      changedFileContents: [
        { path: 'src/a.ts', content: `CHANGED_SENTINEL\n${'c'.repeat(1600)}` },
      ],
      neighborContents: [
        { path: 'src/neighbor.ts', content: `NEIGHBOR_SENTINEL\n${'n'.repeat(1600)}` },
      ],
    };

    const full = buildBudgetedContext(parts, DEFAULT_MAX_INPUT_TOKENS);
    expect(full.truncatedSections).toEqual([]);
    expect(full.estimatedTokens).toBeLessThanOrEqual(DEFAULT_MAX_INPUT_TOKENS);
    expect(full.budgetedContext).toContain('DIFF_SENTINEL');
    expect(full.budgetedContext).toContain('CI_CMD_SENTINEL_1');
    expect(full.budgetedContext).toContain('TEST_SENTINEL');
    expect(full.budgetedContext).toContain('CHANGED_SENTINEL');
    expect(full.budgetedContext).toContain('NEIGHBOR_SENTINEL');

    const idxTier2 = full.budgetedContext.indexOf('\n\n## CI Workflow Commands');
    const idxTier3 = full.budgetedContext.indexOf('\n\n## Affected Tests');
    const idxTier4 = full.budgetedContext.indexOf('\n\n## Changed Files');
    const idxTier5 = full.budgetedContext.indexOf('\n\n## Neighbor Files');

    expect(idxTier2).toBeGreaterThan(0);
    expect(idxTier3).toBeGreaterThan(idxTier2);
    expect(idxTier4).toBeGreaterThan(idxTier3);
    expect(idxTier5).toBeGreaterThan(idxTier4);

    // Budget leaving room for tiers 1..4 only -> drops tier 5 (neighbors)
    const budget1to4 = Math.ceil(idxTier5 / 4) + 2;
    const res1to4 = buildBudgetedContext(parts, budget1to4);
    expect(res1to4.estimatedTokens).toBeLessThanOrEqual(budget1to4);
    expect(res1to4.truncatedSections).toEqual(['neighbors']);
    expect(res1to4.budgetedContext).toContain('DIFF_SENTINEL');
    expect(res1to4.budgetedContext).toContain('CI_CMD_SENTINEL_1');
    expect(res1to4.budgetedContext).toContain('TEST_SENTINEL');
    expect(res1to4.budgetedContext).toContain('CHANGED_SENTINEL');
    expect(res1to4.budgetedContext).not.toContain('NEIGHBOR_SENTINEL');

    // Budget leaving room for tiers 1..3 only -> drops tiers 5 & 4
    const budget1to3 = Math.ceil(idxTier4 / 4) + 2;
    const res1to3 = buildBudgetedContext(parts, budget1to3);
    expect(res1to3.estimatedTokens).toBeLessThanOrEqual(budget1to3);
    expect(res1to3.truncatedSections).toEqual(['neighbors', 'changed_files']);
    expect(res1to3.budgetedContext).toContain('DIFF_SENTINEL');
    expect(res1to3.budgetedContext).toContain('CI_CMD_SENTINEL_1');
    expect(res1to3.budgetedContext).toContain('TEST_SENTINEL');
    expect(res1to3.budgetedContext).not.toContain('CHANGED_SENTINEL');
    expect(res1to3.budgetedContext).not.toContain('NEIGHBOR_SENTINEL');

    // Budget leaving room for tiers 1..2 only -> drops tiers 5, 4, 3
    const budget1to2 = Math.ceil(idxTier3 / 4) + 2;
    const res1to2 = buildBudgetedContext(parts, budget1to2);
    expect(res1to2.estimatedTokens).toBeLessThanOrEqual(budget1to2);
    expect(res1to2.truncatedSections).toEqual([
      'neighbors',
      'changed_files',
      'affected_tests',
    ]);
    expect(res1to2.budgetedContext).toContain('DIFF_SENTINEL');
    expect(res1to2.budgetedContext).toContain('CI_CMD_SENTINEL_1');
    expect(res1to2.budgetedContext).not.toContain('TEST_SENTINEL');

    // Budget leaving room for tier 1 only -> drops tiers 5, 4, 3, 2
    const budget1Only = Math.ceil(idxTier2 / 4) + 2;
    const res1Only = buildBudgetedContext(parts, budget1Only);
    expect(res1Only.estimatedTokens).toBeLessThanOrEqual(budget1Only);
    expect(res1Only.truncatedSections).toEqual([
      'neighbors',
      'changed_files',
      'affected_tests',
      'ci_commands',
    ]);
    expect(res1Only.budgetedContext).toContain('DIFF_SENTINEL');
    expect(res1Only.budgetedContext).not.toContain('CI_CMD_SENTINEL_1');

    // Tiny budget -> truncates even tier 1 (git diff) and still respects maxInputTokens
    const tinyBudget = 40;
    const resTiny = buildBudgetedContext(parts, tinyBudget);
    expect(resTiny.estimatedTokens).toBeLessThanOrEqual(tinyBudget);
    expect(estimateTokens(resTiny.budgetedContext)).toBeLessThanOrEqual(tinyBudget);
    expect(resTiny.truncatedSections).toEqual([
      'neighbors',
      'changed_files',
      'affected_tests',
      'ci_commands',
      'git_diff',
    ]);
  });

  it('caps recentCiLog cleanly (retaining tail) and enforces default 20K budget on huge inputs', () => {
    const hugeParts: BudgetContextParts = {
      baseRef: 'main',
      diff: `diff --git a/src/big.ts b/src/big.ts\n+${'x'.repeat(20_000)}`,
      changedFiles: ['src/big.ts'],
      workflowCommands: [
        { file: '.github/workflows/ci.yml', job: 'verify', command: 'npm test' },
      ],
      affectedTests: [
        { path: 'test/big.test.ts', content: 'y'.repeat(40_000) },
      ],
      changedFileContents: [
        { path: 'src/big.ts', content: 'z'.repeat(40_000) },
      ],
      neighborContents: [
        { path: 'src/dep.ts', content: 'w'.repeat(40_000) },
      ],
      recentCiLog: `${'setup noise\n'.repeat(1200)}FAIL test/big.test.ts: AssertionError: expected 1 to be 2`,
    };

    const result = buildBudgetedContext(hugeParts);
    expect(result.estimatedTokens).toBeLessThanOrEqual(DEFAULT_MAX_INPUT_TOKENS);
    expect(estimateTokens(result.budgetedContext)).toBeLessThanOrEqual(
      DEFAULT_MAX_INPUT_TOKENS,
    );
    expect(result.budgetedContext).toContain('FAIL test/big.test.ts: AssertionError');
    expect(result.truncatedSections).toContain('recent_ci_log');
    expect(result.truncatedSections).toContain('neighbors');
  });
});

describe('git diff collection & gatherContext', () => {
  it('auto-detects baseRef fallback order and validates explicit baseRef with mocked gitExec', () => {
    const calls: string[][] = [];
    const mockGit: GitExecFn = (args) => {
      calls.push(args);
      if (args[0] === 'rev-parse' && args[2] === 'master') {
        return 'deadbeef\n';
      }
      throw new Error(`unknown ref: ${args[2] ?? ''}`);
    };

    const detected = resolveBaseRef('/repo', undefined, mockGit);
    expect(detected).toBe('master');
    expect(calls).toEqual([
      ['rev-parse', '--verify', 'origin/main'],
      ['rev-parse', '--verify', 'main'],
      ['rev-parse', '--verify', 'origin/master'],
      ['rev-parse', '--verify', 'master'],
    ]);

    expect(() => resolveBaseRef('/repo', 'bad-branch', mockGit)).toThrow(GatherGitError);
    expect(() => resolveBaseRef('/repo', '--exec=evil', mockGit)).toThrow(GatherGitError);
    expect(() => resolveBaseRef('/repo', '   ', mockGit)).toThrow(GatherGitError);
  });

  it('collects tracked diff and untracked files with mocked gitExec and deduplicates changedFiles', () => {
    const dir = createTempDir();
    writeRepoFile(dir, 'src/untracked.ts', 'export const added = 42;\n');

    const unifiedDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      'index 1111111..2222222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1 +1 @@',
      '-export const v = 1;',
      '+export const v = 2;',
    ].join('\n');

    const mockGit: GitExecFn = (args) => {
      if (args[0] === 'rev-parse' && args[2] === 'origin/main') {
        return 'abc123\n';
      }
      if (args[0] === 'diff' && args[1] === '--name-only') {
        return 'src/app.ts\n';
      }
      if (args[0] === 'diff' && args[1] === 'origin/main') {
        return unifiedDiff;
      }
      if (args[0] === 'ls-files') {
        return 'src/untracked.ts\nsrc/app.ts\n';
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    };

    const result = collectGitDiff({ cwd: dir, gitExec: mockGit });

    expect(result.baseRef).toBe('origin/main');
    expect(result.changedFiles).toEqual(['src/app.ts', 'src/untracked.ts']);
    expect(result.diff).toContain('+export const v = 2;');
    expect(result.diff).toContain('+++ b/src/untracked.ts');
    expect(result.diff).toContain('+export const added = 42;');
  });

  it('parses modified, added, renamed, and deleted paths from unified diffs', () => {
    const diff = [
      'diff --git a/src/mod.ts b/src/mod.ts',
      '--- a/src/mod.ts',
      '+++ b/src/mod.ts',
      'diff --git a/src/old.ts b/src/new.ts',
      'rename from src/old.ts',
      'rename to src/new.ts',
      'diff --git a/src/removed.ts b/src/removed.ts',
      'deleted file mode 100644',
      '--- a/src/removed.ts',
      '+++ /dev/null',
    ].join('\n');

    expect(parseChangedFilesFromDiff(diff)).toEqual([
      'src/mod.ts',
      'src/new.ts',
      'src/removed.ts',
    ]);
  });

  it('ignores ---/+++/rename to lines inside @@ hunk bodies and still parses subsequent diff --git blocks', () => {
    const singleBlockDiff = [
      'diff --git a/test/fixture.ts b/test/fixture.ts',
      'index 1111111..2222222 100644',
      '--- a/test/fixture.ts',
      '+++ b/test/fixture.ts',
      '@@ -1,4 +1,5 @@',
      ' const sample = `',
      '--- a/src/fake_old.ts',
      '+++ /dev/null',
      '+++ b/src/fake_new.ts',
      'rename to src/fake_renamed.ts',
      ' `;',
    ].join('\n');

    expect(parseChangedFilesFromDiff(singleBlockDiff)).toEqual(['test/fixture.ts']);

    const multiBlockDiff = [
      singleBlockDiff,
      '@@ -20,1 +21,1 @@',
      '-const oldVal = 1;',
      '+++ b/src/fake_second_hunk.ts',
      'diff --git a/src/real_next.ts b/src/real_next.ts',
      'index 3333333..4444444 100644',
      '--- a/src/real_next.ts',
      '+++ b/src/real_next.ts',
      '@@ -1 +1 @@',
      '-export const a = 1;',
      '+export const a = 2;',
      'diff --git a/src/old_name.ts b/src/real_renamed.ts',
      'similarity index 100%',
      'rename from src/old_name.ts',
      'rename to src/real_renamed.ts',
      'diff --git a/src/real_deleted.ts b/src/real_deleted.ts',
      'deleted file mode 100644',
      '--- a/src/real_deleted.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-export const gone = true;',
    ].join('\n');

    expect(parseChangedFilesFromDiff(multiBlockDiff)).toEqual([
      'test/fixture.ts',
      'src/real_next.ts',
      'src/real_renamed.ts',
      'src/real_deleted.ts',
    ]);
  });

  it('parses raw headerless diffs while ignoring diff-like lines inside @@ hunk bodies', () => {
    const rawSingleDiff = [
      '--- a/src/raw_only.ts',
      '+++ b/src/raw_only.ts',
      '@@ -1,3 +1,4 @@',
      ' const lines = [',
      '--- a/src/fake_raw_old.ts',
      '+++ /dev/null',
      '+++ b/src/fake_raw_new.ts',
      ' ];',
    ].join('\n');

    expect(parseChangedFilesFromDiff(rawSingleDiff)).toEqual(['src/raw_only.ts']);

    const rawMultiDiff = [
      '--- a/src/raw_first.ts',
      '+++ b/src/raw_first.ts',
      '@@ -1,2 +1,3 @@',
      ' const a = 1;',
      '--- a/src/fake_in_first.ts',
      '+++ /dev/null',
      '+++ b/src/fake_in_first_new.ts',
      '--- a/src/raw_second.ts',
      '+++ b/src/raw_second.ts',
      '@@ -1 +1 @@',
      '-export const b = 1;',
      '+export const b = 2;',
      '--- a/src/raw_deleted.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-export const c = 3;',
    ].join('\n');

    expect(parseChangedFilesFromDiff(rawMultiDiff)).toEqual([
      'src/raw_first.ts',
      'src/raw_second.ts',
      'src/raw_deleted.ts',
    ]);
  });

  it('gathers end-to-end context from a real temp git repository and rejects invalid --base', () => {
    const repoDir = createTempDir('preflight-real-git-');

    runGit(repoDir, ['init']);
    runGit(repoDir, ['checkout', '-B', 'main']);

    writeRepoFile(
      repoDir,
      '.github/workflows/ci.yml',
      [
        'name: CI',
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - name: Lint',
        '        run: npm run lint',
        '      - name: Unit Tests',
        '        run: npm test',
      ].join('\n'),
    );
    writeRepoFile(repoDir, 'src/math.ts', 'export const add = (a: number, b: number) => a + b;\n');
    writeRepoFile(
      repoDir,
      'src/service.ts',
      "import { add } from './math.js';\nexport const sumTwo = (n: number) => add(n, 2);\n",
    );
    writeRepoFile(
      repoDir,
      'test/math.test.ts',
      "import { sumTwo } from '../src/service.js';\nexport const check = sumTwo(3);\n",
    );

    runGit(repoDir, ['add', '.']);
    runGit(repoDir, [
      '-c',
      'user.name=Preflight Test',
      '-c',
      'user.email=preflight@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-m',
      'initial commit',
    ]);

    // Modify tracked file and add a new untracked file
    writeRepoFile(
      repoDir,
      'src/math.ts',
      'export const add = (a: number, b: number) => a + b + 1;\n',
    );
    writeRepoFile(repoDir, 'src/extra.ts', 'export const extra = true;\n');

    const gathered = gatherContext({ cwd: repoDir });

    expect(gathered.baseRef).toBe('main');
    expect(gathered.changedFiles).toEqual(['src/math.ts', 'src/extra.ts']);
    expect(gathered.diff).toContain('+export const add = (a: number, b: number) => a + b + 1;');
    expect(gathered.diff).toContain('+++ b/src/extra.ts');
    expect(gathered.diff).toContain('+export const extra = true;');
    expect(gathered.workflowCommands).toEqual([
      {
        file: '.github/workflows/ci.yml',
        job: 'test',
        stepName: 'Lint',
        command: 'npm run lint',
      },
      {
        file: '.github/workflows/ci.yml',
        job: 'test',
        stepName: 'Unit Tests',
        command: 'npm test',
      },
    ]);
    expect(gathered.affectedTests.map((t) => t.path)).toEqual(['test/math.test.ts']);
    expect(gathered.neighborContents.map((n) => n.path)).toEqual(['src/service.ts']);
    expect(gathered.changedFileContents.map((f) => f.path)).toEqual([
      'src/math.ts',
      'src/extra.ts',
    ]);
    expect(gathered.recentCiLog).toBeNull();
    expect(gathered.estimatedTokens).toBeGreaterThan(0);
    expect(gathered.estimatedTokens).toBeLessThanOrEqual(DEFAULT_MAX_INPUT_TOKENS);
    expect(gathered.truncatedSections).toEqual([]);
    expect(gathered.durationMs).toBeGreaterThanOrEqual(0);

    expect(() =>
      gatherContext({ cwd: repoDir, baseRef: 'nonexistent-base-branch-xyz' }),
    ).toThrow(GatherGitError);
  });

  it('[R1-M6] uses git merge-base so unrelated upstream commits on main do not pollute changedFiles or diff', () => {
    const repoDir = createTempDir('preflight-merge-base-');
    const gitCommit = (message: string): void => {
      runGit(repoDir, ['add', '.']);
      runGit(repoDir, [
        '-c',
        'user.name=Preflight Test',
        '-c',
        'user.email=preflight@example.com',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-m',
        message,
      ]);
    };

    runGit(repoDir, ['init']);
    runGit(repoDir, ['checkout', '-B', 'main']);
    writeRepoFile(repoDir, 'src/shared.ts', 'export const v = 1;\n');
    gitCommit('base commit on main');

    // Branch feature from base commit
    runGit(repoDir, ['checkout', '-b', 'feature']);
    writeRepoFile(repoDir, 'src/feature.ts', 'export const feature = true;\n');
    gitCommit('feature branch commit');

    // Advance main with an unrelated upstream commit
    runGit(repoDir, ['checkout', 'main']);
    writeRepoFile(
      repoDir,
      'src/upstream_only.ts',
      'export const upstreamOnly = "UPSTREAM_ONLY_SENTINEL";\n',
    );
    gitCommit('unrelated upstream commit on main');

    // Return to feature branch and also add unstaged + untracked edits
    runGit(repoDir, ['checkout', 'feature']);
    writeRepoFile(repoDir, 'src/shared.ts', 'export const v = 2;\n');
    writeRepoFile(repoDir, 'src/wip.ts', 'export const wip = true;\n');

    const gathered = gatherContext({ cwd: repoDir, baseRef: 'main' });

    expect(gathered.baseRef).toBe('main');
    expect(gathered.changedFiles).toContain('src/feature.ts');
    expect(gathered.changedFiles).toContain('src/shared.ts');
    expect(gathered.changedFiles).toContain('src/wip.ts');
    expect(gathered.changedFiles).not.toContain('src/upstream_only.ts');
    expect(gathered.diff).not.toContain('UPSTREAM_ONLY_SENTINEL');
    expect(gathered.diff).not.toContain('src/upstream_only.ts');
  });

  it('[R1-M6] parses --name-status output using mergeBase and falls back to baseRef if merge-base fails', () => {
    const dir = createTempDir('preflight-merge-base-mock-');
    const seenCalls: string[][] = [];
    const mergeBaseSha = '1234567890abcdef1234567890abcdef12345678';
    // Flags that keep `git diff` output independent of user git config ([C9]).
    const neutralFlags = [
      '--no-color',
      '--no-relative',
      '--no-ext-diff',
      '--no-textconv',
      '--src-prefix=a/',
      '--dst-prefix=b/',
    ];

    const mockWithMergeBase: GitExecFn = (args) => {
      seenCalls.push(args);
      if (args[0] === 'rev-parse') {
        return 'deadbeef\n';
      }
      if (args[0] === 'merge-base') {
        return `${mergeBaseSha}\n`;
      }
      if (args[0] === 'diff' && args[1] === '--name-status') {
        return 'M\tsrc/a.ts\nR100\tsrc/old.ts\tsrc/new.ts\n';
      }
      if (args[0] === 'diff') {
        return 'diff --git a/src/a.ts b/src/a.ts\n+const x = 1;\n';
      }
      if (args[0] === 'ls-files') {
        return '';
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    };

    const res = collectGitDiff({ cwd: dir, baseRef: 'main', gitExec: mockWithMergeBase });
    expect(res.baseRef).toBe('main');
    expect(res.changedFiles).toEqual(['src/a.ts', 'src/new.ts']);
    expect(seenCalls).toContainEqual(['merge-base', 'main', 'HEAD']);
    expect(seenCalls).toContainEqual(['diff', mergeBaseSha, ...neutralFlags, '--']);
    expect(seenCalls).toContainEqual([
      'diff',
      '--name-status',
      mergeBaseSha,
      ...neutralFlags,
      '--',
    ]);

    // Fallback to baseRef when merge-base throws
    const fallbackCalls: string[][] = [];
    const mockFallback: GitExecFn = (args) => {
      fallbackCalls.push(args);
      if (args[0] === 'rev-parse') {
        return 'deadbeef\n';
      }
      if (args[0] === 'merge-base') {
        throw new Error('fatal: Not a valid object name HEAD');
      }
      if (args[0] === 'diff' && args[1] === '--name-status') {
        return 'M\tsrc/fallback.ts\n';
      }
      if (args[0] === 'diff') {
        return '';
      }
      if (args[0] === 'ls-files') {
        return '';
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    };

    const fallbackRes = collectGitDiff({ cwd: dir, baseRef: 'main', gitExec: mockFallback });
    expect(fallbackRes.baseRef).toBe('main');
    expect(fallbackRes.changedFiles).toEqual(['src/fallback.ts']);
    expect(fallbackCalls).toContainEqual(['diff', 'main', ...neutralFlags, '--']);
    expect(fallbackCalls).toContainEqual(['diff', '--name-status', 'main', ...neutralFlags, '--']);
  });

  it('[R1-M4] skips symlinks escaping outside repo root in git diff synthesis and import graph', () => {
    const repoDir = createTempDir('preflight-symlink-repo-');
    const outsideDir = createTempDir('preflight-symlink-outside-');

    writeRepoFile(
      outsideDir,
      'secret.ts',
      'export const secret = "OUTSIDE_SECRET_SENTINEL";\n',
    );
    writeRepoFile(
      outsideDir,
      'outside.test.ts',
      "import { real } from '../real.js';\nexport const leaked = 'OUTSIDE_TEST_SENTINEL';\n",
    );

    runGit(repoDir, ['init']);
    runGit(repoDir, ['checkout', '-B', 'main']);
    writeRepoFile(repoDir, 'src/real.ts', 'export const real = 1;\n');
    writeRepoFile(
      repoDir,
      'test/real.test.ts',
      "import { real } from '../src/real.js';\nexport const ok = real;\n",
    );
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, [
      '-c',
      'user.name=Preflight Test',
      '-c',
      'user.email=preflight@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-m',
      'initial commit',
    ]);

    // Untracked escaping file symlink, escaping directory symlink, broken symlink, and valid internal symlink
    symlinkSync(join(outsideDir, 'secret.ts'), join(repoDir, 'src', 'escape_file.ts'));
    symlinkSync(outsideDir, join(repoDir, 'src', 'escape_dir'));
    symlinkSync(
      join(outsideDir, 'missing.ts'),
      join(repoDir, 'src', 'broken_link.ts'),
    );
    symlinkSync(join(repoDir, 'src', 'real.ts'), join(repoDir, 'src', 'internal_link.ts'));

    expect(readFileContentSafe(repoDir, 'src/escape_file.ts')).toBeNull();
    expect(readFileContentSafe(repoDir, 'src/escape_dir/secret.ts')).toBeNull();
    expect(readFileContentSafe(repoDir, 'src/broken_link.ts')).toBeNull();
    expect(readFileContentSafe(repoDir, 'src/internal_link.ts')).toContain(
      'export const real = 1;',
    );

    const diffResult = collectGitDiff({ cwd: repoDir });
    expect(diffResult.diff).not.toContain('OUTSIDE_SECRET_SENTINEL');
    expect(diffResult.diff).not.toContain('OUTSIDE_TEST_SENTINEL');

    const graph = findAffectedTestsAndNeighbors(repoDir, ['src/real.ts']);
    expect(graph.affectedTests.map((t) => t.path)).toEqual(['test/real.test.ts']);
    const allGraphText = [
      ...graph.affectedTests.map((f) => f.content),
      ...graph.neighborContents.map((f) => f.content),
    ].join('\n');
    expect(allGraphText).not.toContain('OUTSIDE_SECRET_SENTINEL');
    expect(allGraphText).not.toContain('OUTSIDE_TEST_SENTINEL');

    const gathered = gatherContext({ cwd: repoDir });
    expect(gathered.budgetedContext).not.toContain('OUTSIDE_SECRET_SENTINEL');
    expect(gathered.budgetedContext).not.toContain('OUTSIDE_TEST_SENTINEL');
  });
});
