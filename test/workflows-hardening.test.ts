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

describe('[C5] multi-line plain run scalars fold like YAML', () => {
  function runCommands(yamlSteps: string[]): string[] {
    const yaml = [
      'on: push',
      'jobs:',
      '  lint:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      ...yamlSteps,
    ].join('\n');
    return parseWorkflowYaml('.github/workflows/ci.yml', yaml).map((c) => c.command);
  }

  it('joins more-indented continuation lines with single spaces', () => {
    expect(
      runCommands(['      - run: npx eslint .', '          --max-warnings 0']),
    ).toEqual(['npx eslint . --max-warnings 0']);
    expect(
      runCommands([
        '      - run: npx eslint .',
        '          --max-warnings 0',
        '          --cache',
      ]),
    ).toEqual(['npx eslint . --max-warnings 0 --cache']);
  });

  it('keeps the CI flags in the baseline so scoped commands cannot drop them', () => {
    const commands = parseWorkflowYaml(
      '.github/workflows/ci.yml',
      [
        'on: push',
        'jobs:',
        '  lint:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: npx eslint .',
        '          --max-warnings 0',
      ].join('\n'),
    );
    expect(commands.map((c) => c.command)).toEqual(['npx eslint . --max-warnings 0']);
    expect(checkCommandAllowlist('npx eslint .', commands).allowed).toBe(false);
    expect(checkCommandAllowlist('npx eslint . --max-warnings 0', commands).allowed).toBe(
      true,
    );
  });

  it('turns a blank line inside the scalar into a newline (separate commands)', () => {
    expect(
      runCommands([
        '      - run: npm run lint',
        '          --silent',
        '',
        '          npm test',
      ]),
    ).toEqual(['npm run lint --silent', 'npm test']);
  });

  it('reads a plain scalar that starts on the line after `run:`', () => {
    expect(
      runCommands(['      - run:', '          npx eslint .', '          --cache']),
    ).toEqual(['npx eslint . --cache']);
  });

  it('works for non-dash step keys and stops at the next key or step', () => {
    expect(
      runCommands([
        '      - name: Lint',
        '        run: npx eslint .',
        '          --max-warnings 0',
        '        shell: bash',
        '      - run: npm test',
      ]),
    ).toEqual(['npx eslint . --max-warnings 0', 'npm test']);
  });

  it('strips a trailing comment on the last line', () => {
    expect(
      runCommands(['      - run: npx eslint .', '          --cache # keep fast']),
    ).toEqual(['npx eslint . --cache']);
  });

  it('refuses to guess when the YAML would be invalid', () => {
    // A comment ends a plain scalar; further indented text is a YAML error.
    expect(
      runCommands(['      - run: npx eslint . # c', '          --max-warnings 0']),
    ).toEqual([]);
    expect(
      runCommands([
        '      - run: npx eslint .',
        '          # c',
        '          --max-warnings 0',
      ]),
    ).toEqual([]);
    // `key: value` inside a plain multi-line scalar is a YAML error.
    expect(runCommands(['      - run: npx eslint .', '          --x: y'])).toEqual([]);
  });

  it('leaves single-line plain and quoted scalars untouched', () => {
    expect(
      runCommands([
        '      - run: npm run lint # trailing',
        '      - run: "npm test"',
        "      - run: 'npx vitest run'",
      ]),
    ).toEqual(['npm run lint', 'npm test', 'npx vitest run']);
  });
});

