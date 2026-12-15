import { isTestFileName, TEST_NAME_FILTER_FLAGS, toolBasename } from './command-words.js';
import { ENV_ASSIGNMENT_RE } from './shell-text.js';

interface NeverRunRule {
  /** Basename of the tool token (`npm`, `./node_modules/.bin/semantic-release`, ...). */
  tool: string;
  /**
   * Refuse when every word of any one of these sequences appears, in order, among the
   * tool's arguments before `--` (flags may sit in between: `npm --workspace pkg publish`).
   */
  after?: readonly (readonly string[])[];
  /** Refuse when this returns true for the tool's arguments before `--`. */
  refuses?: (args: readonly string[]) => boolean;
  /** Neither `after` nor `refuses`: the tool alone is enough. */
}

const PACKAGE_REGISTRY_WORDS = [
  ['publish'],
  ['unpublish'],
  ['dist-tag'],
  ['deprecate'],
  ['version'],
  ['owner'],
  ['access'],
  ['token'],
  ['login'],
  ['adduser'],
  ['logout'],
  ['team'],
  ['org'],
  ['hook'],
];

// `git` subcommands that change nothing: everything else (push, tag, commit, reset, clean,
// checkout, config, ...) writes to the remote, the working tree or the user's git config.
const GIT_READ_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'blame',
  'cat-file',
  'check-attr',
  'check-ignore',
  'describe',
  'diff',
  'diff-files',
  'diff-index',
  'diff-tree',
  'fetch',
  'for-each-ref',
  'grep',
  'help',
  'log',
  'ls-files',
  'ls-remote',
  'ls-tree',
  'merge-base',
  'name-rev',
  'rev-list',
  'rev-parse',
  'shortlog',
  'show',
  'show-ref',
  'status',
  'var',
  'version',
]);
const GIT_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
]);

// `gh` commands that only read. Every other `gh` command (pr comment/create/merge, issue
// create, release, workflow run, secret, repo edit, ...) acts with the user's GitHub login.
const GH_READ_ONLY_COMMANDS: ReadonlyMap<string, ReadonlySet<string> | 'any'> = new Map<
  string,
  ReadonlySet<string> | 'any'
>([
  ['pr', new Set(['view', 'list', 'diff', 'checks', 'status'])],
  ['issue', new Set(['view', 'list', 'status'])],
  ['run', new Set(['view', 'list', 'watch', 'download'])],
  ['workflow', new Set(['view', 'list'])],
  ['release', new Set(['view', 'list', 'download'])],
  ['repo', new Set(['view', 'list', 'clone'])],
  ['cache', new Set(['list'])],
  ['label', new Set(['list'])],
  ['auth', new Set(['status'])],
  ['search', 'any'],
  ['status', 'any'],
  ['version', 'any'],
  ['help', 'any'],
]);
const GH_API_FIELD_FLAGS: ReadonlySet<string> = new Set([
  '-f',
  '-F',
  '--field',
  '--raw-field',
  '--input',
]);

function gitWrites(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      continue;
    }
    return !GIT_READ_ONLY_SUBCOMMANDS.has(arg);
  }
  return false;
}

function ghApiWrites(args: readonly string[]): boolean {
  let method: string | null = null;
  let hasFields = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === '-X' || arg === '--method') {
      method = (args[i + 1] ?? '').toUpperCase();
      i += 1;
    } else if (arg.startsWith('--method=')) {
      method = arg.slice('--method='.length).toUpperCase();
    } else if (arg.startsWith('-X') && arg.length > 2) {
      method = arg.slice(2).toUpperCase();
    } else if (GH_API_FIELD_FLAGS.has(arg.split('=')[0] ?? arg) || /^-[fF].+/.test(arg)) {
      hasFields = true;
    }
  }
  // Fields switch `gh api` to POST unless a method is given.
  return method === null ? hasFields : method !== 'GET';
}

function ghWrites(args: readonly string[]): boolean {
  const words = args.filter((arg) => !arg.startsWith('-'));
  const [command, subcommand] = words;
  if (command === undefined) {
    return false;
  }
  if (command === 'api') {
    return ghApiWrites(args);
  }
  const allowed = GH_READ_ONLY_COMMANDS.get(command);
  if (allowed === undefined) {
    return true;
  }
  return allowed !== 'any' && (subcommand === undefined || !allowed.has(subcommand));
}

