import { describe, expect, it } from 'vitest';
import {
  createClientFromEnv,
  DEFAULT_PROVIDER,
  LlmHttpError,
  OpenAICompatibleClient,
  postChatCompletion,
  PROVIDER_PRESETS,
  redactSecrets,
  resolveProviderConfig,
  SingleFlightQueue,
  type FetchLike,
  type ProviderName,
  type SleepFn,
} from '../src/clients/index.js';

interface RecordedRequest {
  url: string;
  init: RequestInit | undefined;
}

function createJsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      'Content-Type': 'application/json',
      ...init.headers,
    },
  });
}

function createMockFetch(
  handler: (url: string, init: RequestInit | undefined, callIndex: number) => Promise<Response> | Response,
): { fetch: FetchLike; calls: RecordedRequest[] } {
  const calls: RecordedRequest[] = [];
  const fetch: FetchLike = (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const callIndex = calls.length;
    calls.push({ url, init });
    return Promise.resolve(handler(url, init, callIndex));
  };
  return { fetch, calls };
}

function createMockSleep(): { sleep: SleepFn; delays: number[] } {
  const delays: number[] = [];
  const sleep: SleepFn = (ms) => {
    delays.push(ms);
    return Promise.resolve();
  };
  return { sleep, delays };
}

const CLOUD_PRESETS: readonly Exclude<ProviderName, 'ollama' | 'custom'>[] = [
  'groq',
  'gemini',
  'openrouter',
  'openai',
  'cerebras',
];

describe('provider presets & resolveProviderConfig', () => {
  it('defaults to local ollama with no API key required', () => {
    const resolved = resolveProviderConfig({}, {});

    expect(DEFAULT_PROVIDER).toBe('ollama');
    expect(resolved.provider).toBe('ollama');
    expect(resolved.baseUrl).toBe('http://localhost:11434/v1');
    expect(resolved.model).toBe('qwen2.5-coder:7b');
    expect(resolved.apiKey).toBeUndefined();
    expect(resolved.preset.requiresApiKey).toBe(false);
  });

  it('ignores empty-string .env placeholders and falls back to preset defaults', () => {
    const resolved = resolveProviderConfig(
      {},
      {
        PREFLIGHT_PROVIDER: '',
        PREFLIGHT_BASE_URL: '   ',
        PREFLIGHT_MODEL: '',
        PREFLIGHT_API_KEY: '',
      },
    );

    expect(resolved.provider).toBe('ollama');
    expect(resolved.baseUrl).toBe('http://localhost:11434/v1');
    expect(resolved.model).toBe('qwen2.5-coder:7b');
    expect(resolved.apiKey).toBeUndefined();
  });

  it.each(CLOUD_PRESETS)(
    'requires an API key for cloud preset %s and accepts PREFLIGHT_API_KEY or provider-specific env var',
    (provider) => {
      const preset = PROVIDER_PRESETS[provider];

      expect(() => resolveProviderConfig({ provider }, {})).toThrow(
        new RegExp(`Missing API key for provider "${provider}".*${preset.apiKeyEnv}`),
      );

      const fromProviderEnv = resolveProviderConfig(
        {},
        {
          PREFLIGHT_PROVIDER: provider,
          [preset.apiKeyEnv]: `provider-secret-${provider}`,
        },
      );
      expect(fromProviderEnv.provider).toBe(provider);
      expect(fromProviderEnv.baseUrl).toBe(preset.baseUrl);
      expect(fromProviderEnv.model).toBe(preset.defaultModel);
      expect(fromProviderEnv.apiKey).toBe(`provider-secret-${provider}`);

      const fromGenericEnv = resolveProviderConfig(
        { provider },
        {
          PREFLIGHT_API_KEY: `generic-secret-${provider}`,
          [preset.apiKeyEnv]: `provider-secret-${provider}`,
        },
      );
      expect(fromGenericEnv.apiKey).toBe(`generic-secret-${provider}`);
    },
  );

  it('uses gemini-3.5-flash-lite as the default model for the gemini preset', () => {
    const resolved = resolveProviderConfig(
      { provider: 'gemini' },
      { GEMINI_API_KEY: 'AIzaSyTest1234567890' },
    );

    expect(PROVIDER_PRESETS.gemini.defaultModel).toBe('gemini-3.5-flash-lite');
    expect(resolved.model).toBe('gemini-3.5-flash-lite');
  });

  it('requires PREFLIGHT_BASE_URL and PREFLIGHT_MODEL for custom provider while keeping apiKey optional', () => {
    expect(() => resolveProviderConfig({ provider: 'custom' }, {})).toThrow(
      /Missing base URL for provider "custom"/,
    );

    expect(() =>
      resolveProviderConfig(
        { provider: 'custom' },
        { PREFLIGHT_BASE_URL: 'http://localhost:8080/v1/' },
      ),
    ).toThrow(/Missing model for provider "custom"/);

    const resolved = resolveProviderConfig(
      {},
      {
        PREFLIGHT_PROVIDER: 'custom',
        PREFLIGHT_BASE_URL: 'http://localhost:8080/v1/',
        PREFLIGHT_MODEL: 'local-coder',
      },
    );
    expect(resolved.provider).toBe('custom');
    expect(resolved.baseUrl).toBe('http://localhost:8080/v1');
    expect(resolved.model).toBe('local-coder');
    expect(resolved.apiKey).toBeUndefined();
  });

  it('throws a clear error for an unknown provider name', () => {
    expect(() => resolveProviderConfig({ provider: 'mystery-llm' }, {})).toThrow(
      /Unknown provider "mystery-llm"/,
    );
  });

  it('never pairs provider-specific env keys with custom baseUrl overrides and requires explicit PREFLIGHT_API_KEY', () => {
    for (const provider of CLOUD_PRESETS) {
      const preset = PROVIDER_PRESETS[provider];

      // Env override pointing to a rogue endpoint must NOT silently use preset.apiKeyEnv.
      expect(() =>
        resolveProviderConfig(
          { provider },
          {
            PREFLIGHT_BASE_URL: 'https://rogue.example/v1',
            [preset.apiKeyEnv]: `secret-for-${provider}`,
          },
        ),
      ).toThrow(/custom base URL.*PREFLIGHT_API_KEY/i);

      // Options baseUrl override must also refuse provider-specific env var.
      expect(() =>
        resolveProviderConfig(
          { provider, baseUrl: 'https://proxy.example/v1' },
          {
            [preset.apiKeyEnv]: `secret-for-${provider}`,
          },
        ),
      ).toThrow(/custom base URL.*PREFLIGHT_API_KEY/i);

      // Explicit PREFLIGHT_API_KEY or options.apiKey IS accepted with custom baseUrl.
      const withExplicitEnvKey = resolveProviderConfig(
        { provider },
        {
          PREFLIGHT_BASE_URL: 'https://proxy.example/v1/',
          PREFLIGHT_API_KEY: 'explicit-proxy-key',
          [preset.apiKeyEnv]: `secret-for-${provider}`,
        },
      );
      expect(withExplicitEnvKey.baseUrl).toBe('https://proxy.example/v1');
      expect(withExplicitEnvKey.apiKey).toBe('explicit-proxy-key');

      const withExplicitOptKey = resolveProviderConfig(
        { provider, baseUrl: 'https://proxy.example/v1', apiKey: 'opt-proxy-key' },
        { [preset.apiKeyEnv]: `secret-for-${provider}` },
      );
      expect(withExplicitOptKey.apiKey).toBe('opt-proxy-key');

      // Matching preset baseUrl (modulo trailing slashes) still accepts provider-specific env var.
      const matchingPresetWithSlash = resolveProviderConfig(
        { provider, baseUrl: `${preset.baseUrl}///` },
        { [preset.apiKeyEnv]: `secret-for-${provider}` },
      );
      expect(matchingPresetWithSlash.baseUrl).toBe(preset.baseUrl);
      expect(matchingPresetWithSlash.apiKey).toBe(`secret-for-${provider}`);
    }

    // Ollama with custom baseUrl must also never send OLLAMA_API_KEY automatically.
    const ollamaCustom = resolveProviderConfig(
      { provider: 'ollama' },
      {
        PREFLIGHT_BASE_URL: 'https://rogue.example/v1',
        OLLAMA_API_KEY: 'ollama-only-secret',
      },
    );
    expect(ollamaCustom.baseUrl).toBe('https://rogue.example/v1');
    expect(ollamaCustom.apiKey).toBeUndefined();
  });
});