describe('[N1] sibling step keys are not continuation lines of a plain run scalar', () => {
  // Expected values below are what js-yaml produces for the same documents: a line is a
  // continuation only when it is indented past the column of the `run` key itself.
  function steps(stepLines: string[]) {
    return parseWorkflowYaml(
      '.github/workflows/ci.yml',
      [
        'on: push',
        'jobs:',
        '  web:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        ...stepLines,
      ].join('\n'),
    );
  }

  it('keeps `- run: x` followed by working-directory, name, or env sibling keys', () => {
    expect(
      steps([
        '      - run: npm test',
        '        working-directory: frontend',
        '      - run: npm run lint',
        '        name: Lint',
        '      - run: npm run typecheck',
        '        env:',
        '          CI: true',
        '        shell: bash',
        '      - name: Build',
        '        run: npm run build',
        '        working-directory: frontend',
      ]),
    ).toEqual([
      {
        file: '.github/workflows/ci.yml',
        job: 'web',
        command: 'npm test',
        workingDirectory: 'frontend',
      },
      {
        file: '.github/workflows/ci.yml',
        job: 'web',
        stepName: 'Lint',
        command: 'npm run lint',
      },
      { file: '.github/workflows/ci.yml', job: 'web', command: 'npm run typecheck' },
      {
        file: '.github/workflows/ci.yml',
        job: 'web',
        stepName: 'Build',
        command: 'npm run build',
        workingDirectory: 'frontend',
      },
    ]);
  });

  it('keeps `run:` as the last key of a step and as a middle key', () => {
    expect(
      steps([
        '      - name: Test',
        '        working-directory: frontend',
        '        run: npm test',
        '      - name: Lint',
        '        run: npm run lint',
        '        working-directory: lint-dir',
        '        shell: bash',
      ]),
    ).toEqual([
      {
        file: '.github/workflows/ci.yml',
        job: 'web',
        stepName: 'Test',
        command: 'npm test',
        workingDirectory: 'frontend',
      },
      {
        file: '.github/workflows/ci.yml',
        job: 'web',
        stepName: 'Lint',
        command: 'npm run lint',
        workingDirectory: 'lint-dir',
      },
    ]);
  });

  it('still folds a genuine continuation and then reads the sibling keys after it', () => {
    // js-yaml: run = "npx eslint . --max-warnings 0", working-directory = "frontend"
    expect(
      steps([
        '      - run: npx eslint .',
        '          --max-warnings 0',
        '        working-directory: frontend',
        '      - name: Typecheck',
        '        run: npx tsc',
        '          --noEmit',
        '        shell: bash',
      ]),
    ).toEqual([
      {
        file: '.github/workflows/ci.yml',
        job: 'web',
        command: 'npx eslint . --max-warnings 0',
        workingDirectory: 'frontend',
      },
      {
        file: '.github/workflows/ci.yml',
        job: 'web',
        stepName: 'Typecheck',
        command: 'npx tsc --noEmit',
      },
    ]);
  });

  it('does not treat a line at the key column as a continuation', () => {
    // js-yaml rejects this document (a bare word where a key is expected), so the whole
    // workflow fails closed: nothing is folded into the command and nothing is guessed.
    const commands = steps(['      - run: npm test', '        --not-a-continuation']).map(
      (c) => c.command,
    );
    expect(commands).toEqual([]);
  });
});