/**
 * Commands Preflight never runs, even when a CI workflow runs exactly the same command.
 * CI runs release, deploy and privileged steps with its own scoped secrets and only on the
 * right branch; Preflight would run them on the developer's machine with the developer's
 * own credentials (npm token, git remote, gh login, docker login, cloud CLIs), where they
 * publish packages, push code, deploy, comment on PRs or need root. Matching is token based
 * and also finds the tool behind wrappers such as `npx`, `pnpm exec`, `uvx`, `python -m`
 * or a quoted `sh -c "..."` snippet.
 */
export const NEVER_RUN_LOCALLY_RULES: readonly NeverRunRule[] = [
  // Privilege escalation.
  { tool: 'sudo' },
  { tool: 'doas' },
  { tool: 'su' },
  { tool: 'pkexec' },
  // JavaScript package registries (`npm stage publish`, `yarn npm publish` included).
  { tool: 'npm', after: PACKAGE_REGISTRY_WORDS },
  { tool: 'pnpm', after: PACKAGE_REGISTRY_WORDS },
  { tool: 'yarn', after: PACKAGE_REGISTRY_WORDS },
  { tool: 'bun', after: PACKAGE_REGISTRY_WORDS },
  { tool: 'changeset', after: [['publish'], ['version'], ['tag']] },
  { tool: 'lerna', after: [['publish'], ['version']] },
  { tool: 'nx', after: [['release']] },
  { tool: 'jsr', after: [['publish']] },
  { tool: 'deno', after: [['publish']] },
  { tool: 'pkg-pr-new', after: [['publish']] },
  { tool: 'semantic-release' },
  { tool: 'release-it' },
  { tool: 'release-please' },
  { tool: 'standard-version' },
  // Editor extension marketplaces.
  { tool: 'vsce', after: [['publish'], ['unpublish']] },
  { tool: 'ovsx', after: [['publish']] },
  // Other package registries.
  { tool: 'twine', after: [['upload']] },
  { tool: 'poetry', after: [['publish']] },
  { tool: 'uv', after: [['publish']] },
  { tool: 'pdm', after: [['publish']] },
  { tool: 'hatch', after: [['publish']] },
  { tool: 'flit', after: [['publish']] },
  { tool: 'maturin', after: [['publish'], ['upload']] },
  { tool: 'cargo', after: [['publish'], ['yank'], ['owner'], ['login']] },
  { tool: 'gem', after: [['push'], ['yank'], ['owner']] },
  { tool: 'dotnet', after: [['nuget', 'push'], ['nuget', 'delete']] },
  { tool: 'nuget', after: [['push'], ['delete']] },
  { tool: 'mix', after: [['hex.publish']] },
  { tool: 'pod', after: [['trunk', 'push']] },
  { tool: 'goreleaser' },
  // Git hosting: anything that is not read-only.
  { tool: 'git', refuses: gitWrites },
  { tool: 'gh', refuses: ghWrites },
  // Container registries.
  { tool: 'docker', after: [['push'], ['login'], ['--push'], ['imagetools', 'create']] },
  { tool: 'podman', after: [['push'], ['login'], ['--push']] },
  { tool: 'skopeo', after: [['copy'], ['delete'], ['login']] },
  { tool: 'crane', after: [['push'], ['copy'], ['delete'], ['tag'], ['mutate'], ['append']] },
  // Hosting and deploy CLIs.
  {
    tool: 'wrangler',
    after: [
      ['deploy'],
      ['publish'],
      ['delete'],
      ['rollback'],
      ['secret'],
      ['versions'],
      ['triggers'],
      ['kv'],
      ['r2'],
      ['d1'],
      ['queues'],
    ],
  },
  { tool: 'vercel' },
  {
    tool: 'netlify',
    after: [
      ['deploy'],
      ['api'],
      ['env:set'],
      ['env:unset'],
      ['env:import'],
      ['sites:create'],
      ['sites:delete'],
    ],
  },
  {
    tool: 'firebase',
    after: [
      ['deploy'],
      ['hosting:channel:deploy'],
      ['hosting:disable'],
      ['functions:delete'],
      ['firestore:delete'],
      ['database:set'],
      ['database:push'],
      ['database:update'],
      ['database:remove'],
      ['auth:import'],
      ['appdistribution:distribute'],
    ],
  },
  { tool: 'fly' },
  { tool: 'flyctl' },
  { tool: 'heroku' },
  { tool: 'railway' },
  { tool: 'surge' },
  { tool: 'eb' },
  { tool: 'serverless', after: [['deploy'], ['remove']] },
  { tool: 'sls', after: [['deploy'], ['remove']] },
  { tool: 'sam', after: [['deploy'], ['delete'], ['sync']] },
  { tool: 'cdk', after: [['deploy'], ['destroy'], ['bootstrap']] },
  { tool: 'amplify', after: [['publish'], ['push']] },
  // Cloud and cluster CLIs act on live accounts; none of their commands is a local check.
  { tool: 'aws' },
  { tool: 'gcloud' },
  { tool: 'gsutil' },
  { tool: 'az' },
  { tool: 'doctl' },
  { tool: 'kubectl' },
  { tool: 'oc' },
  {
    tool: 'helm',
    after: [['install'], ['upgrade'], ['uninstall'], ['delete'], ['rollback'], ['push']],
  },
  ...['terraform', 'tofu', 'terragrunt'].map((tool) => ({
    tool,
    after: [
      ['apply'],
      ['destroy'],
      ['import'],
      ['taint'],
      ['untaint'],
      ['state'],
      ['force-unlock'],
      ['workspace', 'new'],
      ['workspace', 'delete'],
      ['login'],
      ['logout'],
    ],
  })),
  {
    tool: 'pulumi',
    after: [
      ['up'],
      ['update'],
      ['destroy'],
      ['refresh'],
      ['import'],
      ['cancel'],
      ['state'],
      ['stack', 'init'],
      ['stack', 'rm'],
      ['config', 'set'],
      ['config', 'rm'],
      ['login'],
      ['logout'],
    ],
  },
];

