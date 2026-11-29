import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseWorkflowYaml, splitShellCommands } from '../src/gather/index.js';
import { checkCommandAllowlist, runVerify } from '../src/verify/index.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-wf-hardening-'));
  tempDirs.push(dir);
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

function workflowWithRun(runLines: string[]): string {
  return [
    'on: push',
    'jobs:',
    '  test:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: |',
    ...runLines.map((line) => `          ${line}`),
  ].join('\n');
}

describe('[C2] heredoc bodies are not commands', () => {
  it('skips quoted-delimiter heredoc bodies and keeps commands after the terminator', () => {
    expect(
      splitShellCommands(
        [
          "cat > cleanup.sh <<'EOF2'",
          'rm -rf node_modules',
          'git push --force origin HEAD',
          'EOF2',
          'npm test',
        ].join('\n'),
      ),
    ).toEqual(["cat > cleanup.sh <<'EOF2'", 'npm test']);
  });

  it('handles unquoted, double-quoted, spaced, and backslash-escaped delimiters', () => {
    for (const intro of [
      'cat > f <<EOF',
      'cat > f <<"EOF"',
      'cat > f << EOF',
      'cat > f <<\\EOF',
      "cat > f <<E'O'F",
    ]) {
      expect(
        splitShellCommands([intro, 'rm -rf node_modules', 'EOF', 'npm test'].join('\n')),
      ).toEqual([intro, 'npm test']);
    }
  });

  it('handles <<- with tab-stripped terminators and requires exact terminators for <<', () => {
    expect(
      splitShellCommands(
        ['cat <<-EOF', '\trm -rf x', '\tEOF', 'npm test'].join('\n'),
      ),
    ).toEqual(['cat <<-EOF', 'npm test']);

    // An indented terminator does not close a plain << heredoc in a real shell, so the
    // remainder of the block is body and must be dropped (fail closed).
    expect(
      splitShellCommands(['cat <<EOF', 'rm -rf x', '  EOF', 'npm test'].join('\n')),
    ).toEqual(['cat <<EOF']);
  });

  it('drops the remainder of the block when the terminator is never found', () => {
    expect(
      splitShellCommands(['npm run lint', 'cat <<EOF', 'rm -rf x', 'npm test'].join('\n')),
    ).toEqual(['npm run lint', 'cat <<EOF']);
  });

  it('keeps blank lines inside heredoc bodies from ending the skip', () => {
    expect(
      splitShellCommands(
        ['cat <<EOF', 'a', '', 'rm -rf x', '', 'EOF', 'npm test'].join('\n'),
      ),
    ).toEqual(['cat <<EOF', 'npm test']);
  });

  it('supports several heredocs on one line, in order', () => {
    expect(
      splitShellCommands(
        ['cat <<A <<B', 'one', 'A', 'two', 'rm -rf x', 'B', 'npm test'].join('\n'),
      ),
    ).toEqual(['cat <<A <<B', 'npm test']);
  });

  it('detects heredocs on a backslash-continued logical line', () => {
    expect(
      splitShellCommands(['cat > f \\', '  <<EOF', 'rm -rf x', 'EOF', 'npm test'].join('\n')),
    ).toEqual(['cat > f <<EOF', 'npm test']);
  });

  it('does not treat here-strings, quoted <<, or comments as heredocs', () => {
    expect(
      splitShellCommands(
        ['cat <<< "hello"', 'echo "a <<EOF"', "echo '<<EOF'", 'npm run lint # <<EOF', 'npm test'].join(
          '\n',
        ),
      ),
    ).toEqual([
      'cat <<< "hello"',
      'echo "a <<EOF"',
      "echo '<<EOF'",
      'npm run lint # <<EOF',
      'npm test',
    ]);
  });

  it('drops the command and the remainder when the heredoc delimiter is malformed', () => {
    expect(splitShellCommands(['npm run lint', 'cat <<', 'npm test'].join('\n'))).toEqual([
      'npm run lint',
    ]);
    expect(splitShellCommands(['cat <<"EOF', 'npm test'].join('\n'))).toEqual([]);
  });

  it('end to end: a heredoc body never becomes an allowlisted command', () => {
    const yaml = [
      'on: push',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: |',
      '          cat > cleanup.sh <<\'EOF2\'',
      '          rm -rf node_modules',
      '          git push --force origin HEAD',
      '          EOF2',
      '          npm test',
    ].join('\n');

    const commands = parseWorkflowYaml('.github/workflows/ci.yml', yaml);
    expect(commands.map((c) => c.command)).toEqual([
      "cat > cleanup.sh <<'EOF2'",
      'npm test',
    ]);
    expect(checkCommandAllowlist('rm -rf node_modules', commands).allowed).toBe(false);
    expect(checkCommandAllowlist('git push --force origin HEAD', commands).allowed).toBe(
      false,
    );
    expect(checkCommandAllowlist('npm test', commands).allowed).toBe(true);
  });
});