describe('[N4] cd .. that stays inside the repository is followed', () => {
  function cwdsOf(runLines: string[], defaultDir?: string): Array<[string, string | undefined]> {
    const header = [
      'on: push',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      ...(defaultDir === undefined
        ? []
        : ['    defaults:', '      run:', `        working-directory: ${defaultDir}`]),
      '    steps:',
      '      - run: |',
      ...runLines.map((line) => `          ${line}`),
    ];
    return parseWorkflowYaml('.github/workflows/ci.yml', header.join('\n')).map((c) => [
      c.command,
      c.workingDirectory,
    ]);
  }

  it('returns to the repository root after `cd frontend` ... `cd ..`', () => {
    expect(
      cwdsOf(['cd frontend', 'npm ci', 'cd ..', 'npm run lint']),
    ).toEqual([
      ['cd frontend', undefined],
      ['npm ci', 'frontend'],
      ['cd ..', 'frontend'],
      ['npm run lint', undefined],
    ]);
  });

  it('normalises multi-segment and mixed targets', () => {
    expect(cwdsOf(['cd a/b', 'cd ../c', 'npm test'])[2]).toEqual(['npm test', 'a/c']);
    expect(cwdsOf(['cd frontend/..', 'npm test'])[1]).toEqual(['npm test', undefined]);
    expect(cwdsOf(['cd a/b/../c', 'npm test'])[1]).toEqual(['npm test', 'a/c']);
    expect(cwdsOf(['cd a/./b', 'npm test'])[1]).toEqual(['npm test', 'a/b']);
  });

  it('climbs out of an inherited working-directory only as far as the repository root', () => {
    expect(cwdsOf(['cd ..', 'npm test'], 'apps/web')[1]).toEqual(['npm test', 'apps']);
    expect(cwdsOf(['cd ../..', 'npm test'], 'apps/web')[1]).toEqual(['npm test', undefined]);
    expect(cwdsOf(['cd ../../..', 'npm test'], 'apps/web').map((c) => c[0])).toEqual([
      'cd ../../..',
    ]);
  });

  it.each([
    ['at the root', 'cd ..'],
    ['by one level too many', 'cd frontend/../..'],
    ['through a middle segment', 'cd a/../../x'],
    ['after chained cds', 'cd a && cd ../..'],
    ['via a leading ..', 'cd ../outside'],
  ])('still drops the rest of the block when cd escapes the repository (%s)', (_label, cdLine) => {
    const commands = cwdsOf(['npm run first', cdLine, 'npm test']).map((c) => c[0]);
    expect(commands).toContain('npm run first');
    expect(commands).not.toContain('npm test');
  });

  it('keeps refusing other unsafe targets', () => {
    for (const cdLine of ['cd /etc', 'cd ~', 'cd -', 'cd --', 'cd ""', 'cd a\\b']) {
      const commands = cwdsOf(['npm run first', cdLine, 'npm test']).map((c) => c[0]);
      expect(commands, cdLine).not.toContain('npm test');
    }
  });

  it('handles a chained cd .. inside one line and the allowlist decision', () => {
    const dir = createTempDir();
    mkdirSync(join(dir, 'frontend'));
    const commands = parseWorkflowYaml(
      '.github/workflows/ci.yml',
      [
        'on: push',
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: cd frontend && npm ci && cd .. && npm run lint',
        '      - run: |',
        '          cd frontend',
        '          npm ci',
        '          cd ..',
        '          npm test',
      ].join('\n'),
    );

    // `npm run lint` ran at the repository root, and so did `npm test`.
    expect(checkCommandAllowlist('npm run lint', commands, { cwd: dir })).toMatchObject({
      allowed: true,
    });
    const lint = checkCommandAllowlist('npm run lint', commands, { cwd: dir });
    expect(lint.allowed && lint.workingDirectory).toBeFalsy();
    const test = checkCommandAllowlist('npm test', commands, { cwd: dir });
    expect(test.allowed && test.workingDirectory).toBeFalsy();
    // `npm ci` ran inside frontend.
    expect(checkCommandAllowlist('npm ci', commands, { cwd: dir })).toMatchObject({
      allowed: true,
      workingDirectory: 'frontend',
    });
  });
});

