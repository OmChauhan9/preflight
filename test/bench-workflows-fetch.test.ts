import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertCacheOutsideRepo,
  assertGhReady,
  BenchWorkflowFetchError,
  defaultWorkflowsCacheDir,
  fetchRepoWorkflows,
  GhCommandError,
  prefetchRepoWorkflows,
  workflowRequestKey,
  type GhExecFn,
} from '../src/bench/workflows-fetch.js';

const SHA_A = '5ebf19adabb6e0741eda1fecadecee9f6543ba49';
const SHA_B = '0dee2c52c7c873498f8ed7d8ee4ddd0a04d3ada8';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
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

interface FakeRepoTree {
  /** `name -> content` of the files returned for `.github/workflows` at the ref. */
  files: Record<string, string>;
  /** Extra raw entries merged into the directory listing (directories, odd names). */
  extraEntries?: Array<Record<string, unknown>>;
}

interface FakeGh {
  exec: GhExecFn;
  calls: string[][];
  endpoints: () => string[];
}

function ghNotFound(message = 'gh: Not Found (HTTP 404)'): GhCommandError {
  return new GhCommandError(message, { exitCode: 1, stderr: message });
}

/** A scripted stand-in for `gh`: answers the contents API for the given `repo@sha` trees. */
function makeFakeGh(trees: Record<string, FakeRepoTree>): FakeGh {
  const calls: string[][] = [];
  const exec: GhExecFn = (args) => {
    calls.push([...args]);
    const endpoint = args[args.length - 1] ?? '';
    if (endpoint === 'rate_limit') {
      return Promise.resolve('{"resources":{}}');
    }
    const match = /^repos\/([^/]+\/[^/]+)\/contents\/\.github\/workflows(?:\/([^?]+))?\?ref=(.+)$/.exec(
      endpoint,
    );
    if (match === null) {
      return Promise.reject(new Error(`unexpected gh call: ${args.join(' ')}`));
    }
    const [, repo, encodedName, sha] = match;
    const tree = trees[`${repo ?? ''}@${sha ?? ''}`];
    if (tree === undefined) {
      return Promise.reject(ghNotFound());
    }
    if (encodedName === undefined) {
      const entries: Array<Record<string, unknown>> = [
        ...Object.keys(tree.files).map((name) => ({
          name,
          type: 'file',
          path: `.github/workflows/${name}`,
        })),
        ...(tree.extraEntries ?? []),
      ];
      return Promise.resolve(JSON.stringify(entries));
    }
    const content = tree.files[decodeURIComponent(encodedName)];
    return content === undefined
      ? Promise.reject(ghNotFound())
      : Promise.resolve(content);
  };
  return { exec, calls, endpoints: () => calls.map((call) => call[call.length - 1] ?? '') };
}

const CI_YAML = 'name: CI\njobs:\n  test:\n    steps:\n      - run: npm test\n';
const LINT_YAML = 'name: Lint\njobs:\n  lint:\n    steps:\n      - run: npm run lint\n';