// Task runners whose arguments name a script or target that may publish, release or
// deploy whatever its body: `npm run ci:publish`, `make release`, `mvn deploy`,
// `./gradlew publishToMavenCentral`, `nx run web:deploy`.
const TASK_RUNNERS: ReadonlySet<string> = new Set([
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'make',
  'just',
  'rake',
  'task',
  'mage',
  'invoke',
  'inv',
  'nox',
  'tox',
  'gulp',
  'grunt',
  'turbo',
  'nx',
  'lerna',
  'moon',
  'mvn',
  'mvnw',
  'gradle',
  'gradlew',
  'sbt',
]);
// Runners whose `-t` names a task target, not a test name (`nx run-many -t deploy`).
const TARGET_FLAG_RUNNERS: ReadonlySet<string> = new Set(['nx', 'turbo', 'lerna', 'moon']);
// `nx run-many --target=deploy`, `--targets=build,deploy`, `-t=deploy`.
const TARGET_FLAG_EQ_RE = /^(?:-t|--targets?)=(.*)$/;
// Task runners that read their own targets after `--` (`make -- release`) instead of
// forwarding everything after it to a script.
const NON_FORWARDING_TASK_RUNNERS: ReadonlySet<string> = new Set([
  'make',
  'just',
  'rake',
  'task',
  'mage',
  'invoke',
  'inv',
  'gulp',
  'grunt',
  'mvn',
  'mvnw',
  'gradle',
  'gradlew',
  'sbt',
]);
// Flags whose value names a workspace package, never a task: `pnpm --filter release-tools test`.
const WORKSPACE_SELECTOR_FLAGS: ReadonlySet<string> = new Set([
  '--filter',
  '-F',
  '--workspace',
  '--scope',
]);
// Short test-filter flags are booleans for many other tools (`make -k`, `npm -g`,
// `gradle -t`, `bash -k`), so their value is only skipped next to a test runner.
const LONG_TEST_FILTER_FLAGS: ReadonlySet<string> = new Set(
  [...TEST_NAME_FILTER_FLAGS].filter((flag) => flag.startsWith('--')),
);
const SHORT_TEST_FILTER_FLAGS: ReadonlySet<string> = new Set(
  [...TEST_NAME_FILTER_FLAGS].filter((flag) => !flag.startsWith('--')),
);
const TEST_RUNNER_NAMES: ReadonlySet<string> = new Set([
  'vitest',
  'jest',
  'mocha',
  'pytest',
  'py.test',
  'ava',
  'tape',
  'tap',
  'uvu',
  'jasmine',
  'playwright',
  'cypress',
]);
const RELEASE_WORD_RE = /^(?:pre|post)?(?:publish|release|deploy)$/;
// A script named for a check is a check, whatever else its name says: `test:release-notes`.
const CHECK_SCRIPT_FIRST_WORDS: ReadonlySet<string> = new Set([
  'test',
  'tests',
  'spec',
  'lint',
  'check',
  'typecheck',
  'format',
  'fmt',
]);