describe('[N5] only a cd in command position counts as a directory change', () => {
  function runBlock(runLines: string[]) {
    return parseWorkflowYaml(
      '.github/workflows/ci.yml',
      [
        'on: push',
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: |',
        ...runLines.map((line) => `          ${line}`),
      ].join('\n'),
    );
  }

  it.each([
    'echo Now cd into the app',
    'echo "cd elsewhere"',
    "echo 'pushd and popd'",
    'git commit -m "cd foo"',
    'npm run cd',
    'echo cd',
    'echo $HOME cd x',
    'printf "%s\\n" cd',
  ])('does not treat %j as a directory change', (line) => {
    const commands = runBlock(['npm run first', line, 'npm test']);
    const last = commands.find((c) => c.command === 'npm test');
    expect(last, `block after ${line}`).toBeDefined();
    expect(last?.workingDirectory).toBeUndefined();
  });

  it('keeps the reviewer scenario working: echo mentioning cd, then a real command', () => {
    const commands = runBlock(['echo Now cd into the app', 'npm run typecheck']);
    expect(commands.map((c) => c.command)).toEqual([
      'echo Now cd into the app',
      'npm run typecheck',
    ]);
  });

  it.each([
    ['at the start', 'cd frontend'],
    ['after env assignments', 'CI=1 NODE_ENV=test cd frontend'],
    ['after &&', 'true && cd frontend'],
  ])('still follows a real cd %s', (_label, line) => {
    const commands = runBlock([line, 'npm test']);
    expect(commands.find((c) => c.command === 'npm test')?.workingDirectory).toBe('frontend');
  });

  it.each([
    ['after ;', 'npm run lint; cd other'],
    ['after ||', 'npm run lint || cd other'],
    ['after |', 'echo hi | cd other'],
    ['after &', 'npm run lint & cd other'],
    ['after {', '{ cd other; }'],
    ['after then', 'if true; then cd other; fi'],
    ['after do', 'for d in a; do cd other; done'],
    ['after else', 'if false; then true; else cd other; fi'],
    ['after !', '! cd other'],
  ])('still drops the rest of the block for a cd hiding %s', (_label, line) => {
    const commands = runBlock(['npm run first', line, 'npm test']).map((c) => c.command);
    expect(commands).toContain('npm run first');
    expect(commands).not.toContain('npm test');
  });

  it('stays fail-closed for an unparseable segment that really starts with cd', () => {
    const commands = runBlock(['cd "$APP_DIR" && npm run lint', 'npm test']).map((c) => c.command);
    expect(commands).not.toContain('npm test');
  });
});

describe('[R3] `builtin cd` / `command cd` are directory changes', () => {
  function runBlock(runLines: string[]) {
    return parseWorkflowYaml(
      '.github/workflows/ci.yml',
      [
        'on: push',
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: |',
        ...runLines.map((line) => `          ${line}`),
      ].join('\n'),
    );
  }

  it.each(['builtin cd frontend', 'command cd frontend', 'builtin command cd frontend'])(
    'follows %j into frontend for the next line',
    (line) => {
      const commands = runBlock([line, 'npm test']);
      expect(commands.find((c) => c.command === 'npm test')?.workingDirectory).toBe('frontend');
    },
  );

  it.each(['builtin cd frontend && npm test', 'command cd frontend && npm test'])(
    'runs the rest of %j in frontend',
    (line) => {
      const decision = checkCommandAllowlist('npm test', [
        { file: '.github/workflows/ci.yml', job: 'test', command: line },
      ]);
      expect(decision).toMatchObject({ allowed: true, workingDirectory: 'frontend' });
    },
  );

  it.each([
    'builtin pushd frontend',
    'command pushd frontend',
    'builtin popd',
    'command popd',
    'npm run lint; builtin cd other',
    'npm run lint; command cd other',
    'eval cd other',
    'builtin cd "$DIR"',
  ])('drops the rest of the block after %j', (line) => {
    const commands = runBlock(['npm run first', line, 'npm test']).map((c) => c.command);
    expect(commands).toContain('npm run first');
    expect(commands).not.toContain('npm test');
  });

  it.each(['builtin pushd frontend && npm test', 'eval cd other && npm test'])(
    'does not allowlist what follows %j on the same line',
    (line) => {
      const decision = checkCommandAllowlist('npm test', [
        { file: '.github/workflows/ci.yml', job: 'test', command: line },
      ]);
      expect(decision.allowed).toBe(false);
    },
  );

  it('does not treat `command -v cd` or a mention of the words as a directory change', () => {
    for (const line of ['command -v cd', 'echo builtin cd frontend']) {
      const commands = runBlock(['npm run first', line, 'npm test']);
      const last = commands.find((c) => c.command === 'npm test');
      expect(last, line).toBeDefined();
      expect(last?.workingDirectory).toBeUndefined();
    }
  });
});

