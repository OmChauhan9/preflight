import { posix as posixPath } from 'node:path';

interface NeverRunRule {
  /** Basename of the tool token (`npm`, `./node_modules/.bin/semantic-release`, ...). */
  tool: string;
  /**
   * Refuse when every word of any one of these sequences appears, in order, somewhere after
   * the tool token (flags may sit in between: `npm --workspace pkg publish`). Omitted:
   * the tool alone is enough.
   */
  after?: readonly (readonly string[])[];
}

const PACKAGE_REGISTRY_WORDS = [['publish'], ['unpublish'], ['dist-tag'], ['deprecate']];

/**
 * Commands Preflight never runs, even when a CI workflow runs exactly the same command.
 * CI runs release, deploy and privileged steps with its own scoped secrets and only on the
 * right branch; Preflight would run them on the developer's machine with the developer's
 * own credentials (npm token, git remote, gh login, docker login, cloud CLIs), where they
 * publish packages, push code, merge PRs or need root. Matching is token based and also
 * finds the tool behind wrappers such as `npx`, `pnpm exec`, `uvx` or `python -m`.
 */
export const NEVER_RUN_LOCALLY_RULES: readonly NeverRunRule[] = [
  // Privilege escalation.
  { tool: 'sudo' },
  { tool: 'doas' },
  // JavaScript package registries (`npm stage publish`, `yarn npm publish` included).
  { tool: 'npm', after: PACKAGE_REGISTRY_WORDS },
  { tool: 'pnpm', after: PACKAGE_REGISTRY_WORDS },
  { tool: 'yarn', after: PACKAGE_REGISTRY_WORDS },
  { tool: 'bun', after: PACKAGE_REGISTRY_WORDS },
  { tool: 'changeset', after: [['publish']] },
  { tool: 'lerna', after: [['publish']] },
  { tool: 'nx', after: [['release']] },
  { tool: 'jsr', after: [['publish']] },
  { tool: 'deno', after: [['publish']] },
  { tool: 'pkg-pr-new', after: [['publish']] },
  { tool: 'semantic-release' },
  { tool: 'release-it' },
  // Editor extension marketplaces.
  { tool: 'vsce', after: [['publish']] },
  { tool: 'ovsx', after: [['publish']] },
  // Other package registries.
  { tool: 'twine', after: [['upload']] },
  { tool: 'poetry', after: [['publish']] },
  { tool: 'uv', after: [['publish']] },
  { tool: 'pdm', after: [['publish']] },
  { tool: 'hatch', after: [['publish']] },
  { tool: 'flit', after: [['publish']] },
  { tool: 'cargo', after: [['publish']] },
  { tool: 'gem', after: [['push']] },
  { tool: 'dotnet', after: [['nuget', 'push']] },
  { tool: 'goreleaser' },
  // Git hosting: pushes, tags, releases, merges, remote workflow runs.
  { tool: 'git', after: [['push'], ['tag']] },
  { tool: 'gh', after: [['release'], ['pr', 'merge'], ['workflow', 'run']] },
  // Container registries.
  { tool: 'docker', after: [['push'], ['login'], ['--push']] },
  { tool: 'podman', after: [['push'], ['login']] },
];

// Package scripts and task-runner targets that publish, release or deploy, whatever their
// body: `npm run release`, `pnpm deploy:prod`, `yarn publish`, `make release`.
const RELEASE_TASK_NAME_RE = /^(?:pre|post)?(?:publish|release|deploy)(?:[:._-].*)?$/i;
const TASK_RUNNERS: ReadonlySet<string> = new Set([
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'make',
  'just',
  'rake',
]);
// A test file can be named after a release word (`release.test.ts`); that is not a task.
const TEST_FILE_NAME_RE = /\.(?:test|spec)\.[^./]+$|^test_.*\.py$|_test\.py$/i;

function toolName(token: string): string {
  return posixPath.basename(token.replace(/\\/g, '/'));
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

/**
 * A refusal reason when `tokens` (an already tokenized candidate command) publishes,
 * releases, deploys or escalates privileges; null otherwise.
 */
export function neverRunLocallyReason(tokens: readonly string[]): string | null {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) {
      continue;
    }
    const name = toolName(token);
    const rest = tokens.slice(i + 1);

    for (const rule of NEVER_RUN_LOCALLY_RULES) {
      if (rule.tool !== name) {
        continue;
      }
      if (rule.after === undefined || rule.after.some((words) => containsInOrder(rest, words))) {
        return `Preflight never runs publish, release, deploy or privileged commands locally ("${name}" rule), even when CI runs them: they would act with your own credentials`;
      }
    }

    if (TASK_RUNNERS.has(name)) {
      const separator = rest.indexOf('--');
      const beforeSeparator = separator === -1 ? rest : rest.slice(0, separator);
      const task = beforeSeparator.find(
        (arg) =>
          !arg.startsWith('-') &&
          !arg.includes('/') &&
          RELEASE_TASK_NAME_RE.test(arg) &&
          !TEST_FILE_NAME_RE.test(arg),
      );
      if (task !== undefined) {
        return `Preflight never runs publish, release or deploy scripts locally ("${name} ... ${task}"), even when CI runs them: they would act with your own credentials`;
      }
    }
  }
  return null;
}
