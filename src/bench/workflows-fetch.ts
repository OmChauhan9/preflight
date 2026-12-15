import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { buildSanitizedChildEnv } from '../verify/runner.js';

/**
 * Fetches a repository's `.github/workflows/*.yml` files at an exact commit with read-only
 * `gh api` GETs of the GitHub contents API, and caches them OUTSIDE the repository
 * (default `~/.cache/preflight-bench/<owner>/<repo>/<sha>/`). Fetched third-party files are
 * never written under the project tree and must never be committed.
 */

const CACHE_MANIFEST_NAME = 'manifest.json';
const CACHE_MANIFEST_VERSION = 1;
const GH_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const GH_TIMEOUT_MS = 120_000;
const DEFAULT_FETCH_CONCURRENCY = 4;

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_RE = /^[0-9a-f]{7,64}$/;
const WORKFLOW_EXTENSION_RE = /\.ya?ml$/i;

/** Runs `gh <args>` and resolves with stdout; rejects with {@link GhCommandError}. */
export type GhExecFn = (args: readonly string[]) => Promise<string>;

export interface GhCommandErrorDetails {
  exitCode: number | null;
  stderr: string;
  /** Node error code such as `ENOENT` when `gh` could not be started. */
  code?: string;
}

export class GhCommandError extends Error {
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly code: string | undefined;

  constructor(message: string, details: GhCommandErrorDetails) {
    super(message);
    this.name = 'GhCommandError';
    this.exitCode = details.exitCode;
    this.stderr = details.stderr;
    this.code = details.code;
  }
}

export class BenchWorkflowFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BenchWorkflowFetchError';
  }
}

export interface WorkflowFile {
  /** Base file name, e.g. `ci.yml`. */
  name: string;
  /** Repository-relative path, e.g. `.github/workflows/ci.yml`. */
  path: string;
  content: string;
}

export interface WorkflowRequest {
  repo: string;
  sha: string;
}

export interface RepoWorkflows extends WorkflowRequest {
  files: WorkflowFile[];
  source: 'cache' | 'gh';
}

export interface FetchRepoWorkflowsOptions extends WorkflowRequest {
  cacheDir: string;
  ghExec?: GhExecFn;
}

export interface PrefetchOptions {
  cacheDir: string;
  ghExec?: GhExecFn;
  concurrency?: number;
}

export function workflowRequestKey(repo: string, sha: string): string {
  return `${repo}@${sha}`;
}

export function defaultWorkflowsCacheDir(home: string = homedir()): string {
  return path.join(home, '.cache', 'preflight-bench');
}

export const defaultGhExec: GhExecFn = (args) =>
  new Promise<string>((resolve, reject) => {
    execFile(
      'gh',
      [...args],
      {
        encoding: 'utf8',
        maxBuffer: GH_MAX_BUFFER_BYTES,
        timeout: GH_TIMEOUT_MS,
        // gh needs its own login, never the LLM API keys.
        env: buildSanitizedChildEnv(),
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(stdout);
          return;
        }
        const errnoCode: unknown = (error as NodeJS.ErrnoException).code;
        const trimmedStderr = typeof stderr === 'string' ? stderr.trim() : '';
        reject(
          new GhCommandError(trimmedStderr.length > 0 ? trimmedStderr : error.message, {
            exitCode: typeof errnoCode === 'number' ? errnoCode : null,
            stderr: trimmedStderr,
            ...(typeof errnoCode === 'string' ? { code: errnoCode } : {}),
          }),
        );
      },
    );
  });

function ghFailureText(error: unknown): string {
  if (error instanceof GhCommandError) {
    return error.stderr.length > 0 ? error.stderr : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Fails with a clear, actionable error unless `gh` is installed, authenticated, and able to
 * reach the GitHub API. Uses `gh api rate_limit`, which is free and not rate limited.
 */
export async function assertGhReady(ghExec: GhExecFn = defaultGhExec): Promise<void> {
  try {
    await ghExec(['api', 'rate_limit']);
  } catch (error: unknown) {
    if (error instanceof GhCommandError && error.code === 'ENOENT') {
      throw new BenchWorkflowFetchError(
        'GitHub CLI (`gh`) was not found on PATH. The bench fetches each case\'s workflow files with read-only `gh api` requests: install it from https://cli.github.com/ and run `gh auth login`. ' +
          'Pass `--baseline table` only to use the legacy hand-written command table.',
      );
    }
    const text = ghFailureText(error);
    const unauthenticated =
      (error instanceof GhCommandError && error.exitCode === 4) ||
      /gh auth login|HTTP 401|Bad credentials|not logged in/i.test(text);
    if (unauthenticated) {
      throw new BenchWorkflowFetchError(
        'GitHub CLI (`gh`) is not authenticated. Run `gh auth login` (or set GH_TOKEN) so the bench can fetch each case\'s workflow files with read-only `gh api` requests. ' +
          `gh said: ${text}`,
      );
    }
    throw new BenchWorkflowFetchError(
      `GitHub CLI (\`gh\`) could not reach the GitHub API: ${text}`,
    );
  }
}

function assertValidRequest(request: WorkflowRequest): void {
  const segments = request.repo.split('/');
  if (
    !REPO_RE.test(request.repo) ||
    segments.some((segment) => segment === '.' || segment === '..')
  ) {
    throw new BenchWorkflowFetchError(
      `Invalid repo "${request.repo}": expected "<owner>/<name>" with letters, digits, ".", "_" or "-"`,
    );
  }
  if (!SHA_RE.test(request.sha)) {
    throw new BenchWorkflowFetchError(
      `Invalid sha "${request.sha}" for ${request.repo}: expected a 7-64 character lowercase hex commit id`,
    );
  }
}

function describeRequest(request: WorkflowRequest): string {
  return workflowRequestKey(request.repo, request.sha);
}

function isSafeWorkflowFileName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    name === path.posix.basename(name) &&
    name === path.win32.basename(name) &&
    !name.includes('\0') &&
    WORKFLOW_EXTENSION_RE.test(name)
  );
}