describe('[C1] cd carries across lines of one run block', () => {
  it('applies a bare `cd dir` line to the following commands in the same block only', () => {
    const yaml = [
      'on: push',
      'jobs:',
      '  web:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: |',
      '          cd frontend',
      '          npm test',
      '      - run: npm run lint',
    ].join('\n');

    const commands = parseWorkflowYaml('.github/workflows/ci.yml', yaml);
    expect(commands).toEqual([
      { file: '.github/workflows/ci.yml', job: 'web', command: 'cd frontend' },
      {
        file: '.github/workflows/ci.yml',
        job: 'web',
        command: 'npm test',
        workingDirectory: 'frontend',
      },
      // Each step is a fresh shell: the cd must not leak into the next step.
      { file: '.github/workflows/ci.yml', job: 'web', command: 'npm run lint' },
    ]);
  });

  it('combines successive cds and the inherited working-directory', () => {
    const yaml = [
      'on: push',
      'jobs:',
      '  web:',
      '    runs-on: ubuntu-latest',
      '    defaults:',
      '      run:',
      '        working-directory: apps',
      '    steps:',
      '      - run: |',
      '          cd web',
      '          cd ui',
      '          npm test',
    ].join('\n');

    const commands = parseWorkflowYaml('.github/workflows/ci.yml', yaml);
    expect(commands.map((c) => [c.command, c.workingDirectory])).toEqual([
      ['cd web', 'apps'],
      ['cd ui', 'apps/web'],
      ['npm test', 'apps/web/ui'],
    ]);
  });

  it('carries the cd of a chained `cd x && cmd` line into later lines', () => {
    const commands = parseWorkflowYaml(
      '.github/workflows/ci.yml',
      workflowWithRun(['cd frontend && npm run build', 'npm test']),
    );
    expect(commands.map((c) => [c.command, c.workingDirectory])).toEqual([
      ['cd frontend && npm run build', undefined],
      ['npm test', 'frontend'],
    ]);
  });

  it.each([
    ['parent traversal', 'cd ..'],
    ['absolute path', 'cd /tmp'],
    ['previous dir', 'cd -'],
    ['no argument', 'cd'],
    ['variable expansion', 'cd "$DIR"'],
    ['pushd', 'pushd sub'],
    ['popd', 'popd'],
    ['hidden after a pipe', 'npm run lint | tee out.txt; cd other'],
    ['brace group', '{ cd other; }'],
    ['inside a then-branch', 'if true; then cd other; fi'],
  ])('drops the rest of the block after an unsafe or unknown cd (%s)', (_label, cdLine) => {
    const commands = parseWorkflowYaml(
      '.github/workflows/ci.yml',
      workflowWithRun(['npm run first', cdLine, 'npm test']),
    );
    const names = commands.map((c) => c.command);
    expect(names).toContain('npm run first');
    expect(names).not.toContain('npm test');
  });

  it('ignores cd inside a subshell or quoted text and keeps later lines in place', () => {
    const commands = parseWorkflowYaml(
      '.github/workflows/ci.yml',
      workflowWithRun(['(cd frontend && npm run build)', 'echo "cd elsewhere"', 'npm test']),
    );
    const last = commands.find((c) => c.command === 'npm test');
    expect(last).toBeDefined();
    expect(last?.workingDirectory).toBeUndefined();
  });

  it('end to end: the allowlist decision for the line after `cd` runs in that directory', async () => {
    const dir = createTempDir();
    mkdirSync(join(dir, 'frontend'));
    const commands = parseWorkflowYaml(
      '.github/workflows/ci.yml',
      [
        'on: push',
        'jobs:',
        '  web:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: |',
        '          cd frontend',
        '          npm test',
      ].join('\n'),
    );

    const decision = checkCommandAllowlist('npm test', commands, { cwd: dir });
    expect(decision).toMatchObject({ allowed: true, workingDirectory: 'frontend' });

    const spawned: Array<{ binary: string; cwd: string }> = [];
    const result = await runVerify(['npm test'], commands, {
      cwd: dir,
      spawnCommand: async (binary, _args, options) => {
        spawned.push({ binary, cwd: options.cwd });
        return { status: 'passed', exitCode: 0, durationMs: 1, stdout: '', stderr: '' };
      },
    });
    expect(result.verdict).toBe('passed');
    expect(spawned).toEqual([{ binary: 'npm', cwd: join(dir, 'frontend') }]);
  });
});