describe('fetchRepoWorkflows', () => {
  it('lists .github/workflows at the sha, fetches every yml/yaml file, and caches them outside the repo', async () => {
    const cacheDir = createTempDir('preflight-wf-cache-');
    const gh = makeFakeGh({
      [`expressjs/express@${SHA_A}`]: {
        files: { 'ci.yml': CI_YAML, 'lint.yaml': LINT_YAML, 'README.md': '# not a workflow' },
        extraEntries: [{ name: 'nested', type: 'dir', path: '.github/workflows/nested' }],
      },
    });

    const result = await fetchRepoWorkflows({
      repo: 'expressjs/express',
      sha: SHA_A,
      cacheDir,
      ghExec: gh.exec,
    });

    expect(result.source).toBe('gh');
    expect(result.files.map((file) => file.name)).toEqual(['ci.yml', 'lint.yaml']);
    expect(result.files.map((file) => file.path)).toEqual([
      '.github/workflows/ci.yml',
      '.github/workflows/lint.yaml',
    ]);
    expect(result.files[0]?.content).toBe(CI_YAML);

    // Only read-only GETs of the contents API: one listing + one raw fetch per yaml file.
    expect(gh.endpoints()).toEqual([
      `repos/expressjs/express/contents/.github/workflows?ref=${SHA_A}`,
      `repos/expressjs/express/contents/.github/workflows/ci.yml?ref=${SHA_A}`,
      `repos/expressjs/express/contents/.github/workflows/lint.yaml?ref=${SHA_A}`,
    ]);
    for (const call of gh.calls) {
      expect(call[0]).toBe('api');
      expect(call).not.toContain('--method');
      expect(call).not.toContain('-X');
      expect(call).not.toContain('--input');
      expect(call).not.toContain('-f');
      expect(call).not.toContain('-F');
    }

    const shaDir = path.join(cacheDir, 'expressjs', 'express', SHA_A);
    expect(readFileSync(path.join(shaDir, 'ci.yml'), 'utf8')).toBe(CI_YAML);
    expect(readFileSync(path.join(shaDir, 'lint.yaml'), 'utf8')).toBe(LINT_YAML);
    expect(existsSync(path.join(shaDir, 'README.md'))).toBe(false);
    const manifest = JSON.parse(readFileSync(path.join(shaDir, 'manifest.json'), 'utf8')) as {
      repo: string;
      sha: string;
      files: string[];
    };
    expect(manifest.repo).toBe('expressjs/express');
    expect(manifest.sha).toBe(SHA_A);
    expect(manifest.files).toEqual(['ci.yml', 'lint.yaml']);
  });

  it('serves a second request from the cache without calling gh', async () => {
    const cacheDir = createTempDir('preflight-wf-cache-');
    const gh = makeFakeGh({ [`expressjs/express@${SHA_A}`]: { files: { 'ci.yml': CI_YAML } } });
    await fetchRepoWorkflows({ repo: 'expressjs/express', sha: SHA_A, cacheDir, ghExec: gh.exec });
    const callsAfterFirst = gh.calls.length;

    const failingGh: GhExecFn = () => Promise.reject(new Error('gh must not be called on a cache hit'));
    const second = await fetchRepoWorkflows({
      repo: 'expressjs/express',
      sha: SHA_A,
      cacheDir,
      ghExec: failingGh,
    });

    expect(callsAfterFirst).toBeGreaterThan(0);
    expect(second.source).toBe('cache');
    expect(second.files.map((file) => [file.name, file.content])).toEqual([['ci.yml', CI_YAML]]);
  });

  it('keys the cache by repo and sha, so another sha of the same repo is fetched separately', async () => {
    const cacheDir = createTempDir('preflight-wf-cache-');
    const gh = makeFakeGh({
      [`expressjs/express@${SHA_A}`]: { files: { 'ci.yml': CI_YAML } },
      [`expressjs/express@${SHA_B}`]: { files: { 'ci.yml': LINT_YAML } },
    });

    const a = await fetchRepoWorkflows({ repo: 'expressjs/express', sha: SHA_A, cacheDir, ghExec: gh.exec });
    const b = await fetchRepoWorkflows({ repo: 'expressjs/express', sha: SHA_B, cacheDir, ghExec: gh.exec });

    expect(a.files[0]?.content).toBe(CI_YAML);
    expect(b.files[0]?.content).toBe(LINT_YAML);
    expect(existsSync(path.join(cacheDir, 'expressjs', 'express', SHA_B, 'manifest.json'))).toBe(true);
  });

  it('treats a cache whose listed file is missing as a miss and refetches', async () => {
    const cacheDir = createTempDir('preflight-wf-cache-');
    const gh = makeFakeGh({ [`expressjs/express@${SHA_A}`]: { files: { 'ci.yml': CI_YAML } } });
    await fetchRepoWorkflows({ repo: 'expressjs/express', sha: SHA_A, cacheDir, ghExec: gh.exec });
    rmSync(path.join(cacheDir, 'expressjs', 'express', SHA_A, 'ci.yml'));

    const again = await fetchRepoWorkflows({
      repo: 'expressjs/express',
      sha: SHA_A,
      cacheDir,
      ghExec: gh.exec,
    });

    expect(again.source).toBe('gh');
    expect(again.files[0]?.content).toBe(CI_YAML);
  });

  it('treats a cache whose manifest belongs to another repo or sha as a miss', async () => {
    const cacheDir = createTempDir('preflight-wf-cache-');
    const shaDir = path.join(cacheDir, 'expressjs', 'express', SHA_A);
    mkdirSync(shaDir, { recursive: true });
    writeFileSync(path.join(shaDir, 'ci.yml'), 'poisoned: true\n', 'utf8');
    writeFileSync(
      path.join(shaDir, 'manifest.json'),
      JSON.stringify({ version: 1, repo: 'evil/repo', sha: SHA_B, files: ['ci.yml'] }),
      'utf8',
    );
    const gh = makeFakeGh({ [`expressjs/express@${SHA_A}`]: { files: { 'ci.yml': CI_YAML } } });

    const result = await fetchRepoWorkflows({
      repo: 'expressjs/express',
      sha: SHA_A,
      cacheDir,
      ghExec: gh.exec,
    });

    expect(result.source).toBe('gh');
    expect(result.files[0]?.content).toBe(CI_YAML);
  });

  it('returns no files (and does not cache) when the repo has no .github/workflows at that sha', async () => {
    const cacheDir = createTempDir('preflight-wf-cache-');
    const gh = makeFakeGh({});

    const result = await fetchRepoWorkflows({
      repo: 'expressjs/express',
      sha: SHA_A,
      cacheDir,
      ghExec: gh.exec,
    });

    expect(result.files).toEqual([]);
    expect(existsSync(path.join(cacheDir, 'expressjs', 'express', SHA_A))).toBe(false);
  });

  it('fails clearly when the sha does not exist in the repo', async () => {
    const cacheDir = createTempDir('preflight-wf-cache-');
    const exec: GhExecFn = () =>
      Promise.reject(
        new GhCommandError('gh: No commit found for the ref deadbeef (HTTP 404)', {
          exitCode: 1,
          stderr: 'gh: No commit found for the ref deadbeef (HTTP 404)',
        }),
      );

    await expect(
      fetchRepoWorkflows({ repo: 'expressjs/express', sha: SHA_A, cacheDir, ghExec: exec }),
    ).rejects.toThrow(/expressjs\/express@5ebf19ad.*No commit found/s);
  });

  it('surfaces non-404 gh failures (rate limit, network) as BenchWorkflowFetchError and caches nothing', async () => {
    const cacheDir = createTempDir('preflight-wf-cache-');
    const exec: GhExecFn = () =>
      Promise.reject(
        new GhCommandError('gh: API rate limit exceeded (HTTP 403)', {
          exitCode: 1,
          stderr: 'gh: API rate limit exceeded (HTTP 403)',
        }),
      );

    const attempt = fetchRepoWorkflows({ repo: 'expressjs/express', sha: SHA_A, cacheDir, ghExec: exec });
    await expect(attempt).rejects.toBeInstanceOf(BenchWorkflowFetchError);
    await expect(attempt).rejects.toThrow(/rate limit/);
    expect(existsSync(path.join(cacheDir, 'expressjs'))).toBe(false);
  });

  it('rejects workflow file names that could escape the cache directory', async () => {
    const cacheDir = createTempDir('preflight-wf-cache-');
    const gh = makeFakeGh({
      [`expressjs/express@${SHA_A}`]: {
        files: {},
        extraEntries: [{ name: '../../escape.yml', type: 'file', path: '.github/workflows/../../escape.yml' }],
      },
    });

    await expect(
      fetchRepoWorkflows({ repo: 'expressjs/express', sha: SHA_A, cacheDir, ghExec: gh.exec }),
    ).rejects.toThrow(/unsafe workflow file name/i);
    expect(existsSync(path.join(cacheDir, 'escape.yml'))).toBe(false);
    expect(existsSync(path.join(path.dirname(cacheDir), 'escape.yml'))).toBe(false);
  });

  it('rejects malformed repo and sha values before calling gh or touching the cache', async () => {
    const cacheDir = createTempDir('preflight-wf-cache-');
    const gh = makeFakeGh({});

    await expect(
      fetchRepoWorkflows({ repo: '../../etc', sha: SHA_A, cacheDir, ghExec: gh.exec }),
    ).rejects.toThrow(/invalid repo/i);
    await expect(
      fetchRepoWorkflows({ repo: 'expressjs/express', sha: '../x', cacheDir, ghExec: gh.exec }),
    ).rejects.toThrow(/invalid sha/i);
    await expect(
      fetchRepoWorkflows({ repo: 'expressjs/express', sha: 'main', cacheDir, ghExec: gh.exec }),
    ).rejects.toThrow(/invalid sha/i);
    expect(gh.calls).toHaveLength(0);
  });
});

