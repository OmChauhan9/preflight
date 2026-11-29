import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const SCRIPT = join(REPO_ROOT, 'bench/scripts/workflow-replay.mjs');
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** A PATH directory that holds only the given executables (no `gh` unless provided). */
function binDir(executables: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-replay-bin-'));
  tempDirs.push(dir);
  for (const [name, body] of Object.entries(executables)) {
    const file = join(dir, name);
    writeFileSync(file, body, 'utf8');
    chmodSync(file, 0o755);
  }
  return dir;
}

function runReplay(pathDir: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: pathDir };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  return spawnSync(process.execPath, [SCRIPT], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

describe('[P1] bench/scripts/workflow-replay.mjs without a usable gh', () => {
  it('prints a one-line hint and exits 1 when gh is not installed', () => {
    const result = runReplay(binDir());
    expect(result.status).toBe(1);
    const stderr = result.stderr.trim();
    expect(stderr.split('\n')).toHaveLength(1);
    expect(stderr).toMatch(/run `gh auth login` first/);
    expect(stderr).not.toMatch(/\n\s+at /);
    expect(result.stdout).toBe('');
  });

  it('prints the same hint and exits 1 when gh is not authenticated', () => {
    const fakeGh = [
      '#!/bin/sh',
      'echo "To get started with GitHub CLI, please run:  gh auth login" >&2',
      'exit 4',
      '',
    ].join('\n');
    const result = runReplay(binDir({ gh: fakeGh }));
    expect(result.status).toBe(1);
    const stderr = result.stderr.trim();
    expect(stderr.split('\n')).toHaveLength(1);
    expect(stderr).toMatch(/run `gh auth login` first/);
  });
});