function cacheShaDir(cacheDir: string, request: WorkflowRequest): string {
  return path.join(cacheDir, ...request.repo.split('/'), request.sha);
}

function sortWorkflowFiles(files: WorkflowFile[]): WorkflowFile[] {
  return [...files].sort((a, b) => a.name.localeCompare(b.name));
}

function toWorkflowFile(name: string, content: string): WorkflowFile {
  return { name, path: `.github/workflows/${name}`, content };
}

interface CacheManifest {
  version: number;
  repo: string;
  sha: string;
  files: string[];
  fetchedAt?: string;
}

/**
 * Reads a previously cached `repo@sha` workflow set, or `null` on any miss: no manifest, a
 * manifest for another repo/sha, an unsafe or missing file. A miss never throws.
 */
export function readWorkflowCache(
  cacheDir: string,
  request: WorkflowRequest,
): WorkflowFile[] | null {
  assertValidRequest(request);
  const shaDir = cacheShaDir(cacheDir, request);
  try {
    const manifest = JSON.parse(
      readFileSync(path.join(shaDir, CACHE_MANIFEST_NAME), 'utf8'),
    ) as Partial<CacheManifest> | null;
    if (
      manifest === null ||
      typeof manifest !== 'object' ||
      manifest.version !== CACHE_MANIFEST_VERSION ||
      manifest.repo !== request.repo ||
      manifest.sha !== request.sha ||
      !Array.isArray(manifest.files)
    ) {
      return null;
    }
    const files: WorkflowFile[] = [];
    for (const name of manifest.files) {
      if (typeof name !== 'string' || !isSafeWorkflowFileName(name)) {
        return null;
      }
      files.push(toWorkflowFile(name, readFileSync(path.join(shaDir, name), 'utf8')));
    }
    return sortWorkflowFiles(files);
  } catch {
    return null;
  }
}

function writeWorkflowCache(
  cacheDir: string,
  request: WorkflowRequest,
  files: readonly WorkflowFile[],
): void {
  const shaDir = cacheShaDir(cacheDir, request);
  const tmpDir = `${shaDir}.tmp-${process.pid}-${Date.now()}`;
  try {
    mkdirSync(tmpDir, { recursive: true });
    for (const file of files) {
      writeFileSync(path.join(tmpDir, file.name), file.content, 'utf8');
    }
    const manifest: CacheManifest = {
      version: CACHE_MANIFEST_VERSION,
      repo: request.repo,
      sha: request.sha,
      files: files.map((file) => file.name),
      fetchedAt: new Date().toISOString(),
    };
    writeFileSync(
      path.join(tmpDir, CACHE_MANIFEST_NAME),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );
    rmSync(shaDir, { recursive: true, force: true });
    renameSync(tmpDir, shaDir);
  } catch {
    // The cache is an optimisation: an unwritable cache directory only costs a refetch.
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof GhCommandError && /HTTP 404|Not Found/i.test(ghFailureText(error));
}

async function fetchWorkflowFilesFromGh(
  request: WorkflowRequest,
  ghExec: GhExecFn,
): Promise<WorkflowFile[]> {
  const listEndpoint = `repos/${request.repo}/contents/.github/workflows?ref=${request.sha}`;
  let listing: string;
  try {
    listing = await ghExec(['api', '-H', 'Accept: application/vnd.github+json', listEndpoint]);
  } catch (error: unknown) {
    const text = ghFailureText(error);
    if (isNotFound(error) && !/No commit found/i.test(text)) {
      // No `.github/workflows` directory at this commit.
      return [];
    }
    throw new BenchWorkflowFetchError(
      `Failed to fetch .github/workflows for ${describeRequest(request)}: ${text}`,
    );
  }

  let entries: unknown;
  try {
    entries = JSON.parse(listing);
  } catch {
    throw new BenchWorkflowFetchError(
      `Failed to fetch .github/workflows for ${describeRequest(request)}: gh returned a non-JSON directory listing`,
    );
  }
  if (!Array.isArray(entries)) {
    throw new BenchWorkflowFetchError(
      `Failed to fetch .github/workflows for ${describeRequest(request)}: expected a directory listing but got a different response`,
    );
  }

  const names: string[] = [];
  for (const entry of entries as unknown[]) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const name = record.name;
    if (record.type !== 'file' || typeof name !== 'string' || !WORKFLOW_EXTENSION_RE.test(name)) {
      continue;
    }
    if (!isSafeWorkflowFileName(name)) {
      throw new BenchWorkflowFetchError(
        `Refusing unsafe workflow file name ${JSON.stringify(name)} in ${describeRequest(request)}`,
      );
    }
    names.push(name);
  }

  const files: WorkflowFile[] = [];
  for (const name of names.sort((a, b) => a.localeCompare(b))) {
    const fileEndpoint = `repos/${request.repo}/contents/.github/workflows/${encodeURIComponent(name)}?ref=${request.sha}`;
    try {
      const content = await ghExec([
        'api',
        '-H',
        'Accept: application/vnd.github.raw',
        fileEndpoint,
      ]);
      files.push(toWorkflowFile(name, content));
    } catch (error: unknown) {
      throw new BenchWorkflowFetchError(
        `Failed to fetch .github/workflows/${name} for ${describeRequest(request)}: ${ghFailureText(error)}`,
      );
    }
  }
  return files;
}