describe('assertGhReady', () => {
  it('passes when gh can reach the API', async () => {
    const gh = makeFakeGh({});
    await expect(assertGhReady(gh.exec)).resolves.toBeUndefined();
    expect(gh.endpoints()).toEqual(['rate_limit']);
  });

  it('fails with an install hint when gh is not on PATH', async () => {
    const exec: GhExecFn = () =>
      Promise.reject(new GhCommandError('spawn gh ENOENT', { exitCode: null, stderr: '', code: 'ENOENT' }));
    await expect(assertGhReady(exec)).rejects.toThrow(/GitHub CLI \(`gh`\) was not found/);
    await expect(assertGhReady(exec)).rejects.toThrow(/https:\/\/cli\.github\.com/);
  });

  it('fails with a login hint when gh is not authenticated (exit 4)', async () => {
    const exec: GhExecFn = () =>
      Promise.reject(
        new GhCommandError('gh failed', {
          exitCode: 4,
          stderr: 'To get started with GitHub CLI, please run:  gh auth login',
        }),
      );
    await expect(assertGhReady(exec)).rejects.toThrow(/not authenticated/i);
    await expect(assertGhReady(exec)).rejects.toThrow(/gh auth login/);
  });

  it('fails with a login hint when the token is rejected (HTTP 401)', async () => {
    const exec: GhExecFn = () =>
      Promise.reject(
        new GhCommandError('gh: Bad credentials (HTTP 401)', {
          exitCode: 1,
          stderr: 'gh: Bad credentials (HTTP 401)',
        }),
      );
    await expect(assertGhReady(exec)).rejects.toThrow(/not authenticated/i);
  });

  it('reports other failures (offline) with the gh message instead of a login hint', async () => {
    const exec: GhExecFn = () =>
      Promise.reject(
        new GhCommandError('dial tcp: lookup api.github.com: no such host', {
          exitCode: 1,
          stderr: 'dial tcp: lookup api.github.com: no such host',
        }),
      );
    await expect(assertGhReady(exec)).rejects.toThrow(/could not reach the GitHub API/i);
    await expect(assertGhReady(exec)).rejects.toThrow(/no such host/);
  });
});