// Programs that run the script path they are given: `bash scripts/release.sh`.
const SCRIPT_INTERPRETERS: ReadonlySet<string> = new Set([
  'node',
  'nodejs',
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'ruby',
  'perl',
  'php',
  'pwsh',
  'powershell',
  'tsx',
  'ts-node',
  'bun',
  'deno',
  'npx',
  'bunx',
  'pnpx',
  'uvx',
  'source',
  '.',
]);
// `uv run scripts/release.py`, `pnpm exec ./scripts/deploy.sh`: the subcommand runs a
// script when one of these tools appears earlier in the command.
const SCRIPT_RUN_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['run', new Set(['uv', 'poetry', 'pdm', 'hatch', 'pipenv', 'deno', 'bun'])],
  ['exec', new Set(['npm', 'pnpm', 'yarn'])],
]);
// Interpreter and runner flags that take a value, which can sit between the program and
// the script it runs: `uv run --group dev scripts/release.py`, `node -r x scripts/a.js`.
// Shell `-o` (alone or bundled: `bash -euo pipefail`) takes one too; see SHELL_O_FLAG_RE.
const RUNNER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--group',
  '--only-group',
  '--no-group',
  '--with-editable',
  '--with-requirements',
  '--with',
  '--extra',
  '--project',
  '--directory',
  '--python',
  '-p',
  '--package',
  '--filter',
  '-F',
  '--workspace',
  '-C',
  '--cwd',
  '--dir',
  '--prefix',
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--conditions',
  '--env-file',
]);
const SHELL_O_FLAG_RE = /^-[A-Za-z]*o$/;
const TEST_DIR_SEGMENTS: ReadonlySet<string> = new Set(['test', 'tests', '__tests__', 'spec']);
const PYTEST_NAMES: ReadonlySet<string> = new Set(['pytest', 'py.test']);
const PYTHON_RE = /^python(?:\d+(?:\.\d+)?)?$/;

const MAX_SNIPPET_DEPTH = 3;

/**
 * True when a task, script or target name says it publishes, releases or deploys:
 * `release`, `ci:publish`, `docs-deploy`, `predeploy`, `publishToMavenLocal`. Names that
 * start with a check word (`test:release-notes`) are checks.
 */