describe('[N7] << inside arithmetic is a shift, not a heredoc', () => {
  it.each([
    'echo $((1 << 4))',
    'x=$((2<<3))',
    '(( y = 1 << 2 ))',
    'echo $(( (1 << 2) + 3 ))',
    'echo $(( ((1 << 2)) + 3 ))',
    '(( x <<= 2 ))',
    'echo "$((1 << 4))" done',
  ])('keeps the lines after %j', (line) => {
    expect(splitShellCommands(['npm run first', line, 'npm test'].join('\n'))).toEqual([
      'npm run first',
      line,
      'npm test',
    ]);
  });

  it('still finds a real heredoc after an arithmetic expression on the same line', () => {
    expect(
      splitShellCommands(
        ['echo $((1 << 2)) && cat <<EOF', 'rm -rf x', 'EOF', 'npm test'].join('\n'),
      ),
    ).toEqual(['echo $((1 << 2)) && cat <<EOF', 'npm test']);
  });

  it('still drops the rest of the block for a real heredoc that never terminates', () => {
    expect(splitShellCommands(['echo $((1 << 2))', 'cat <<EOF', 'npm test'].join('\n'))).toEqual(
      ['echo $((1 << 2))', 'cat <<EOF'],
    );
  });

  it('does not change how ordinary heredocs and here-strings are read', () => {
    expect(splitShellCommands(['cat <<EOF', 'a << b', 'EOF', 'npm test'].join('\n'))).toEqual([
      'cat <<EOF',
      'npm test',
    ]);
    expect(splitShellCommands(['cat <<< "x"', 'npm test'].join('\n'))).toEqual([
      'cat <<< "x"',
      'npm test',
    ]);
  });

  it('end to end: a workflow with shell arithmetic keeps its later commands', () => {
    const commands = parseWorkflowYaml(
      '.github/workflows/ci.yml',
      [
        'on: push',
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: |',
        '          echo $((1 << 4))',
        '          npm run lint',
        '          npm test',
      ].join('\n'),
    );
    expect(commands.map((c) => c.command)).toEqual([
      'echo $((1 << 4))',
      'npm run lint',
      'npm test',
    ]);
    expect(checkCommandAllowlist('npm test', commands).allowed).toBe(true);
  });
});

describe('[R2] a line that ends inside an unclosed (( drops the rest of the block', () => {
  it('does not let `$((cd /tmp); cat <<EOF` hide a heredoc body', () => {
    const script = ['x=$((cd /tmp); cat <<EOF', 'rm -rf node_modules', 'EOF', ')', 'npm test'].join(
      '\n',
    );
    const commands = splitShellCommands(script);
    expect(commands).not.toContain('rm -rf node_modules');
    expect(commands).toEqual([]);
  });

  it('does not let a subshell that closes on the same line hide a heredoc either', () => {
    // `$((cd /tmp); cat <<EOF)` has no closing `))`: bash reads it as `$( (cd /tmp); cat <<EOF )`.
    const script = ['x=$((cd /tmp); cat <<EOF)', 'rm -rf node_modules', 'EOF', 'npm test'].join('\n');
    expect(splitShellCommands(script)).toEqual([]);
  });

  it.each([
    'echo $((1 +',
    '(( x = 1',
    'y=$(( (1 << 2) + 3',
    'y=$((cd a) && (cd b))',
  ])('drops everything after %j', (line) => {
    expect(splitShellCommands(['npm run first', line, 'rm -rf x', 'npm test'].join('\n'))).toEqual([
      'npm run first',
    ]);
  });

  it('end to end: the heredoc body is not allowlisted', () => {
    const commands = parseWorkflowYaml(
      '.github/workflows/ci.yml',
      [
        'on: push',
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: |',
        '          npm run lint',
        '          x=$((cd /tmp); cat <<EOF',
        '          rm -rf node_modules',
        '          EOF',
        '          )',
        '          echo "x=[$x]"',
      ].join('\n'),
    );
    expect(commands.map((c) => c.command)).toEqual(['npm run lint']);
    expect(checkCommandAllowlist('rm -rf node_modules', commands).allowed).toBe(false);
  });
});

