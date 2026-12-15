import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileSyncMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: execFileSyncMock };
});

const { loadCiLog } = await import('../src/explain/log-loader.js');

const LLM_KEYS = {
  PREFLIGHT_API_KEY: 'preflight-secret',
  GEMINI_API_KEY: 'gemini-secret',
  GROQ_API_KEY: 'groq-secret',
} as const;

describe('explain: gh api calls get the sanitized environment', () => {
  beforeEach(() => {
    for (const [key, value] of Object.entries(LLM_KEYS)) {
      vi.stubEnv(key, value);
    }
    vi.stubEnv('GH_TOKEN', 'github-token-kept');
    execFileSyncMock.mockReset();
    execFileSyncMock.mockImplementation((_file: string, args: readonly string[]) =>
      String(args.at(-1)).endsWith('/jobs')
        ? JSON.stringify({ jobs: [{ id: 456, conclusion: 'failure' }] })
        : 'Error: test failed\n',
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('strips LLM API keys from every gh process and keeps the rest of the environment', () => {
    const log = loadCiLog('https://github.com/owner/repo/actions/runs/123', {
      cwd: process.cwd(),
    });

    expect(log).toContain('Error: test failed');
    expect(execFileSyncMock).toHaveBeenCalledTimes(2);
    for (const [file, , options] of execFileSyncMock.mock.calls as Array<
      [string, string[], { env?: NodeJS.ProcessEnv }]
    >) {
      expect(file).toBe('gh');
      expect(options.env).toBeDefined();
      for (const key of Object.keys(LLM_KEYS)) {
        expect(options.env).not.toHaveProperty(key);
      }
      expect(options.env?.GH_TOKEN).toBe('github-token-kept');
    }
  });
});
