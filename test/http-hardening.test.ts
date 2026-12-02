import { describe, expect, it } from 'vitest';
import {
  LlmHttpError,
  OpenAICompatibleClient,
  postChatCompletion,
  redactSecrets,
  resolveProviderConfig,
  SingleFlightQueue,
  type FetchLike,
} from '../src/clients/index.js';
import { computeTelemetry, sanitizeBaseUrl } from '../src/telemetry/index.js';

const REQUEST = { messages: [{ role: 'user' as const, content: 'hi' }] };

function baseParams(overrides: Record<string, unknown> = {}) {
  return {
    provider: 'custom',
    apiKey: 'k-test-123',
    model: 'm',
    request: REQUEST,
    queue: new SingleFlightQueue(),
    ...overrides,
  };
}

async function messageOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the call to reject');
}

describe('[C6] credentials in the base URL are never printed', () => {
  const CREDENTIAL_URL = 'https://alice:hunter2pass@example.invalid/v1';

  function expectNoCredentials(text: string): void {
    expect(text).not.toContain('hunter2pass');
    expect(text).not.toContain('alice');
  }

  it('rejects a base URL with embedded credentials up front, without echoing them', () => {
    for (const baseUrl of [
      CREDENTIAL_URL,
      'http://alice:hunter2pass@localhost:11434/v1',
      'alice:hunter2pass@example.invalid/v1',
    ]) {
      let message = '';
      try {
        resolveProviderConfig({ provider: 'custom', baseUrl, model: 'm' }, {});
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toMatch(/credentials/i);
      expect(message).toMatch(/PREFLIGHT_API_KEY/);
      expectNoCredentials(message);
    }
  });

  it('rejects credentials that arrive through PREFLIGHT_BASE_URL and the client constructor', () => {
    expect(() =>
      resolveProviderConfig(
        { provider: 'custom', model: 'm' },
        { PREFLIGHT_BASE_URL: CREDENTIAL_URL },
      ),
    ).toThrow(/credentials/i);

    let message = '';
    try {
      new OpenAICompatibleClient({ provider: 'custom', baseUrl: CREDENTIAL_URL, model: 'm' });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/credentials/i);
    expectNoCredentials(message);
  });

  it('still accepts ordinary base URLs, including ones with an @ in the path or query', () => {
    expect(
      resolveProviderConfig({ provider: 'custom', baseUrl: 'https://example.com/v1/@scope', model: 'm' }, {})
        .baseUrl,
    ).toBe('https://example.com/v1/@scope');
    expect(
      resolveProviderConfig({ provider: 'custom', baseUrl: 'http://localhost:8080/v1?x=a@b', model: 'm' }, {})
        .baseUrl,
    ).toBe('http://localhost:8080/v1?x=a@b');
  });

  it('redacts URL credentials from network error messages when called directly', async () => {
    const fetchThatEchoesUrl: FetchLike = (input) =>
      Promise.reject(new Error(`connect failed for ${String(input)}`));

    const message = await messageOf(
      postChatCompletion(baseParams({ baseUrl: CREDENTIAL_URL, fetch: fetchThatEchoesUrl })),
    );
    expect(message).toContain('custom request failed');
    expectNoCredentials(message);
  });

  it('redactSecrets strips userinfo from any URL in the text', () => {
    const text = 'GET https://alice:hunter2pass@example.invalid/v1/chat failed; proxy http://bob@proxy:8080';
    const redacted = redactSecrets(text);
    expectNoCredentials(redacted);
    expect(redacted).not.toContain('bob@');
    expect(redacted).toContain('example.invalid/v1/chat');
    expect(redacted).toContain('proxy:8080');
  });

  it('sanitizeBaseUrl and telemetry strip credentials, with or without a scheme', () => {
    expect(sanitizeBaseUrl(CREDENTIAL_URL)).toBe('https://example.invalid/v1');
    expect(sanitizeBaseUrl('alice:hunter2pass@example.invalid/v1')).toBe('example.invalid/v1');
    expect(sanitizeBaseUrl('//alice:hunter2pass@example.invalid/v1')).toBe('//example.invalid/v1');

    const report = computeTelemetry({
      provider: 'custom',
      model: 'm',
      base_url: 'alice:hunter2pass@example.invalid/v1',
      usage: null,
      time_info: null,
      timing_ms: { gather_ms: 1, think_ms: 1, verify_ms: 1 },
    });
    expectNoCredentials(report.base_url);
  });
});

describe('[C7] a timeout while reading the response body is reported as a timeout', () => {
  function hangingBodyFetch(status: number): FetchLike {
    return (_input, init) =>
      Promise.resolve({
        status,
        ok: status >= 200 && status < 300,
        headers: new Headers(),
        text: () =>
          new Promise<string>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      } as unknown as Response);
  }

  it('reports a timeout, not invalid JSON, when a 200 body never finishes', async () => {
    const message = await messageOf(
      postChatCompletion(
        baseParams({ baseUrl: 'http://x/v1', fetch: hangingBodyFetch(200), timeoutMs: 40 }),
      ),
    );
    expect(message).toBe('custom request timed out after 40ms');
  });

  it('reports a timeout, not an HTTP error, when an error body never finishes', async () => {
    const message = await messageOf(
      postChatCompletion(
        baseParams({ baseUrl: 'http://x/v1', fetch: hangingBodyFetch(500), timeoutMs: 40 }),
      ),
    );
    expect(message).toBe('custom request timed out after 40ms');
  });

  it('reports a timeout instead of rate limiting when a 429 body never finishes', async () => {
    let calls = 0;
    const fetchImpl: FetchLike = (input, init) => {
      calls += 1;
      return hangingBodyFetch(429)(input, init);
    };
    const error = await postChatCompletion(
      baseParams({
        baseUrl: 'http://x/v1',
        fetch: fetchImpl,
        timeoutMs: 40,
        retry: { maxRetries: 0 },
      }),
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(LlmHttpError);
    expect((error as LlmHttpError).message).toBe('custom request timed out after 40ms');
    expect((error as LlmHttpError).status).toBeUndefined();
    expect(calls).toBe(1);
  });

  it('does not retry after a body-read timeout', async () => {
    let calls = 0;
    const fetchImpl: FetchLike = (input, init) => {
      calls += 1;
      return hangingBodyFetch(503)(input, init);
    };
    const message = await messageOf(
      postChatCompletion(
        baseParams({
          baseUrl: 'http://x/v1',
          fetch: fetchImpl,
          timeoutMs: 40,
          retry: { maxRetries: 3, sleep: () => Promise.resolve() },
        }),
      ),
    );
    expect(message).toBe('custom request timed out after 40ms');
    expect(calls).toBe(1);
  });

  it('keeps reading normal bodies without a timeout', async () => {
    const okFetch: FetchLike = () =>
      Promise.resolve(
        new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
          status: 200,
        }),
      );
    const result = await postChatCompletion(
      baseParams({ baseUrl: 'http://x/v1', fetch: okFetch, timeoutMs: 5_000 }),
    );
    expect(result.status).toBe(200);
  });
});