export function isReleaseTaskName(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[\s:._/#-]+/)
    .filter((word) => word.length > 0);
  const [first] = words;
  if (first === undefined || CHECK_SCRIPT_FIRST_WORDS.has(first)) {
    return false;
  }
  return words.some((word) => RELEASE_WORD_RE.test(word));
}

function containsInOrder(tokens: readonly string[], words: readonly string[]): boolean {
  let next = 0;
  for (const token of tokens) {
    if (token === words[next]) {
      next += 1;
      if (next === words.length) {
        return true;
      }
    }
  }
  return false;
}

/** The program a command token names: `./node_modules/.bin/vercel`, `wrangler@3` -> its name. */
function commandName(token: string): string {
  return toolBasename(token).replace(/(?<=.)@[^@/]*$/, '');
}

/** True when a test runner (or a script's `--`) comes before `index`: `vitest -t sudo`. */
function inTestRunnerContext(tokens: readonly string[], index: number): boolean {
  for (let i = 0; i < index; i += 1) {
    const token = tokens[i];
    if (
      token !== undefined &&
      (token === '--' || token === '--test' || TEST_RUNNER_NAMES.has(commandName(token)))
    ) {
      return true;
    }
  }
  return false;
}

// True when the flag at `index` filters tests: long filter flags anywhere, short ones next
// to a test runner, and pytest's `-m` marker expression (not `python -m <module>`).
function isTestFilterFlag(flag: string, tokens: readonly string[], index: number): boolean {
  if (LONG_TEST_FILTER_FLAGS.has(flag)) {
    return true;
  }
  if (SHORT_TEST_FILTER_FLAGS.has(flag)) {
    return inTestRunnerContext(tokens, index);
  }
  return (
    flag === '-m' &&
    tokens.slice(0, index).some((token) => PYTEST_NAMES.has(commandName(token)))
  );
}

/**
 * True when the token at `index` is a test filter's value: `vitest -t sudo`,
 * `--grep publish`, `pytest -m "not aws"`, or a joined `--grep="git push"`.
 */
function isFilterFlagValue(tokens: readonly string[], index: number): boolean {
  const token = tokens[index];
  if (token?.startsWith('-') && token.includes('=')) {
    return isTestFilterFlag(token.slice(0, token.indexOf('=')), tokens, index);
  }
  const previous = tokens[index - 1];
  return previous !== undefined && isTestFilterFlag(previous, tokens, index - 1);
}

/**
 * The arguments of the tool at `index`, without the values of flags that take a test or
 * package name. They end at `--` (after it they belong to the script or runner), except
 * for task runners that read their own targets after it (`make -- release`).
 */
function toolArguments(tokens: readonly string[], index: number, tool: string): string[] {
  const stopAtDoubleDash = !NON_FORWARDING_TASK_RUNNERS.has(tool);
  const skipsFilterValues = !TARGET_FLAG_RUNNERS.has(tool);
  const args: string[] = [];
  for (let i = index + 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined || (token === '--' && stopAtDoubleDash)) {
      break;
    }
    args.push(token);
    if (WORKSPACE_SELECTOR_FLAGS.has(token) || (skipsFilterValues && isTestFilterFlag(token, tokens, i))) {
      i += 1;
    }
  }
  return args;
}

/** The task or target names among a task runner's arguments: `ci:publish`, `--target=deploy`. */
function taskNames(args: readonly string[], tool: string): string[] {
  const names: string[] = [];
  for (const arg of args) {
    if (arg.startsWith('-')) {
      const targets = TARGET_FLAG_RUNNERS.has(tool) ? TARGET_FLAG_EQ_RE.exec(arg)?.[1] : undefined;
      if (targets !== undefined) {
        names.push(...targets.split(','));
      }
      continue;
    }
    // turbo's `web#deploy` / `@org/web#deploy` and nx's `@org/web:deploy` name a package's task.
    let task = arg;
    if (TARGET_FLAG_RUNNERS.has(tool) && arg.includes('#')) {
      task = arg.slice(arg.lastIndexOf('#') + 1);
    } else if ((tool === 'nx' || tool === 'moon') && /[/\\]/.test(arg) && arg.includes(':')) {
      task = arg.slice(arg.lastIndexOf(':') + 1);
    }
    if (!/[/\\]/.test(task)) {
      names.push(...task.split(','));
    }
  }
  return names;
}

/**
 * True when `token` can be a program name here. A path argument (`vitest run test/sudo`)
 * is not one, unless it is the command itself, a scoped package (`npx @vscode/vsce@2`), or
 * written as an explicit path to run.
 */
function isCommandToken(token: string, index: number): boolean {
  if (token.length === 0 || token.startsWith('-')) {
    return false;
  }
  if (index === 0 || !/[/\\]/.test(token) || /^@[\w.-]+\/[\w.-]+(?:@[^\s/]*)?$/.test(token)) {
    return true;
  }
  return /^(?:\.{1,2}[/\\]|[/\\]|~[/\\]|node_modules[/\\])/.test(token);
}

function isScriptInterpreter(tokens: readonly string[], index: number): boolean {
  const token = tokens[index];
  if (token === undefined) {
    return false;
  }
  const name = commandName(token);
  if (SCRIPT_INTERPRETERS.has(name) || PYTHON_RE.test(name)) {
    return true;
  }
  const owners = SCRIPT_RUN_SUBCOMMANDS.get(token);
  return (
    owners !== undefined &&
    tokens.slice(0, index).some((earlier) => owners.has(commandName(earlier)))
  );
}