describe('prefetchRepoWorkflows', () => {
  it('fetches each distinct repo@sha once, probes gh once, and keys results by workflowRequestKey', async () => {
    const cacheDir = createTempDir('preflight-wf-cache-');
    const gh = makeFakeGh({
      [`expressjs/express@${SHA_A}`]: { files: { 'ci.yml': CI_YAML } },
      [`expressjs/express@${SHA_B}`]: { files: { 'ci.yml': LINT_YAML } },
    });

    const result = await prefetchRepoWorkflows(
      [
        { repo: 'expressjs/express', sha: SHA_A },
        { repo: 'expressjs/express', sha: SHA_B },
        { repo: 'expressjs/express', sha: SHA_A },
      ],
      { cacheDir, ghExec: gh.exec },
    );

    expect(result.size).toBe(2);
    expect(result.get(workflowRequestKey('expressjs/express', SHA_A))?.files[0]?.content).toBe(CI_YAML);
    expect(result.get(workflowRequestKey('expressjs/express', SHA_B))?.files[0]?.content).toBe(LINT_YAML);
    expect(gh.endpoints().filter((endpoint) => endpoint === 'rate_limit')).toHaveLength(1);
    expect(
      gh.endpoints().filter((endpoint) => endpoint.endsWith(`workflows?ref=${SHA_A}`)),
    ).toHaveLength(1);
  });

  it('does not need gh at all when every request is already cached', async () => {
    const cacheDir = createTempDir('preflight-wf-cache-');
    const warm = makeFakeGh({ [`expressjs/express@${SHA_A}`]: { files: { 'ci.yml': CI_YAML } } });
    await prefetchRepoWorkflows([{ repo: 'expressjs/express', sha: SHA_A }], {
      cacheDir,
      ghExec: warm.exec,
    });

    const missingGh: GhExecFn = () =>
      Promise.reject(new GhCommandError('spawn gh ENOENT', { exitCode: null, stderr: '', code: 'ENOENT' }));
    const result = await prefetchRepoWorkflows([{ repo: 'expressjs/express', sha: SHA_A }], {
      cacheDir,
      ghExec: missingGh,
    });

    expect(result.get(workflowRequestKey('expressjs/express', SHA_A))?.source).toBe('cache');
  });

  it('fails before fetching anything when gh is missing and a request is uncached', async () => {
    const cacheDir = createTempDir('preflight-wf-cache-');
    const calls: string[][] = [];
    const missingGh: GhExecFn = (args) => {
      calls.push([...args]);
      return Promise.reject(
        new GhCommandError('spawn gh ENOENT', { exitCode: null, stderr: '', code: 'ENOENT' }),
      );
    };

    await expect(
      prefetchRepoWorkflows([{ repo: 'expressjs/express', sha: SHA_A }], { cacheDir, ghExec: missingGh }),
    ).rejects.toThrow(/GitHub CLI \(`gh`\) was not found/);
    expect(calls).toHaveLength(1);
  });

  it('names the failing repo@sha when one fetch fails', async () => {
    const cacheDir = createTempDir('preflight-wf-cache-');
    const gh = makeFakeGh({ [`expressjs/express@${SHA_A}`]: { files: { 'ci.yml': CI_YAML } } });
    const failing: GhExecFn = (args) => {
      const endpoint = args[args.length - 1] ?? '';
      if (endpoint.includes(SHA_B)) {
        return Promise.reject(
          new GhCommandError('gh: Server Error (HTTP 500)', { exitCode: 1, stderr: 'gh: Server Error (HTTP 500)' }),
        );
      }
      return gh.exec(args);
    };

    await expect(
      prefetchRepoWorkflows(
        [
          { repo: 'expressjs/express', sha: SHA_A },
          { repo: 'expressjs/express', sha: SHA_B },
        ],
        { cacheDir, ghExec: failing },
      ),
    ).rejects.toThrow(/expressjs\/express@0dee2c52.*HTTP 500/s);
  });
});

describe('cache directory resolution', () => {
  it('defaults to ~/.cache/preflight-bench, outside any repository', () => {
    expect(defaultWorkflowsCacheDir()).toBe(path.join(homedir(), '.cache', 'preflight-bench'));
    expect(defaultWorkflowsCacheDir('/home/someone')).toBe(
      path.join('/home/someone', '.cache', 'preflight-bench'),
    );
  });

  it('refuses a cache directory inside the working tree so third-party files are never committed', () => {
    const repo = createTempDir('preflight-wf-repo-');
    expect(() => assertCacheOutsideRepo(path.join(repo, 'bench', 'cache'), repo)).toThrow(
      /inside the repository/i,
    );
    expect(() => assertCacheOutsideRepo(repo, repo)).toThrow(/inside the repository/i);
    expect(() => assertCacheOutsideRepo(path.join(createTempDir('preflight-wf-other-'), 'cache'), repo)).not.toThrow();
    // A sibling whose name merely starts with the repo dir name is outside it.
    expect(() => assertCacheOutsideRepo(`${repo}-cache`, repo)).not.toThrow();
  });
});
