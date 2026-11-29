import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadWorkflowCommands, parseWorkflowYaml } from '../src/gather/index.js';
import { checkCommandAllowlist } from '../src/verify/index.js';

const FILE = '.github/workflows/ci.yml';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function parse(lines: string[]) {
  return parseWorkflowYaml(FILE, lines.join('\n'));
}

function commandsOf(lines: string[]): string[] {
  return parse(lines).map((c) => c.command);
}

describe('workflow structure comes from a real YAML parser', () => {
  describe('anchors and aliases', () => {
    it('resolves an aliased step', () => {
      expect(
        parse([
          'on: push',
          'jobs:',
          '  a:',
          '    steps:',
          '      - &lint',
          '        name: Lint',
          '        run: npm run lint',
          '      - *lint',
          '      - run: npm test',
        ]),
      ).toEqual([
        { file: FILE, job: 'a', stepName: 'Lint', command: 'npm run lint' },
        { file: FILE, job: 'a', stepName: 'Lint', command: 'npm run lint' },
        { file: FILE, job: 'a', command: 'npm test' },
      ]);
    });

    it('resolves an aliased defaults block and an aliased job', () => {
      expect(
        parse([
          'x-defaults: &defaults',
          '  run:',
          '    working-directory: packages/app',
          '    shell: bash',
          'jobs:',
          '  a:',
          '    defaults: *defaults',
          '    steps: &steps',
          '      - run: npm test',
          '  b:',
          '    defaults: *defaults',
          '    steps: *steps',
        ]),
      ).toEqual([
        { file: FILE, job: 'a', command: 'npm test', workingDirectory: 'packages/app' },
        { file: FILE, job: 'b', command: 'npm test', workingDirectory: 'packages/app' },
      ]);
    });

    it('resolves merge keys', () => {
      expect(
        parse([
          'jobs:',
          '  a:',
          '    steps:',
          '      - &base',
          '        working-directory: frontend',
          '        run: npm test',
          '      - <<: *base',
          '        name: Again',
        ]),
      ).toEqual([
        { file: FILE, job: 'a', command: 'npm test', workingDirectory: 'frontend' },
        {
          file: FILE,
          job: 'a',
          stepName: 'Again',
          command: 'npm test',
          workingDirectory: 'frontend',
        },
      ]);
    });

    it('does not let a shell default behind an alias slip past the POSIX filter', () => {
      expect(
        commandsOf([
          'x-sh: &sh',
          '  run:',
          '    shell: pwsh',
          'jobs:',
          '  a:',
          '    defaults: *sh',
          '    steps:',
          '      - run: Write-Host hi',
        ]),
      ).toEqual([]);
    });
  });

  describe('flow-style collections', () => {
    it('reads steps written as a flow sequence of flow mappings', () => {
      expect(
        parse([
          'on: push',
          'jobs:',
          '  a:',
          '    runs-on: ubuntu-latest',
          '    steps: [{run: npm test}, {name: Lint, run: "npm run lint"}]',
        ]),
      ).toEqual([
        { file: FILE, job: 'a', command: 'npm test' },
        { file: FILE, job: 'a', stepName: 'Lint', command: 'npm run lint' },
      ]);
    });

    it('reads a whole workflow written in flow style, with defaults and shells', () => {
      expect(
        parse([
          '{on: push, defaults: {run: {working-directory: web}},',
          ' jobs: {a: {steps: [{run: npm test},',
          '                    {run: Write-Host hi, shell: pwsh},',
          '                    {run: npm run lint, working-directory: other}]}}}',
        ]),
      ).toEqual([
        { file: FILE, job: 'a', command: 'npm test', workingDirectory: 'web' },
        { file: FILE, job: 'a', command: 'npm run lint', workingDirectory: 'other' },
      ]);
    });

    it('reads a multi-line flow sequence of steps', () => {
      expect(
        parse([
          'jobs:',
          '  a:',
          '    steps:',
          '      [',
          '        { run: npm run lint },',
          '        { run: npm test },',
          '      ]',
        ]).map((c) => c.command),
      ).toEqual(['npm run lint', 'npm test']);
    });
  });

  describe('quoted keys', () => {
    it('reads double- and single-quoted run, name, and working-directory keys', () => {
      expect(
        parse([
          'jobs:',
          '  a:',
          '    steps:',
          '      - "run": npm test',
          '        "working-directory": frontend',
          '      - \'name\': Lint',
          "        'run': npm run lint",
        ]),
      ).toEqual([
        { file: FILE, job: 'a', command: 'npm test', workingDirectory: 'frontend' },
        { file: FILE, job: 'a', stepName: 'Lint', command: 'npm run lint' },
      ]);
    });

    it('reads quoted structural keys and escaped key names', () => {
      expect(
        parse([
          '"jobs":',
          '  "a":',
          '    "steps":',
          '      - "r\\x75n": npm test',
        ]).map((c) => c.command),
      ).toEqual(['npm test']);
    });
  });

  describe('CRLF line endings', () => {
    it('parses a CRLF document with block scalars, defaults, and folded runs', () => {
      const yaml = [
        'name: CI',
        'defaults:',
        '  run:',
        '    working-directory: app',
        'jobs:',
        '  a:',
        '    steps:',
        '      - name: Block',
        '        run: |',
        '          npm run lint',
        '          npm test',
        '      - run: >-',
        '          npx eslint',
        '          src',
        '      - run: npx tsc',
        '          --noEmit',
        '',
      ].join('\r\n');

      const commands = parseWorkflowYaml(FILE, yaml);
      expect(commands.map((c) => c.command)).toEqual([
        'npm run lint',
        'npm test',
        'npx eslint src',
        'npx tsc --noEmit',
      ]);
      for (const c of commands) {
        expect(c.command).not.toContain('\r');
        expect(c.workingDirectory).toBe('app');
      }
    });

    it('keeps a lone-CR document working too', () => {
      const yaml = ['jobs:', '  a:', '    steps:', '      - run: npm test', ''].join('\r');
      expect(parseWorkflowYaml(FILE, yaml).map((c) => c.command)).toEqual(['npm test']);
    });
  });

  describe('documents that are not a mapping', () => {
    it.each([
      ['a sequence', '- run: npm test\n- run: npm run lint\n'],
      ['a scalar', 'npm test\n'],
      ['a quoted scalar', '"jobs"\n'],
      ['a flow sequence', '[jobs, steps]\n'],
      ['null', '~\n'],
      ['an empty file', ''],
      ['only whitespace', '  \n\n'],
      ['only comments and markers', '# a\n---\n# b\n...\n'],
    ])('yields no commands for %s', (_label, yaml) => {
      expect(parseWorkflowYaml(FILE, yaml)).toEqual([]);
    });

    it('yields no commands when the file holds several documents', () => {
      const yaml = [
        'jobs:',
        '  a:',
        '    steps:',
        '      - run: npm test',
        '---',
        'jobs:',
        '  b:',
        '    steps:',
        '      - run: npm run lint',
      ].join('\n');
      expect(parseWorkflowYaml(FILE, yaml)).toEqual([]);
    });
  });

  describe('malformed files fail closed', () => {
    const valid = ['jobs:', '  a:', '    steps:', '      - run: npm test'];

    it('accepts the valid baseline used below', () => {
      expect(commandsOf(valid)).toEqual(['npm test']);
    });

    it.each([
      ['an unterminated flow sequence after a good step', [...valid, '    env: [a, b']],
      ['an unterminated double quote', [...valid, '      - run: "npm run lint']],
      ['a bare word where a key belongs', [...valid, '    --not-a-key']],
      ['a stray dash with a bad indent', [...valid, '   - run: npm run lint']],
      ['tab indentation', [...valid, '\t- run: npm run lint']],
      ['a duplicate key', [...valid, '    steps:', '      - run: npm run lint']],
      ['a duplicate run key in one step', [...valid, '        run: npm run lint']],
      ['a non-core tag', [...valid, '      - run: !!js/function "function(){}"']],
      ['an unknown local tag', [...valid, '      - run: !cancelled() npm run lint']],
      ['a block scalar not indented past its key', [
        'jobs:',
        '  a:',
        '    steps:',
        '      - run: |',
        '        npm test',
        '        npm run lint',
      ]],
      ['a plain scalar continuation at the key column', [
        'jobs:',
        '  a:',
        '    steps:',
        '      - run: npm test',
        '        --not-a-continuation',
      ]],
      ['a comment followed by more plain scalar text', [
        'jobs:',
        '  a:',
        '    steps:',
        '      - run: npx eslint . # c',
        '          --max-warnings 0',
      ]],
      ['a key/value pair inside a plain multi-line scalar', [
        'jobs:',
        '  a:',
        '    steps:',
        '      - run: npx eslint .',
        '          --x: y',
      ]],
    ])('yields no commands for %s', (_label, lines) => {
      expect(parse(lines)).toEqual([]);
    });

    it('discards the good commands in a file with a later syntax error', () => {
      const commands = parse([...valid, '      - run: npm run lint', 'trailing: [unclosed']);
      expect(commands).toEqual([]);
    });

    it('loadWorkflowCommands skips only the malformed file', () => {
      const dir = mkdtempSync(join(tmpdir(), 'preflight-wf-yaml-'));
      tempDirs.push(dir);
      const write = (rel: string, body: string): void => {
        const full = join(dir, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, body);
      };
      write('.github/workflows/a-good.yml', valid.join('\n'));
      write('.github/workflows/b-bad.yml', [...valid, 'oops: [unclosed'].join('\n'));
      write('.github/workflows/c-good.yaml', 'jobs:\n  c:\n    steps:\n      - run: npm run lint\n');

      expect(loadWorkflowCommands(dir)).toEqual([
        { file: '.github/workflows/a-good.yml', job: 'a', command: 'npm test' },
        { file: '.github/workflows/c-good.yaml', job: 'c', command: 'npm run lint' },
      ]);
    });

    it('a malformed workflow never contributes to the allowlist', () => {
      const commands = parse([...valid, 'oops: [unclosed']);
      expect(checkCommandAllowlist('npm test', commands).allowed).toBe(false);
    });
  });

  describe('unexpected value types fail closed at the smallest scope', () => {
    function steps(stepLines: string[]) {
      return commandsOf(['jobs:', '  a:', '    steps:', ...stepLines]);
    }

    it.each([
      ['a number run', ['      - run: 123']],
      ['a boolean run', ['      - run: true']],
      ['a sequence run', ['      - run: [npm, test]']],
      ['a mapping run', ['      - run: {a: b}']],
      ['a sequence shell', ['      - run: npm test', '        shell: [bash]']],
      ['a numeric shell', ['      - run: npm test', '        shell: 5']],
      ['a sequence working-directory', ['      - run: npm test', '        working-directory: [a, b]']],
      ['a numeric working-directory', ['      - run: npm test', '        working-directory: 7']],
      ['a mapping name', ['      - run: npm test', '        name: {a: b}']],
      ['a scalar step', ['      - npm test']],
      ['a null step', ['      -']],
      ['a nested sequence step', ['      - [run, npm test]']],
    ])('skips a step with %s', (_label, stepLines) => {
      expect(steps(stepLines)).toEqual([]);
    });

    it('keeps the other steps of the job', () => {
      expect(
        steps([
          '      - run: 123',
          '      - run: npm run lint',
          '      - npm test',
          '      - run: npm run build',
          '        shell: [bash]',
          '      - run: npm run typecheck',
        ]),
      ).toEqual(['npm run lint', 'npm run typecheck']);
    });

    it('treats empty values as unset rather than as a type error', () => {
      expect(
        parse([
          'defaults:',
          '  run:',
          '    working-directory: base',
          'jobs:',
          '  a:',
          '    steps:',
          '      - name:',
          '        working-directory:',
          '        shell:',
          '        run: npm test',
          '      - run:',
          '      - uses: actions/checkout@v4',
        ]),
      ).toEqual([{ file: FILE, job: 'a', command: 'npm test', workingDirectory: 'base' }]);
    });

    it('accepts scalar step names and stringifies them', () => {
      expect(
        parse([
          'jobs:',
          '  a:',
          '    steps:',
          '      - name: 42',
          '        run: npm test',
          '      - name: true',
          '        run: npm run lint',
        ]).map((c) => c.stepName),
      ).toEqual(['42', 'true']);
    });

    it.each([
      ['steps is a string', ['    steps: npm test']],
      ['steps is a mapping', ['    steps:', '      run: npm test']],
      ['defaults is a string', ['    defaults: bash', '    steps:', '      - run: npm test']],
      ['defaults.run is a list', ['    defaults:', '      run: [a]', '    steps:', '      - run: npm test']],
      [
        'defaults.run.shell is a list',
        ['    defaults:', '      run:', '        shell: [pwsh]', '    steps:', '      - run: npm test'],
      ],
      [
        'defaults.run.working-directory is a number',
        ['    defaults:', '      run:', '        working-directory: 3', '    steps:', '      - run: npm test'],
      ],
    ])('skips the whole job when %s, but not its siblings', (_label, jobLines) => {
      const commands = commandsOf([
        'jobs:',
        '  bad:',
        ...jobLines,
        '  good:',
        '    steps:',
        '      - run: npm run lint',
      ]);
      expect(commands).toEqual(['npm run lint']);
    });

    it('skips a job that is not a mapping, but not its siblings', () => {
      expect(
        commandsOf([
          'jobs:',
          '  scalar: npm test',
          '  list: [a]',
          '  empty:',
          '  good:',
          '    steps:',
          '      - run: npm run lint',
        ]),
      ).toEqual(['npm run lint']);
    });

    it.each([
      ['jobs is a list', ['jobs:', '  - steps: [{run: npm test}]']],
      ['jobs is a string', ['jobs: npm test']],
      ['jobs is empty', ['jobs:']],
      [
        'top-level defaults is a string',
        ['defaults: bash', 'jobs:', '  a:', '    steps:', '      - run: npm test'],
      ],
      [
        'top-level defaults.run.shell is a mapping',
        [
          'defaults:',
          '  run:',
          '    shell: {a: b}',
          'jobs:',
          '  a:',
          '    steps:',
          '      - run: npm test',
        ],
      ],
    ])('skips the whole workflow when %s', (_label, lines) => {
      expect(parse(lines)).toEqual([]);
    });
  });

  describe('structure the old line parser could confuse', () => {
    it('ignores run/shell/working-directory keys that are not step keys', () => {
      expect(
        parse([
          'jobs:',
          '  a:',
          '    strategy:',
          '      matrix:',
          '        run: npm run evil',
          '        working-directory: elsewhere',
          '        shell: pwsh',
          '    env:',
          '      run: npm run evil',
          '    steps:',
          '      - uses: actions/checkout@v4',
          '        with:',
          '          run: npm run evil',
          '          working-directory: elsewhere',
          '      - run: npm test',
          '        env:',
          '          run: npm run evil',
        ]),
      ).toEqual([{ file: FILE, job: 'a', command: 'npm test' }]);
    });

    it('ignores a steps key that is not directly under a job', () => {
      expect(
        commandsOf([
          'jobs:',
          '  a:',
          '    env:',
          '      steps:',
          '        - run: npm run evil',
          '    steps:',
          '      - run: npm test',
        ]),
      ).toEqual(['npm test']);
    });

    it('does not let a top-level key named like a job property leak in', () => {
      expect(
        commandsOf([
          'steps:',
          '  - run: npm run evil',
          'defaults:',
          '  run:',
          '    shell: sh',
          'jobs:',
          '  a:',
          '    steps:',
          '      - run: npm test',
        ]),
      ).toEqual(['npm test']);
    });

    it('reads job ids that need quoting and names with colons and hashes', () => {
      expect(
        parse([
          'jobs:',
          '  "build: linux":',
          '    steps:',
          '      - name: "Test: unit # not a comment"',
          '        run: npm test',
        ]),
      ).toEqual([
        {
          file: FILE,
          job: 'build: linux',
          stepName: 'Test: unit # not a comment',
          command: 'npm test',
        },
      ]);
    });

    it('treats job ids and step keys named like Object.prototype members as plain data', () => {
      expect(
        parse([
          'jobs:',
          '  __proto__:',
          '    steps:',
          '      - run: npm test',
          '  constructor:',
          '    steps:',
          '      - __proto__: {run: npm run evil}',
          '        run: npm run lint',
        ]),
      ).toEqual([
        { file: FILE, job: '__proto__', command: 'npm test' },
        { file: FILE, job: 'constructor', command: 'npm run lint' },
      ]);
    });

    it('feeds the exact scalar to the shell splitter: keep, strip, and folding indicators', () => {
      expect(
        commandsOf([
          'jobs:',
          '  a:',
          '    steps:',
          '      - run: |+',
          '          npm run lint',
          '',
          '          npm test',
          '',
          '      - run: |2',
          '            npm run build',
          '      - run: >',
          '          npx eslint',
          '          src',
          '',
          '          npm run typecheck',
          '      - run: "npm run a\\nnpm run b"',
          "      - run: 'echo ''quoted'''",
        ]),
      ).toEqual([
        'npm run lint',
        'npm test',
        'npm run build',
        'npx eslint src',
        'npm run typecheck',
        'npm run a',
        'npm run b',
        "echo 'quoted'",
      ]);
    });
  });
});