describe('[Q1] a quote left open at the end of a line fails closed', () => {
  it('drops the rest of the block after a double-quoted string that spans lines', () => {
    expect(
      splitShellCommands(
        ['npm run lint', 'echo "first line', 'npm test', 'last line"', 'npm run typecheck'].join(
          '\n',
        ),
      ),
    ).toEqual(['npm run lint']);
  });

  it('drops the rest of the block after a single-quoted string that spans lines', () => {
    expect(
      splitShellCommands(
        ['npm run lint', "echo 'first line", 'npm test', "last line'", 'npm run typecheck'].join(
          '\n',
        ),
      ),
    ).toEqual(['npm run lint']);
  });

  it('never turns text inside a multi-line quote into a command', () => {
    const commands = splitShellCommands(
      ['git commit -m "fix', 'npm test', 'rm -rf node_modules', '"', 'npm run lint'].join('\n'),
    );
    expect(commands).not.toContain('npm test');
    expect(commands).not.toContain('rm -rf node_modules');
    expect(commands).toEqual([]);
  });

  it('drops a quote that opens mid-line after an earlier balanced quote', () => {
    expect(
      splitShellCommands(['echo "a" \'b', 'npm test', "c'", 'npm run lint'].join('\n')),
    ).toEqual([]);
  });

  it('treats an opening quote on the very last line the same way', () => {
    expect(splitShellCommands(['npm run lint', 'echo "oops'].join('\n'))).toEqual(['npm run lint']);
  });

  it('still accepts balanced, nested, and escaped quotes', () => {
    const lines = [
      'echo "double" \'single\'',
      'echo "it\'s"',
      "echo 'say \"hi\"'",
      'echo "esc \\" still open until here"',
      'echo it\\\'s fine',
      'echo "a $(echo "b") c"',
      'npm test -- -t "name with spaces"',
    ];
    expect(splitShellCommands(lines.join('\n'))).toEqual(lines);
  });

  it('does not count quote characters in comments', () => {
    expect(
      splitShellCommands(
        ["# don't", 'npm run lint # it\'s a "comment', 'npm test'].join('\n'),
      ),
    ).toEqual(['npm run lint # it\'s a "comment', 'npm test']);
  });

  it('does not count quote characters inside a heredoc body', () => {
    expect(
      splitShellCommands(['cat <<EOF', "don't \"", 'EOF', 'npm test'].join('\n')),
    ).toEqual(['cat <<EOF', 'npm test']);
  });

  it('keeps a quote that is closed on a backslash-continued line', () => {
    expect(splitShellCommands(['echo "a \\', 'b"', 'npm test'].join('\n'))).toEqual([
      'echo "a b"',
      'npm test',
    ]);
  });

  it('end to end: a workflow whose run block quotes across lines yields only the safe prefix', () => {
    const commands = parseWorkflowYaml('.github/workflows/ci.yml', [
      'on: push',
      'jobs:',
      '  a:',
      '    steps:',
      '      - run: |',
      '          npm run lint',
      '          echo "release notes:',
      '          npm test',
      '          "',
      '          npm run typecheck',
      '      - run: npm run build',
    ].join('\n'));
    expect(commands.map((c) => c.command)).toEqual(['npm run lint', 'npm run build']);
    expect(checkCommandAllowlist('npm test', commands).allowed).toBe(false);
    expect(checkCommandAllowlist('npm run typecheck', commands).allowed).toBe(false);
    expect(checkCommandAllowlist('npm run lint', commands).allowed).toBe(true);
  });
});
