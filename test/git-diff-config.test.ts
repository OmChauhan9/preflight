import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectGitDiff, type GitExecFn } from '../src/gather/index.js';

const tempDirs: string[] = [];

function createRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-git-config-'));
  tempDirs.push(dir);
  runGit(dir, ['init', '-q', '-b', 'main']);
  runGit(dir, ['config', 'user.email', 'test@example.com']);
  runGit(dir, ['config', 'user.name', 'Test']);
  runGit(dir, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(dir, 'a.txt'), 'one\n', 'utf8');
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-q', '-m', 'init']);
  return dir;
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

const REQUIRED_DIFF_FLAGS = [
  '--no-color',
  '--no-relative',
  '--no-ext-diff',
  '--no-textconv',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

describe('[C9] git diff output does not depend on user git config', () => {
  it('passes config-neutralising flags to every git diff call', () => {
    const dir = createRepo();
    const calls: string[][] = [];
    const mockGit: GitExecFn = (args) => {
      calls.push(args);
      if (args[0] === 'rev-parse') {
        return 'abc123\n';
      }
      if (args[0] === 'merge-base') {
        return 'abc123abc123abc123\n';
      }
      return '';
    };

    collectGitDiff({ cwd: dir, gitExec: mockGit });

    const diffCalls = calls.filter((args) => args[0] === 'diff');
    expect(diffCalls.length).toBeGreaterThanOrEqual(2);
    for (const args of diffCalls) {
      const separator = args.indexOf('--');
      expect(separator).toBeGreaterThan(0);
      for (const flag of REQUIRED_DIFF_FLAGS) {
        expect(args.indexOf(flag)).toBeGreaterThan(-1);
        expect(args.indexOf(flag)).toBeLessThan(separator);
      }
    }
  });

  it('produces a plain a/ b/ diff under color.ui=always, diff.mnemonicPrefix, diff.noprefix and diff.external', () => {
    const dir = createRepo();
    writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n', 'utf8');
    writeFileSync(join(dir, 'new.txt'), 'brand new\n', 'utf8');

    runGit(dir, ['config', 'color.ui', 'always']);
    runGit(dir, ['config', 'diff.mnemonicPrefix', 'true']);
    runGit(dir, ['config', 'diff.noprefix', 'true']);
    runGit(dir, ['config', 'diff.external', 'echo EXTERNAL-DIFF']);

    const result = collectGitDiff({ cwd: dir, baseRef: 'main' });

    expect(result.diff).not.toContain('\u001b');
    expect(result.diff).not.toContain('EXTERNAL-DIFF');
    expect(result.diff).toContain('diff --git a/a.txt b/a.txt');
    expect(result.diff).toContain('--- a/a.txt');
    expect(result.diff).toContain('+++ b/a.txt');
    expect(result.diff).toContain('+two');
    expect(result.changedFiles.sort()).toEqual(['a.txt', 'new.txt']);
  });

  it('matches the default-config result when the user sets srcPrefix/dstPrefix', () => {
    const dir = createRepo();
    writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n', 'utf8');

    const baseline = collectGitDiff({ cwd: dir, baseRef: 'main' });

    runGit(dir, ['config', 'diff.srcPrefix', 'SRC/']);
    runGit(dir, ['config', 'diff.dstPrefix', 'DST/']);
    const configured = collectGitDiff({ cwd: dir, baseRef: 'main' });

    expect(configured).toEqual(baseline);
  });

  it('keeps full paths and other directories under diff.relative when run from a subdirectory', () => {
    const dir = createRepo();
    mkdirSync(join(dir, 'packages', 'web'), { recursive: true });
    mkdirSync(join(dir, 'packages', 'api'), { recursive: true });
    writeFileSync(join(dir, 'packages', 'web', 'w.txt'), 'web\n', 'utf8');
    writeFileSync(join(dir, 'packages', 'api', 'a.txt'), 'api\n', 'utf8');
    runGit(dir, ['add', '.']);
    runGit(dir, ['commit', '-q', '-m', 'packages']);
    writeFileSync(join(dir, 'packages', 'web', 'w.txt'), 'web\nchanged\n', 'utf8');
    writeFileSync(join(dir, 'packages', 'api', 'a.txt'), 'api\nchanged\n', 'utf8');
    runGit(dir, ['config', 'diff.relative', 'true']);

    const result = collectGitDiff({ cwd: join(dir, 'packages', 'web'), baseRef: 'main' });

    expect(result.changedFiles.sort()).toEqual(['packages/api/a.txt', 'packages/web/w.txt']);
    expect(result.diff).toContain('diff --git a/packages/api/a.txt b/packages/api/a.txt');
  });
});