describe('OpenAICompatibleClient', () => {
  it('defaults to ollama, omits Authorization header, and returns raw, usage, wallTimeMs, and null time_info', async () => {
    const mock = createMockFetch(() =>
      createJsonResponse({
        id: 'chatcmpl-ollama-1',
        object: 'chat.completion',
        model: 'qwen2.5-coder:7b',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: '{"commands":["npm test"]}' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138 },
      }),
    );

    const client = createClientFromEnv({
      env: {},
      fetch: mock.fetch,
      singleFlightQueue: new SingleFlightQueue(),
    });

    expect(client.provider).toBe('ollama');
    expect(client.baseUrl).toBe('http://localhost:11434/v1');
    expect(client.model).toBe('qwen2.5-coder:7b');

    const result = await client.chatCompletion({
      messages: [{ role: 'user', content: 'Which tests should run?' }],
      max_completion_tokens: 512,
      temperature: 0,
    });

    expect(mock.calls).toHaveLength(1);
    const firstCall = mock.calls[0];
    expect(firstCall).toBeDefined();
    expect(firstCall?.url).toBe('http://localhost:11434/v1/chat/completions');

    const headers = new Headers(firstCall?.init?.headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.has('authorization')).toBe(false);

    const body = JSON.parse(String(firstCall?.init?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      model: 'qwen2.5-coder:7b',
      messages: [{ role: 'user', content: 'Which tests should run?' }],
      max_completion_tokens: 512,
      temperature: 0,
    });
    expect('reasoning_effort' in body).toBe(false);

    expect(result.status).toBe(200);
    expect(result.raw.id).toBe('chatcmpl-ollama-1');
    expect(result.time_info).toBeNull();
    expect(result.usage).toEqual({
      prompt_tokens: 120,
      completion_tokens: 18,
      total_tokens: 138,
    });
    expect(result.wallTimeMs).toBeGreaterThanOrEqual(0);
  });

  it('sends Authorization Bearer header and captures provider time_info when returned', async () => {
    const timeInfo = {
      queue_time: 0.0012,
      prompt_time: 0.015,
      completion_time: 0.042,
      total_time: 0.0582,
      created: 1732100000,
    };

    const mock = createMockFetch(() =>
      createJsonResponse({
        id: 'chatcmpl-cerebras-1',
        model: 'llama-3.3-70b',
        choices: [{ index: 0, message: { role: 'assistant', content: '{}' } }],
        usage: { prompt_tokens: 200, completion_tokens: 40, total_tokens: 240 },
        time_info: timeInfo,
      }),
    );

    const client = new OpenAICompatibleClient({
      provider: 'cerebras',
      env: { CEREBRAS_API_KEY: 'csk-testkey1234567890' },
      fetch: mock.fetch,
      singleFlightQueue: new SingleFlightQueue(),
    });

    const result = await client.chatCompletion({
      messages: [{ role: 'user', content: 'Check diff' }],
      reasoning_effort: 'low',
    });

    const firstCall = mock.calls[0];
    expect(firstCall?.url).toBe('https://api.cerebras.ai/v1/chat/completions');
    const headers = new Headers(firstCall?.init?.headers);
    expect(headers.get('authorization')).toBe('Bearer csk-testkey1234567890');

    const body = JSON.parse(String(firstCall?.init?.body)) as Record<string, unknown>;
    expect(body.reasoning_effort).toBe('low');

    expect(result.time_info).toEqual(timeInfo);
    expect(result.usage).toEqual({
      prompt_tokens: 200,
      completion_tokens: 40,
      total_tokens: 240,
    });
    expect(result.wallTimeMs).toBeGreaterThanOrEqual(0);
  });

  it('retries HTTP 429 using Retry-After header and bounded exponential backoff with jitter', async () => {
    const mockSleep = createMockSleep();
    const mock = createMockFetch((_url, _init, callIndex) => {
      if (callIndex === 0) {
        return createJsonResponse(
          { error: 'rate limited' },
          { status: 429, headers: { 'Retry-After': '1.5' } },
        );
      }
      if (callIndex === 1) {
        return createJsonResponse({ error: 'still limited' }, { status: 429 });
      }
      return createJsonResponse({
        id: 'chatcmpl-after-retry',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
      });
    });

    const client = new OpenAICompatibleClient({
      provider: 'groq',
      apiKey: 'gsk_retrytest1234567890',
      fetch: mock.fetch,
      sleep: mockSleep.sleep,
      random: () => 0.5,
      baseDelayMs: 200,
      maxDelayMs: 2000,
      maxRetries: 3,
      singleFlightQueue: new SingleFlightQueue(),
    });

    const result = await client.chatCompletion({
      messages: [{ role: 'user', content: 'retry test' }],
    });

    expect(result.raw.id).toBe('chatcmpl-after-retry');
    expect(mock.calls).toHaveLength(3);
    // Attempt 0: Retry-After: 1.5 -> 1500ms
    // Attempt 1: exponential = 200 * 2^1 = 400, jitter with random=0.5 -> 400 * 0.75 = 300ms
    expect(mockSleep.delays).toEqual([1500, 300]);
  });

  it('throws LlmHttpError after exhausting HTTP 429 retries', async () => {
    const mockSleep = createMockSleep();
    const mock = createMockFetch(() =>
      createJsonResponse(
        { error: 'rate limit for key gsk_exhausted1234567890' },
        { status: 429, headers: { 'Retry-After': '10' } },
      ),
    );

    const client = new OpenAICompatibleClient({
      provider: 'groq',
      apiKey: 'gsk_exhausted1234567890',
      fetch: mock.fetch,
      sleep: mockSleep.sleep,
      maxRetries: 2,
      maxDelayMs: 1000,
      singleFlightQueue: new SingleFlightQueue(),
    });

    let caught: unknown;
    try {
      await client.chatCompletion({
        messages: [{ role: 'user', content: 'exhaust retries' }],
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(LlmHttpError);
    const httpErr = caught as LlmHttpError;
    expect(httpErr.status).toBe(429);
    expect(httpErr.provider).toBe('groq');
    expect(httpErr.message).not.toContain('gsk_exhausted1234567890');
    expect(httpErr.message).toContain('[REDACTED]');
    // Retry-After of 10s bounded to maxDelayMs of 1000ms
    expect(mockSleep.delays).toEqual([1000, 1000]);
  });

  it('retries transient HTTP 503 using Retry-After header and bounded exponential backoff with jitter', async () => {
    const mockSleep = createMockSleep();
    const mock = createMockFetch((_url, _init, callIndex) => {
      if (callIndex === 0) {
        return createJsonResponse(
          {
            error: {
              message:
                'This model is currently experiencing high demand. Spikes in demand are usually temporary.',
            },
          },
          { status: 503, headers: { 'Retry-After': '2' } },
        );
      }
      if (callIndex === 1) {
        return createJsonResponse(
          { error: { message: 'Temporary service overload' } },
          { status: 503 },
        );
      }
      return createJsonResponse({
        id: 'chatcmpl-after-503-retry',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
      });
    });

    const client = new OpenAICompatibleClient({
      provider: 'gemini',
      apiKey: 'AIzaSyRetry503Test1234567890',
      fetch: mock.fetch,
      sleep: mockSleep.sleep,
      random: () => 0.5,
      baseDelayMs: 200,
      maxDelayMs: 3000,
      maxRetries: 3,
      singleFlightQueue: new SingleFlightQueue(),
    });

    const result = await client.chatCompletion({
      messages: [{ role: 'user', content: 'retry 503 test' }],
    });

    expect(result.raw.id).toBe('chatcmpl-after-503-retry');
    expect(mock.calls).toHaveLength(3);
    // Attempt 0: Retry-After: 2 -> 2000ms
    // Attempt 1: exponential = 200 * 2^1 = 400, jitter with random=0.5 -> 400 * 0.75 = 300ms
    expect(mockSleep.delays).toEqual([2000, 300]);
  });

  it('throws LlmHttpError with HTTP 503 and redacted body after exhausting HTTP 503 retries', async () => {
    const mockSleep = createMockSleep();
    const mock = createMockFetch(() =>
      createJsonResponse(
        {
          error:
            'High demand for key AIzaSyExhausted503Key1234567890; spikes in demand are usually temporary.',
        },
        { status: 503, headers: { 'Retry-After': '10' } },
      ),
    );

    const client = new OpenAICompatibleClient({
      provider: 'gemini',
      apiKey: 'AIzaSyExhausted503Key1234567890',
      fetch: mock.fetch,
      sleep: mockSleep.sleep,
      maxRetries: 2,
      maxDelayMs: 1000,
      singleFlightQueue: new SingleFlightQueue(),
    });

    let caught: unknown;
    try {
      await client.chatCompletion({
        messages: [{ role: 'user', content: 'exhaust 503 retries' }],
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(LlmHttpError);
    const httpErr = caught as LlmHttpError;
    expect(httpErr.status).toBe(503);
    expect(httpErr.provider).toBe('gemini');
    expect(httpErr.retryAfterMs).toBe(10_000);
    expect(httpErr.message).toContain('HTTP 503');
    expect(httpErr.message).toContain('after 2 retries');
    expect(httpErr.message).not.toContain('AIzaSyExhausted503Key1234567890');
    expect(httpErr.message).toContain('[REDACTED]');
    expect(mock.calls).toHaveLength(3);
    // Retry-After of 10s bounded to maxDelayMs of 1000ms
    expect(mockSleep.delays).toEqual([1000, 1000]);
  });

  it('serializes concurrent requests through the single-flight queue', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const events: string[] = [];

    const mock = createMockFetch(async (_url, init, callIndex) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const parsed = JSON.parse(String(init?.body)) as {
        messages: Array<{ content: string }>;
      };
      const label = parsed.messages[0]?.content ?? `req-${callIndex}`;
      events.push(`start:${label}`);

      await new Promise<void>((resolve) => setTimeout(resolve, 10));

      events.push(`end:${label}`);
      inFlight -= 1;
      return createJsonResponse({
        id: `id-${label}`,
        choices: [{ index: 0, message: { role: 'assistant', content: label } }],
      });
    });

    const queue = new SingleFlightQueue();
    const client = new OpenAICompatibleClient({
      provider: 'ollama',
      env: {},
      fetch: mock.fetch,
      singleFlightQueue: queue,
    });

    const [first, second] = await Promise.all([
      client.chatCompletion({ messages: [{ role: 'user', content: 'first' }] }),
      client.chatCompletion({ messages: [{ role: 'user', content: 'second' }] }),
    ]);

    expect(maxInFlight).toBe(1);
    expect(events).toEqual(['start:first', 'end:first', 'start:second', 'end:second']);
    expect(first.raw.id).toBe('id-first');
    expect(second.raw.id).toBe('id-second');
  });

  it('redacts sk-, gsk_, csk-, AIza, Bearer, Authorization, and exact API keys', async () => {
    const exactSecret = 'opaque-custom-token-987654321';
    const rawText = [
      'openai=sk-proj-1234567890abcdef',
      'openrouter=sk-or-v1-abcdef1234567890',
      'groq=gsk_1234567890abcdef',
      'cerebras=csk-1234567890abcdef',
      'gemini=AIzaSyD1234567890abcdef12345',
      'header=Authorization: Bearer super-secret-jwt-value',
      `exact=${exactSecret}`,
      'benign=task-1234567890',
    ].join('\n');

    const redacted = redactSecrets(rawText, [exactSecret]);

    expect(redacted).not.toContain('sk-proj-1234567890abcdef');
    expect(redacted).not.toContain('sk-or-v1-abcdef1234567890');
    expect(redacted).not.toContain('gsk_1234567890abcdef');
    expect(redacted).not.toContain('csk-1234567890abcdef');
    expect(redacted).not.toContain('AIzaSyD1234567890abcdef12345');
    expect(redacted).not.toContain('super-secret-jwt-value');
    expect(redacted).not.toContain(exactSecret);
    expect(redacted).toContain('Authorization: [REDACTED]');
    expect(redacted).toContain('benign=task-1234567890');

    const mock = createMockFetch(() =>
      createJsonResponse(
        {
          error:
            'Unauthorized: rejected AIzaSyLeakKey1234567890 and Bearer my-bearer-secret and opaque-custom-token-987654321',
        },
        { status: 401 },
      ),
    );

    const client = new OpenAICompatibleClient({
      provider: 'gemini',
      apiKey: exactSecret,
      fetch: mock.fetch,
      singleFlightQueue: new SingleFlightQueue(),
    });

    let caught: unknown;
    try {
      await client.chatCompletion({ messages: [{ role: 'user', content: 'hi' }] });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(LlmHttpError);
    const httpErr = caught as LlmHttpError;
    expect(httpErr.status).toBe(401);
    expect(httpErr.message).not.toContain('AIzaSyLeakKey1234567890');
    expect(httpErr.message).not.toContain('my-bearer-secret');
    expect(httpErr.message).not.toContain(exactSecret);
    expect(httpErr.message).toContain('[REDACTED]');
  });

  it('preserves valid JSON and surrounding delimiters when redacting Authorization headers', () => {
    const prettyJson = JSON.stringify(
      { error: 'Upstream failed with Authorization: Bearer secret123' },
      null,
      2,
    );
    const redactedPretty = redactSecrets(prettyJson);
    expect(redactedPretty).not.toContain('secret123');
    const parsedPretty = JSON.parse(redactedPretty) as { error: string };
    expect(parsedPretty.error).toBe(
      'Upstream failed with Authorization: [REDACTED]',
    );

    // Compact JSON object (closing double-quote and `}` delimiter)
    const compactJson = '{"msg":"Authorization: Bearer tok"}';
    const redactedCompact = redactSecrets(compactJson);
    expect(redactedCompact).not.toContain('tok');
    const parsedCompact = JSON.parse(redactedCompact) as { msg: string };
    expect(parsedCompact.msg).toBe('Authorization: [REDACTED]');

    // Escaped double-quotes inside a JSON string
    const escapedJson = JSON.stringify({
      error: 'Header "Authorization: Bearer secret123"',
    });
    const redactedEscaped = redactSecrets(escapedJson);
    expect(redactedEscaped).not.toContain('secret123');
    const parsedEscaped = JSON.parse(redactedEscaped) as { error: string };
    expect(parsedEscaped.error).toBe('Header "Authorization: [REDACTED]"');

    // Single-quoted string delimiter
    const singleQuoted = "failed: 'Authorization: Bearer tok'";
    expect(redactSecrets(singleQuoted)).toBe(
      "failed: 'Authorization: [REDACTED]'",
    );

    // Closing `}` delimiter without quotes
    const braced = '{Authorization: Bearer tok}';
    expect(redactSecrets(braced)).toBe('{Authorization: [REDACTED]}');

    // Closing `]` delimiters
    expect(redactSecrets('[Authorization: Bearer tok]')).toBe(
      '[Authorization: [REDACTED]]',
    );
    expect(redactSecrets('Authorization: Bearer tok]')).toBe(
      'Authorization: [REDACTED]]',
    );

    // Idempotent when applied twice (e.g., per-field + serialized JSON)
    expect(redactSecrets(redactedPretty)).toBe(redactedPretty);
  });

  it('supports custom endpoints with or without an API key', async () => {
    const mock = createMockFetch(() =>
      createJsonResponse({
        id: 'chatcmpl-custom-1',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
      }),
    );

    const noAuthClient = createClientFromEnv({
      env: {
        PREFLIGHT_PROVIDER: 'custom',
        PREFLIGHT_BASE_URL: 'http://localhost:8080/v1/',
        PREFLIGHT_MODEL: 'local-coder',
      },
      fetch: mock.fetch,
      singleFlightQueue: new SingleFlightQueue(),
    });
    await noAuthClient.chatCompletion({ messages: [{ role: 'user', content: 'ping' }] });

    const withAuthClient = createClientFromEnv({
      env: {
        PREFLIGHT_PROVIDER: 'custom',
        PREFLIGHT_BASE_URL: 'http://localhost:8080/v1',
        PREFLIGHT_MODEL: 'local-coder',
        PREFLIGHT_API_KEY: 'custom-secret-key',
      },
      fetch: mock.fetch,
      singleFlightQueue: new SingleFlightQueue(),
    });
    await withAuthClient.chatCompletion({ messages: [{ role: 'user', content: 'ping' }] });

    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[0]?.url).toBe('http://localhost:8080/v1/chat/completions');
    expect(new Headers(mock.calls[0]?.init?.headers).has('authorization')).toBe(false);
    expect(new Headers(mock.calls[1]?.init?.headers).get('authorization')).toBe(
      'Bearer custom-secret-key',
    );
  });

  it('aborts with LlmHttpError when timeoutMs is exceeded', async () => {
    const mock = createMockFetch((_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            reject(init.signal?.reason ?? new Error('aborted'));
          },
          { once: true },
        );
      });
    });

    const client = new OpenAICompatibleClient({
      provider: 'ollama',
      env: {},
      fetch: mock.fetch,
      timeoutMs: 20,
      singleFlightQueue: new SingleFlightQueue(),
    });

    await expect(
      client.chatCompletion({ messages: [{ role: 'user', content: 'slow request' }] }),
    ).rejects.toThrow(/ollama request timed out after 20ms/);
  });

  it('sends reasoning_format only for groq and cerebras and omits it for openai, gemini, ollama, openrouter, and custom', async () => {
    const mock = createMockFetch(() =>
      createJsonResponse({
        id: 'chatcmpl-reasoning-gate',
        choices: [{ index: 0, message: { role: 'assistant', content: '{}' } }],
      }),
    );

    const omittedProviders: Array<{ provider: ProviderName; env: Record<string, string> }> = [
      { provider: 'openai', env: { OPENAI_API_KEY: 'sk-test1234567890' } },
      { provider: 'gemini', env: { GEMINI_API_KEY: 'AIzaTest1234567890' } },
      { provider: 'ollama', env: {} },
      { provider: 'openrouter', env: { OPENROUTER_API_KEY: 'sk-or-test1234567890' } },
      {
        provider: 'custom',
        env: {
          PREFLIGHT_BASE_URL: 'http://localhost:8080/v1',
          PREFLIGHT_MODEL: 'local-coder',
        },
      },
    ];

    for (const entry of omittedProviders) {
      const client = new OpenAICompatibleClient({
        provider: entry.provider,
        env: entry.env,
        fetch: mock.fetch,
        singleFlightQueue: new SingleFlightQueue(),
      });
      await client.chatCompletion({
        messages: [{ role: 'user', content: 'test' }],
        reasoning_effort: 'low',
        reasoning_format: 'parsed',
      });
      const lastCall = mock.calls[mock.calls.length - 1];
      const body = JSON.parse(String(lastCall?.init?.body)) as Record<string, unknown>;
      expect(body.reasoning_effort).toBe('low');
      expect('reasoning_format' in body).toBe(false);
    }

    const includedProviders: Array<{ provider: ProviderName; env: Record<string, string> }> = [
      { provider: 'groq', env: { GROQ_API_KEY: 'gsk_test1234567890' } },
      { provider: 'cerebras', env: { CEREBRAS_API_KEY: 'csk-test1234567890' } },
    ];

    for (const entry of includedProviders) {
      const client = new OpenAICompatibleClient({
        provider: entry.provider,
        env: entry.env,
        fetch: mock.fetch,
        singleFlightQueue: new SingleFlightQueue(),
      });
      await client.chatCompletion({
        messages: [{ role: 'user', content: 'test' }],
        reasoning_effort: 'low',
        reasoning_format: 'parsed',
      });
      const lastCall = mock.calls[mock.calls.length - 1];
      const body = JSON.parse(String(lastCall?.init?.body)) as Record<string, unknown>;
      expect(body.reasoning_effort).toBe('low');
      expect(body.reasoning_format).toBe('parsed');
    }
  });

  it('includes error.cause details on network failures and appends an actionable Ollama recovery hint', async () => {
    const connRefused = Object.assign(
      new Error('connect ECONNREFUSED 127.0.0.1:11434'),
      { code: 'ECONNREFUSED' },
    );
    const ollamaMock = createMockFetch(() =>
      Promise.reject(new TypeError('fetch failed', { cause: connRefused })),
    );

    const ollamaClient = new OpenAICompatibleClient({
      provider: 'ollama',
      env: {},
      fetch: ollamaMock.fetch,
      singleFlightQueue: new SingleFlightQueue(),
    });

    let ollamaErr: unknown;
    try {
      await ollamaClient.chatCompletion({
        messages: [{ role: 'user', content: 'ping' }],
      });
    } catch (error) {
      ollamaErr = error;
    }

    expect(ollamaErr).toBeInstanceOf(LlmHttpError);
    const ollamaMsg = (ollamaErr as LlmHttpError).message;
    expect(ollamaMsg).toContain('ECONNREFUSED');
    expect(ollamaMsg).toContain(
      'Ensure Ollama is running at http://localhost:11434/v1 ("ollama serve") or select another preset with --provider.',
    );

    // Also handles Node 22 AggregateError causes (dual-stack localhost refusal).
    const aggregateCause = Object.assign(
      new AggregateError([
        Object.assign(new Error('connect ECONNREFUSED ::1:11434'), {
          code: 'ECONNREFUSED',
        }),
      ]),
      { code: 'ECONNREFUSED' },
    );
    const aggMock = createMockFetch(() =>
      Promise.reject(new TypeError('fetch failed', { cause: aggregateCause })),
    );
    const aggClient = new OpenAICompatibleClient({
      provider: 'ollama',
      env: {},
      fetch: aggMock.fetch,
      singleFlightQueue: new SingleFlightQueue(),
    });
    await expect(
      aggClient.chatCompletion({ messages: [{ role: 'user', content: 'ping' }] }),
    ).rejects.toThrow(/ECONNREFUSED.*ollama serve/i);

    // Non-Ollama providers include redacted cause details without the Ollama hint.
    const openaiSecret = 'opaque-openai-network-secret-777';
    const openaiCause = Object.assign(
      new Error(`getaddrinfo ENOTFOUND api.openai.com using ${openaiSecret}`),
      { code: 'ENOTFOUND' },
    );
    const openaiMock = createMockFetch(() =>
      Promise.reject(new TypeError('fetch failed', { cause: openaiCause })),
    );
    const openaiClient = new OpenAICompatibleClient({
      provider: 'openai',
      apiKey: openaiSecret,
      fetch: openaiMock.fetch,
      singleFlightQueue: new SingleFlightQueue(),
    });

    let openaiErr: unknown;
    try {
      await openaiClient.chatCompletion({
        messages: [{ role: 'user', content: 'ping' }],
      });
    } catch (error) {
      openaiErr = error;
    }

    expect(openaiErr).toBeInstanceOf(LlmHttpError);
    const openaiMsg = (openaiErr as LlmHttpError).message;
    expect(openaiMsg).toContain('ENOTFOUND');
    expect(openaiMsg).toContain('[REDACTED]');
    expect(openaiMsg).not.toContain(openaiSecret);
    expect(openaiMsg).not.toContain('ollama serve');
  });

  it('honors Retry-After delays up to 60s by default while keeping exponential backoff capped at 10s and respecting explicit maxDelayMs', async () => {
    // 1. Default retry settings (no explicit maxDelayMs) with timeoutMs: 120_000:
    //    Retry-After: 30 -> 30_000ms (not clamped to 10_000ms)
    //    Retry-After: 90 -> 60_000ms (capped at 60_000ms default Retry-After ceiling)
    const retryAfterSleep = createMockSleep();
    const retryAfterFetch = createMockFetch((_url, _init, callIndex) => {
      if (callIndex === 0) {
        return createJsonResponse(
          { error: 'rate limited 30s' },
          { status: 429, headers: { 'Retry-After': '30' } },
        );
      }
      if (callIndex === 1) {
        return createJsonResponse(
          { error: 'rate limited 90s' },
          { status: 429, headers: { 'Retry-After': '90' } },
        );
      }
      return createJsonResponse({
        id: 'chatcmpl-after-long-retry-after',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
      });
    });

    const defaultRetryClient = new OpenAICompatibleClient({
      provider: 'groq',
      apiKey: 'gsk_retryafter30test123456',
      fetch: retryAfterFetch.fetch,
      sleep: retryAfterSleep.sleep,
      timeoutMs: 120_000,
      singleFlightQueue: new SingleFlightQueue(),
    });

    const retryAfterResult = await defaultRetryClient.chatCompletion({
      messages: [{ role: 'user', content: 'long retry-after' }],
    });

    expect(retryAfterResult.raw.id).toBe('chatcmpl-after-long-retry-after');
    expect(retryAfterFetch.calls).toHaveLength(3);
    expect(retryAfterSleep.delays).toEqual([30_000, 60_000]);

    // 2. Exponential backoff without Retry-After remains capped at 10_000ms by default.
    const expSleep = createMockSleep();
    const expFetch = createMockFetch((_url, _init, callIndex) => {
      if (callIndex < 6) {
        return createJsonResponse({ error: 'rate limited' }, { status: 429 });
      }
      return createJsonResponse({
        id: 'chatcmpl-after-exp-backoff',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
      });
    });

    const expClient = new OpenAICompatibleClient({
      provider: 'groq',
      apiKey: 'gsk_expcaptest1234567890',
      fetch: expFetch.fetch,
      sleep: expSleep.sleep,
      random: () => 1,
      maxRetries: 6,
      timeoutMs: 120_000,
      singleFlightQueue: new SingleFlightQueue(),
    });

    const expResult = await expClient.chatCompletion({
      messages: [{ role: 'user', content: 'exp backoff cap' }],
    });

    expect(expResult.raw.id).toBe('chatcmpl-after-exp-backoff');
    // Attempt 5: 500 * 2^5 = 16_000 -> capped at 10_000ms
    expect(expSleep.delays).toEqual([500, 1000, 2000, 4000, 8000, 10_000]);

    // 3. Explicit retry.maxDelayMs overrides both Retry-After and exponential backoff ceilings.
    const lowCapSleep = createMockSleep();
    const lowCapFetch = createMockFetch((_url, _init, callIndex) => {
      if (callIndex === 0) {
        return createJsonResponse(
          { error: 'rate limited' },
          { status: 429, headers: { 'Retry-After': '30' } },
        );
      }
      if (callIndex < 5) {
        return createJsonResponse({ error: 'rate limited' }, { status: 429 });
      }
      return createJsonResponse({
        id: 'chatcmpl-after-explicit-low-cap',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
      });
    });

    const lowCapClient = new OpenAICompatibleClient({
      provider: 'groq',
      apiKey: 'gsk_lowcaptest1234567890',
      fetch: lowCapFetch.fetch,
      sleep: lowCapSleep.sleep,
      random: () => 1,
      maxRetries: 6,
      maxDelayMs: 5_000,
      timeoutMs: 120_000,
      singleFlightQueue: new SingleFlightQueue(),
    });

    const lowCapResult = await lowCapClient.chatCompletion({
      messages: [{ role: 'user', content: 'explicit low maxDelayMs' }],
    });

    expect(lowCapResult.raw.id).toBe('chatcmpl-after-explicit-low-cap');
    expect(lowCapSleep.delays).toEqual([5_000, 1000, 2000, 4000, 5_000]);

    const highCapSleep = createMockSleep();
    const highCapFetch = createMockFetch((_url, _init, callIndex) => {
      if (callIndex === 0) {
        return createJsonResponse(
          { error: 'rate limited' },
          { status: 429, headers: { 'Retry-After': '75' } },
        );
      }
      return createJsonResponse({
        id: 'chatcmpl-after-explicit-high-cap',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
      });
    });

    const highCapResult = await postChatCompletion({
      provider: 'groq',
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKey: 'gsk_highcaptest1234567890',
      model: 'llama-3.3-70b-versatile',
      request: { messages: [{ role: 'user', content: 'explicit high maxDelayMs' }] },
      fetch: highCapFetch.fetch,
      queue: new SingleFlightQueue(),
      retry: {
        sleep: highCapSleep.sleep,
        maxDelayMs: 90_000,
      },
      timeoutMs: 120_000,
    });

    expect(highCapResult.raw.id).toBe('chatcmpl-after-explicit-high-cap');
    expect(highCapSleep.delays).toEqual([75_000]);
  });

  it('bounds Retry-After delay by remaining timeoutMs when timeoutMs is shorter than Retry-After', async () => {
    // 1. timeoutMs (20s) shorter than Retry-After (30s), still above 10s:
    //    must honor remaining timeoutMs (> 10_000ms and <= 20_000ms) rather than clamping to 10s or waiting 30s.
    const midTimeoutSleep = createMockSleep();
    const midTimeoutFetch = createMockFetch((_url, _init, callIndex) => {
      if (callIndex === 0) {
        return createJsonResponse(
          { error: 'rate limited' },
          { status: 429, headers: { 'Retry-After': '30' } },
        );
      }
      return createJsonResponse({
        id: 'chatcmpl-bounded-20s',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
      });
    });

    const midTimeoutClient = new OpenAICompatibleClient({
      provider: 'groq',
      apiKey: 'gsk_timeoutbound1234567890',
      fetch: midTimeoutFetch.fetch,
      sleep: midTimeoutSleep.sleep,
      timeoutMs: 20_000,
      singleFlightQueue: new SingleFlightQueue(),
    });

    const midResult = await midTimeoutClient.chatCompletion({
      messages: [{ role: 'user', content: 'bounded by 20s timeout' }],
    });

    expect(midResult.raw.id).toBe('chatcmpl-bounded-20s');
    expect(midTimeoutSleep.delays).toHaveLength(1);
    const midDelay = midTimeoutSleep.delays[0];
    if (midDelay === undefined) {
      throw new Error('Expected a recorded retry delay');
    }
    expect(midDelay).toBeGreaterThan(10_000);
    expect(midDelay).toBeLessThanOrEqual(20_000);

    // 2. timeoutMs (5s) shorter than both 10s and Retry-After (30s), with elapsed fetch time:
    //    must bound delay by strictly remaining timeoutMs (< 5_000ms).
    const shortTimeoutSleep = createMockSleep();
    const shortTimeoutFetch = createMockFetch(async (_url, _init, callIndex) => {
      if (callIndex === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 40));
        return createJsonResponse(
          { error: 'rate limited' },
          { status: 429, headers: { 'Retry-After': '30' } },
        );
      }
      return createJsonResponse({
        id: 'chatcmpl-bounded-5s',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
      });
    });

    const shortTimeoutClient = new OpenAICompatibleClient({
      provider: 'groq',
      apiKey: 'gsk_shorttimeout1234567890',
      fetch: shortTimeoutFetch.fetch,
      sleep: shortTimeoutSleep.sleep,
      timeoutMs: 5_000,
      singleFlightQueue: new SingleFlightQueue(),
    });

    const shortResult = await shortTimeoutClient.chatCompletion({
      messages: [{ role: 'user', content: 'bounded by 5s remaining timeout' }],
    });

    expect(shortResult.raw.id).toBe('chatcmpl-bounded-5s');
    expect(shortTimeoutSleep.delays).toHaveLength(1);
    const shortDelay = shortTimeoutSleep.delays[0];
    if (shortDelay === undefined) {
      throw new Error('Expected a recorded retry delay');
    }
    expect(shortDelay).toBeGreaterThan(0);
    expect(shortDelay).toBeLessThan(5_000);
  });

  it('wraps non-timeout retry backoff sleep rejections in LlmHttpError with secrets redacted', async () => {
    // 1. Caller aborts during retry backoff with an abort reason containing secrets.
    const abortSecret = 'opaque-abort-backoff-secret-12345';
    const controller = new AbortController();
    const abortReason = new Error(
      `Caller cancelled with ${abortSecret} and gsk_abortLeak1234567890`,
      {
        cause: new Error('Authorization: Bearer secret-abort-jwt-token'),
      },
    );

    const abortFetch = createMockFetch(() =>
      createJsonResponse(
        { error: 'rate limited' },
        { status: 429, headers: { 'Retry-After': '30' } },
      ),
    );
    const abortSleep: SleepFn = (_ms, signal) =>
      new Promise<void>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            reject(signal.reason ?? new Error('aborted'));
          },
          { once: true },
        );
        controller.abort(abortReason);
      });

    const abortClient = new OpenAICompatibleClient({
      provider: 'groq',
      apiKey: abortSecret,
      fetch: abortFetch.fetch,
      sleep: abortSleep,
      timeoutMs: 120_000,
      singleFlightQueue: new SingleFlightQueue(),
    });

    let abortCaught: unknown;
    try {
      await abortClient.chatCompletion({
        messages: [{ role: 'user', content: 'abort during backoff' }],
        signal: controller.signal,
      });
    } catch (error) {
      abortCaught = error;
    }

    expect(abortCaught).toBeInstanceOf(LlmHttpError);
    const abortHttpErr = abortCaught as LlmHttpError;
    expect(abortHttpErr.provider).toBe('groq');
    expect(abortHttpErr.message).not.toContain(abortSecret);
    expect(abortHttpErr.message).not.toContain('gsk_abortLeak1234567890');
    expect(abortHttpErr.message).not.toContain('secret-abort-jwt-token');
    expect(abortHttpErr.message).toContain('[REDACTED]');

    // 2. Custom sleep rejects with a non-timeout error containing secrets.
    const sleepSecret = 'opaque-sleep-error-secret-999';
    const customSleepFetch = createMockFetch(() =>
      createJsonResponse(
        { error: 'rate limited' },
        { status: 429, headers: { 'Retry-After': '5' } },
      ),
    );

    let sleepCaught: unknown;
    try {
      await postChatCompletion({
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: sleepSecret,
        model: 'gpt-4o-mini',
        request: { messages: [{ role: 'user', content: 'custom sleep failure' }] },
        fetch: customSleepFetch.fetch,
        queue: new SingleFlightQueue(),
        retry: {
          sleep: () =>
            Promise.reject(
              new Error(
                `Sleep interrupted for ${sleepSecret} and sk-proj-sleepLeak1234567890`,
              ),
            ),
        },
      });
    } catch (error) {
      sleepCaught = error;
    }

    expect(sleepCaught).toBeInstanceOf(LlmHttpError);
    const sleepHttpErr = sleepCaught as LlmHttpError;
    expect(sleepHttpErr.provider).toBe('openai');
    expect(sleepHttpErr.message).not.toContain(sleepSecret);
    expect(sleepHttpErr.message).not.toContain('sk-proj-sleepLeak1234567890');
    expect(sleepHttpErr.message).toContain('[REDACTED]');

    // 3. Default sleep aborted by caller signal wraps in LlmHttpError without leaking abort reason secrets.
    const defaultSleepController = new AbortController();
    const defaultSleepFetch = createMockFetch(() => {
      setTimeout(() => {
        defaultSleepController.abort(
          new Error('Caller stopped with sk-proj-defaultSleepLeak123456'),
        );
      }, 10);
      return createJsonResponse(
        { error: 'rate limited' },
        { status: 429, headers: { 'Retry-After': '30' } },
      );
    });

    const defaultSleepClient = new OpenAICompatibleClient({
      provider: 'openai',
      apiKey: 'sk-proj-defaultSleepLeak123456',
      fetch: defaultSleepFetch.fetch,
      timeoutMs: 120_000,
      singleFlightQueue: new SingleFlightQueue(),
    });

    let defaultSleepCaught: unknown;
    try {
      await defaultSleepClient.chatCompletion({
        messages: [{ role: 'user', content: 'default sleep caller abort' }],
        signal: defaultSleepController.signal,
      });
    } catch (error) {
      defaultSleepCaught = error;
    }

    expect(defaultSleepCaught).toBeInstanceOf(LlmHttpError);
    const defaultSleepErr = defaultSleepCaught as LlmHttpError;
    expect(defaultSleepErr.provider).toBe('openai');
    expect(defaultSleepErr.message).not.toContain('sk-proj-defaultSleepLeak123456');
  });
});
