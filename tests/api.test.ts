import { describe, expect, it } from 'vitest';
import {
  CHAT_COMPLETIONS_URL,
  CouncilApiError,
  buildChatRequestBody,
  chat,
  errorKindForStatus,
  friendlyErrorMessage,
  isAbortError,
} from '../src/api';

type FetchHandler = (url: string, init: RequestInit) => Response | Promise<Response>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function mockFetch(handler: FetchHandler): { fetchImpl: typeof fetch; calls: Array<{ url: string; init: RequestInit; body: any }> } {
  const calls: Array<{ url: string; init: RequestInit; body: any }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const requestInit = init ?? {};
    const body = typeof requestInit.body === 'string' ? JSON.parse(requestInit.body) : requestInit.body;
    calls.push({ url, init: requestInit, body });
    return handler(url, requestInit);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const MESSAGES = [
  { role: 'system' as const, content: 'You are a test voice.' },
  { role: 'user' as const, content: 'Hello there' },
];

const OK_PAYLOAD = {
  id: 'chatcmpl-test',
  choices: [{ index: 0, message: { role: 'assistant', content: '  A clear answer.  ' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
};

describe('request shape', () => {
  it('builds the documented Chat Completions body', () => {
    const body = buildChatRequestBody({
      model: 'openai/gpt-5.4-nano',
      messages: MESSAGES,
      maxTokens: 700,
      extra: { reasoning_effort: 'low' },
    });
    expect(body).toEqual({
      reasoning_effort: 'low',
      model: 'openai/gpt-5.4-nano',
      messages: MESSAGES,
      max_tokens: 700,
    });
  });

  it('does not let extra fields override model, messages, or max_tokens', () => {
    const body = buildChatRequestBody({
      model: 'x-ai/grok-4.3',
      messages: MESSAGES,
      maxTokens: 500,
      extra: { model: 'evil', max_tokens: 1, temperature: 0.8 },
    });
    expect(body['model']).toBe('x-ai/grok-4.3');
    expect(body['max_tokens']).toBe(500);
    expect(body['messages']).toEqual(MESSAGES);
    expect(body['temperature']).toBe(0.8);
  });
});

describe('chat', () => {
  it('posts to the current Pollinations endpoint with the bearer key', async () => {
    const { fetchImpl, calls } = mockFetch(() => jsonResponse(OK_PAYLOAD));
    const result = await chat({
      apiKey: 'sk_test_user_key',
      model: 'openai/gpt-5.4-nano',
      messages: MESSAGES,
      maxTokens: 700,
      extra: { reasoning_effort: 'low' },
      fetchImpl,
    });

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe('https://gen.pollinations.ai/v1/chat/completions');
    expect(call.url).toBe(CHAT_COMPLETIONS_URL);
    expect(call.init.method).toBe('POST');
    expect(call.init.headers).toMatchObject({
      'Content-Type': 'application/json',
      Authorization: 'Bearer sk_test_user_key',
    });
    expect(call.body).toEqual({
      reasoning_effort: 'low',
      model: 'openai/gpt-5.4-nano',
      messages: MESSAGES,
      max_tokens: 700,
    });
    expect(result.text).toBe('A clear answer.');
    expect(result.usage).toEqual({ promptTokens: 120, completionTokens: 45 });
    expect(result.finishReason).toBe('stop');
  });

  it('reads content given as an array of text parts', async () => {
    const { fetchImpl } = mockFetch(() =>
      jsonResponse({
        choices: [
          {
            message: { content: [{ type: 'text', text: 'Part one. ' }, { type: 'text', text: 'Part two.' }] },
            finish_reason: 'stop',
          },
        ],
      }),
    );
    const result = await chat({ apiKey: 'sk_x', model: 'm', messages: MESSAGES, maxTokens: 100, fetchImpl });
    expect(result.text).toBe('Part one. Part two.');
    expect(result.usage).toBeNull();
  });

  it('refuses to call Pollinations without a key', async () => {
    const { fetchImpl, calls } = mockFetch(() => jsonResponse(OK_PAYLOAD));
    await expect(chat({ apiKey: '', model: 'm', messages: MESSAGES, maxTokens: 100, fetchImpl })).rejects.toMatchObject({
      kind: 'auth',
    });
    expect(calls).toHaveLength(0);
  });

  it('maps an expired key (401) to an auth error', async () => {
    const { fetchImpl } = mockFetch(() =>
      jsonResponse({ success: false, status: 401, error: { code: 'UNAUTHORIZED', message: 'A valid API key is required.' } }, 401),
    );
    const error = await chat({ apiKey: 'sk_x', model: 'm', messages: MESSAGES, maxTokens: 100, fetchImpl }).catch((e) => e);
    expect(error).toBeInstanceOf(CouncilApiError);
    expect(error.kind).toBe('auth');
    expect(error.status).toBe(401);
    expect(friendlyErrorMessage(error)).toMatch(/Connect your account again/i);
  });

  it('maps an empty balance (402) to a balance error', async () => {
    const { fetchImpl } = mockFetch(() =>
      jsonResponse({ success: false, status: 402, error: { code: 'PAYMENT_REQUIRED', message: 'Budget exceeded' } }, 402),
    );
    const error = await chat({ apiKey: 'sk_x', model: 'm', messages: MESSAGES, maxTokens: 100, fetchImpl }).catch((e) => e);
    expect(error.kind).toBe('balance');
    expect(friendlyErrorMessage(error)).toMatch(/balance or key budget/i);
  });

  it('treats a JSON budget reply with zero usage as a balance error', async () => {
    const { fetchImpl } = mockFetch(() =>
      jsonResponse({ success: false, status: 402, error: { code: 'PAYMENT_REQUIRED', message: 'No budget' }, usage: { prompt_tokens: 0, completion_tokens: 0 } }),
    );
    const error = await chat({ apiKey: 'sk_x', model: 'm', messages: MESSAGES, maxTokens: 100, fetchImpl }).catch((e) => e);
    expect(error.kind).toBe('balance');
  });

  it('maps rate limits and server failures', async () => {
    const rate = mockFetch(() => jsonResponse({ error: { code: 'RATE_LIMITED', message: 'slow down' } }, 429));
    await expect(chat({ apiKey: 'k', model: 'm', messages: MESSAGES, maxTokens: 100, fetchImpl: rate.fetchImpl })).rejects.toMatchObject({
      kind: 'rate',
      status: 429,
    });
    const server = mockFetch(() => new Response('bad gateway', { status: 502 }));
    await expect(chat({ apiKey: 'k', model: 'm', messages: MESSAGES, maxTokens: 100, fetchImpl: server.fetchImpl })).rejects.toMatchObject({
      kind: 'server',
      status: 502,
    });
  });

  it('maps network failures', async () => {
    const { fetchImpl } = mockFetch(() => {
      throw new TypeError('Failed to fetch');
    });
    await expect(chat({ apiKey: 'k', model: 'm', messages: MESSAGES, maxTokens: 100, fetchImpl })).rejects.toMatchObject({
      kind: 'network',
    });
  });

  it('maps aborts', async () => {
    const { fetchImpl } = mockFetch(() => {
      throw Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' });
    });
    await expect(chat({ apiKey: 'k', model: 'm', messages: MESSAGES, maxTokens: 100, fetchImpl })).rejects.toMatchObject({
      kind: 'aborted',
    });
    expect(isAbortError({ name: 'AbortError' })).toBe(true);
    expect(isAbortError(new Error('other'))).toBe(false);
  });

  it('passes the abort signal to fetch', async () => {
    const controller = new AbortController();
    const { fetchImpl, calls } = mockFetch(() => jsonResponse(OK_PAYLOAD));
    await chat({ apiKey: 'k', model: 'm', messages: MESSAGES, maxTokens: 100, signal: controller.signal, fetchImpl });
    expect(calls[0]?.init.signal).toBe(controller.signal);
  });

  it('retries once with a larger cap when a reasoning model spends its output budget', async () => {
    const { fetchImpl, calls } = mockFetch((_url, _init) => {
      if (calls.length === 1) {
        return jsonResponse({ success: false, status: 400, error: { code: 'output_token_limit_exceeded', message: 'Increase max_tokens.' } }, 400);
      }
      return jsonResponse(OK_PAYLOAD);
    });
    const result = await chat({ apiKey: 'k', model: 'x-ai/grok-4.3', messages: MESSAGES, maxTokens: 700, fetchImpl });
    expect(result.text).toBe('A clear answer.');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.body.max_tokens).toBe(700);
    expect(calls[1]?.body.max_tokens).toBe(1400);
  });

  it('does not retry a content policy block', async () => {
    const { fetchImpl, calls } = mockFetch(() =>
      jsonResponse({ success: false, status: 400, error: { code: 'content_blocked', message: 'Blocked' } }, 400),
    );
    await expect(chat({ apiKey: 'k', model: 'm', messages: MESSAGES, maxTokens: 100, fetchImpl })).rejects.toMatchObject({
      kind: 'blocked',
    });
    expect(calls).toHaveLength(1);
  });

  it('maps a provider content policy refusal (422) to a blocked error', async () => {
    const { fetchImpl, calls } = mockFetch(() =>
      jsonResponse({ success: false, status: 422, error: { code: 'content_policy_violation', message: 'Content policy violation' } }, 422),
    );
    const error = await chat({ apiKey: 'k', model: 'm', messages: MESSAGES, maxTokens: 100, fetchImpl }).catch((e) => e);
    expect(error).toBeInstanceOf(CouncilApiError);
    expect(error.kind).toBe('blocked');
    expect(error.status).toBe(422);
    expect(friendlyErrorMessage(error)).toMatch(/content policy blocked/i);
    expect(calls).toHaveLength(1);
  });

  it('retries with a larger token cap when an answer is cut off at the length limit (finish_reason "length")', async () => {
    const { fetchImpl, calls } = mockFetch(() => {
      if (calls.length < 3) {
        return jsonResponse({ choices: [{ message: { content: '' }, finish_reason: 'length' }], usage: { prompt_tokens: 300, completion_tokens: 700 } });
      }
      return jsonResponse(OK_PAYLOAD);
    });
    const result = await chat({ apiKey: 'k', model: 'minimax/minimax-m3', messages: MESSAGES, maxTokens: 700, fetchImpl });
    expect(result.text).toBe('A clear answer.');
    expect(calls.map((call) => call.body.max_tokens)).toEqual([700, 1400, 2800]);
  });

  it('gives up with a clear truncation error after the last retry is also cut off', async () => {
    const { fetchImpl, calls } = mockFetch(() =>
      jsonResponse({ choices: [{ message: { content: '' }, finish_reason: 'length' }], usage: { prompt_tokens: 300, completion_tokens: 700 } }),
    );
    const error = await chat({ apiKey: 'k', model: 'minimax/minimax-m3', messages: MESSAGES, maxTokens: 700, fetchImpl }).catch((e) => e);
    expect(error).toBeInstanceOf(CouncilApiError);
    expect(error.kind).toBe('truncated');
    expect(error.code).toBe('output_token_limit_exceeded');
    expect(friendlyErrorMessage(error)).toMatch(/ran out of room/i);
    expect(calls.map((call) => call.body.max_tokens)).toEqual([700, 1400, 2800]);
  });

  it('never returns a cut-off answer as final: after three cut-off attempts it fails with a truncation error', async () => {
    const partial = 'This answer is cut off in the middle of a sentence and must not be shown as complete.';
    const { fetchImpl, calls } = mockFetch(() =>
      jsonResponse({ choices: [{ message: { content: partial }, finish_reason: 'length' }], usage: { prompt_tokens: 300, completion_tokens: 700 } }),
    );
    const error = await chat({ apiKey: 'k', model: 'minimax/minimax-m3', messages: MESSAGES, maxTokens: 1400, fetchImpl }).catch((e) => e);
    expect(error).toBeInstanceOf(CouncilApiError);
    expect(error.kind).toBe('truncated');
    expect(error.code).toBe('output_token_limit_exceeded');
    // 1400 -> 2800 -> 4096 (hard cap), then give up.
    expect(calls.map((call) => call.body.max_tokens)).toEqual([1400, 2800, 4096]);
  });

  it('retries HTTP 400 output_token_limit_exceeded up to three times with growing caps', async () => {
    const { fetchImpl, calls } = mockFetch(() =>
      jsonResponse({ success: false, status: 400, error: { code: 'output_token_limit_exceeded', message: 'Increase max_tokens.' } }, 400),
    );
    const error = await chat({ apiKey: 'k', model: 'm', messages: MESSAGES, maxTokens: 700, fetchImpl }).catch((e) => e);
    expect(error.kind).toBe('truncated');
    expect(calls.map((call) => call.body.max_tokens)).toEqual([700, 1400, 2800]);
  });

  it('rejects a response with no choices', async () => {
    const { fetchImpl } = mockFetch(() => jsonResponse({ choices: [] }));
    await expect(chat({ apiKey: 'k', model: 'm', messages: MESSAGES, maxTokens: 100, fetchImpl })).rejects.toMatchObject({
      kind: 'empty',
    });
  });
});

describe('error helpers', () => {
  it('classifies HTTP statuses', () => {
    expect(errorKindForStatus(401)).toBe('auth');
    expect(errorKindForStatus(402)).toBe('balance');
    expect(errorKindForStatus(403)).toBe('forbidden');
    expect(errorKindForStatus(429)).toBe('rate');
    expect(errorKindForStatus(422)).toBe('blocked');
    expect(errorKindForStatus(400, 'content_blocked')).toBe('blocked');
    expect(errorKindForStatus(422, 'content_policy_violation')).toBe('blocked');
    expect(errorKindForStatus(400, 'OUTPUT_TOKEN_LIMIT_EXCEEDED')).toBe('truncated');
    expect(errorKindForStatus(400, 'OTHER')).toBe('bad_request');
    expect(errorKindForStatus(503)).toBe('server');
    expect(errorKindForStatus(418)).toBe('unknown');
  });

  it('always gives a readable message', () => {
    expect(friendlyErrorMessage(new Error('boom'))).toMatch(/Something went wrong/);
    expect(friendlyErrorMessage(new CouncilApiError('Rate limited', { kind: 'rate' }))).toMatch(/limiting requests/);
    expect(friendlyErrorMessage(new CouncilApiError('Cut off', { kind: 'truncated' }))).toMatch(/ran out of room/);
  });
});