/**
 * Returns the workflow files of `repo` at `sha`: from the cache when a complete entry exists,
 * otherwise fetched with read-only `gh api` GETs and then cached. A repo with no
 * `.github/workflows` directory at that commit yields no files and is not cached.
 */
export async function fetchRepoWorkflows(
  options: FetchRepoWorkflowsOptions,
): Promise<RepoWorkflows> {
  const request: WorkflowRequest = { repo: options.repo, sha: options.sha };
  assertValidRequest(request);

  const cached = readWorkflowCache(options.cacheDir, request);
  if (cached !== null) {
    return { ...request, files: cached, source: 'cache' };
  }

  const files = sortWorkflowFiles(
    await fetchWorkflowFilesFromGh(request, options.ghExec ?? defaultGhExec),
  );
  if (files.length > 0) {
    writeWorkflowCache(options.cacheDir, request, files);
  }
  return { ...request, files, source: 'gh' };
}

/**
 * Resolves every distinct `repo@sha` before any LLM call is made. Cache hits need no `gh`;
 * when at least one request misses, `gh` is probed once (installed + authenticated) and the
 * misses are fetched with bounded concurrency. Any failure aborts with an error naming the
 * `repo@sha` so the run never silently scores against missing workflows.
 */
export async function prefetchRepoWorkflows(
  requests: readonly WorkflowRequest[],
  options: PrefetchOptions,
): Promise<Map<string, RepoWorkflows>> {
  const ghExec = options.ghExec ?? defaultGhExec;
  const distinct = new Map<string, WorkflowRequest>();
  for (const request of requests) {
    assertValidRequest(request);
    distinct.set(workflowRequestKey(request.repo, request.sha), {
      repo: request.repo,
      sha: request.sha,
    });
  }

  const results = new Map<string, RepoWorkflows>();
  const misses: Array<[string, WorkflowRequest]> = [];
  for (const [key, request] of distinct) {
    const cached = readWorkflowCache(options.cacheDir, request);
    if (cached !== null) {
      results.set(key, { ...request, files: cached, source: 'cache' });
    } else {
      misses.push([key, request]);
    }
  }

  if (misses.length > 0) {
    await assertGhReady(ghExec);
    const limit = Math.max(1, options.concurrency ?? DEFAULT_FETCH_CONCURRENCY);
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next;
        next += 1;
        const miss = misses[index];
        if (miss === undefined) {
          return;
        }
        const [key, request] = miss;
        results.set(
          key,
          await fetchRepoWorkflows({ ...request, cacheDir: options.cacheDir, ghExec }),
        );
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, misses.length) }, () => worker()));
  }

  return results;
}

function realpathOfExistingPrefix(target: string): string {
  const resolved = path.resolve(target);
  const remainder: string[] = [];
  let current = resolved;
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    remainder.unshift(path.basename(current));
    current = parent;
  }
  return path.join(realpathSync(current), ...remainder);
}

/**
 * Refuses a cache directory that lives inside the working tree, so fetched third-party
 * workflow files can never end up in a commit.
 */
export function assertCacheOutsideRepo(cacheDir: string, repoRoot: string): void {
  const relative = path.relative(
    realpathOfExistingPrefix(repoRoot),
    realpathOfExistingPrefix(cacheDir),
  );
  const inside =
    relative === '' || (relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative));
  if (inside) {
    throw new BenchWorkflowFetchError(
      `The workflows cache directory ${cacheDir} is inside the repository ${repoRoot}. ` +
        'Choose a directory outside the repository (default: ~/.cache/preflight-bench) so fetched third-party workflow files are never committed.',
    );
  }
}