/**
 * True when the token at `index` is a script path that something runs: the command
 * itself (`./scripts/deploy.sh`), or the first argument of an interpreter, past its flags
 * and their values (`uv run --group dev scripts/release.py`).
 */
function isRunScriptPosition(tokens: readonly string[], index: number): boolean {
  for (let i = index - 1; i >= 0; i -= 1) {
    const previous = tokens[i];
    if (previous === undefined) {
      continue;
    }
    if (isScriptInterpreter(tokens, i)) {
      return true;
    }
    const beforePrevious = tokens[i - 1] ?? '';
    if (
      previous.startsWith('-') ||
      ENV_ASSIGNMENT_RE.test(previous) ||
      RUNNER_VALUE_FLAGS.has(beforePrevious) ||
      SHELL_O_FLAG_RE.test(beforePrevious)
    ) {
      continue;
    }
    return false;
  }
  // The command itself, behind nothing but `VAR=value` assignments.
  return tokens.slice(0, index).every((token) => ENV_ASSIGNMENT_RE.test(token));
}

function isReleaseScriptPath(token: string): boolean {
  const segments = token.replace(/\\/g, '/').split('/');
  const base = segments[segments.length - 1] ?? '';
  if (isTestFileName(base) || segments.slice(0, -1).some((seg) => TEST_DIR_SEGMENTS.has(seg))) {
    return false;
  }
  const stem = base.replace(/\.[A-Za-z0-9]+$/, '');
  return stem !== base || segments.length > 1 ? isReleaseTaskName(stem) : false;
}

/**
 * The commands in a quoted shell snippet (`sh -c 'cd pkg && npm "publish"'`): one word
 * list per clause between separators, with quote characters removed.
 */
function snippetClauses(snippet: string): string[][] {
  return snippet
    .split(/&&|\|\||[;|&\n()`]/)
    .map((clause) =>
      clause
        .replace(/['"]/g, '')
        .split(/\s+/)
        .filter((word) => word.length > 0),
    )
    .filter((words) => words.length > 0);
}

function refusalReasonForTokens(tokens: readonly string[], depth: number): string | null {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    // Filter values and workspace names are not commands: `--grep publish`, `--filter @org/aws`.
    if (
      token === undefined ||
      isFilterFlagValue(tokens, i) ||
      WORKSPACE_SELECTOR_FLAGS.has(tokens[i - 1] ?? '')
    ) {
      continue;
    }

    // A quoted shell snippet (`bash -c "npm publish"`) holds commands of its own.
    if (/[\s;&|]/.test(token)) {
      if (depth < MAX_SNIPPET_DEPTH) {
        for (const clause of snippetClauses(token)) {
          const reason = refusalReasonForTokens(clause, depth + 1);
          if (reason !== null) {
            return reason;
          }
        }
      }
      continue;
    }

    if (!token.startsWith('-') && isRunScriptPosition(tokens, i) && isReleaseScriptPath(token)) {
      return `Preflight never runs publish, release or deploy scripts locally ("${token}"), even when CI runs them: they would act with your own credentials`;
    }

    if (!isCommandToken(token, i)) {
      continue;
    }
    const name = commandName(token);
    const args = toolArguments(tokens, i, name);

    for (const rule of NEVER_RUN_LOCALLY_RULES) {
      if (rule.tool !== name) {
        continue;
      }
      const refused =
        rule.refuses !== undefined
          ? rule.refuses(args)
          : rule.after === undefined || rule.after.some((words) => containsInOrder(args, words));
      if (refused) {
        return `Preflight never runs publish, release, deploy, write or privileged commands locally ("${name}" rule), even when CI runs them: they would act with your own credentials`;
      }
    }

    if (TASK_RUNNERS.has(name)) {
      const task = taskNames(args, name).find(
        (arg) => !isTestFileName(arg) && isReleaseTaskName(arg),
      );
      if (task !== undefined) {
        return `Preflight never runs publish, release or deploy scripts locally ("${name} ... ${task}"), even when CI runs them: they would act with your own credentials`;
      }
    }
  }
  return null;
}

/**
 * A refusal reason when `tokens` (an already tokenized candidate command) publishes,
 * releases, deploys, writes to a remote service or escalates privileges; null otherwise.
 */
export function neverRunLocallyReason(tokens: readonly string[]): string | null {
  return refusalReasonForTokens(tokens, 0);
}
