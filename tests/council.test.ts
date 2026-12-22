import { describe, expect, it } from 'vitest';
import { CAST, CHAIR, VOICES } from '../src/cast';
import { CouncilApiError } from '../src/api';
import { CHAT_COMPLETIONS_URL } from '../src/api';
import { runCouncil, type ChatFn, type RoundHandlers } from '../src/council';
import type { ChatRequestOptions, ChatResult } from '../src/api';

interface Recorded {
  events: string[];
  requests: ChatRequestOptions[];
}

function makeHandlers(recorded: Recorded): RoundHandlers {
  return {
    onVoiceDone(id) {
      recorded.events.push(`voice-done:${id}`);
    },
    onVoiceError(id) {
      recorded.events.push(`voice-error:${id}`);
    },
    onChairStart() {
      recorded.events.push('chair-start');
    },
    onChairDone() {
      recorded.events.push('chair-done');
    },
    onChairError() {
      recorded.events.push('chair-error');
    },
    onUsage(model, usage) {
      recorded.events.push(`usage:${model}:${usage ? usage.promptTokens + usage.completionTokens : 'none'}`);
    },
  };
}

function makeChat(recorded: Recorded, options: { failModels?: string[]; delayMs?: number } = {}): ChatFn {
  const failModels = new Set(options.failModels ?? []);
  return async (request: ChatRequestOptions): Promise<ChatResult> => {
    recorded.requests.push(request);
    if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    if (failModels.has(request.model)) {
      throw new CouncilApiError(`Upstream failed for ${request.model}`, { kind: 'server', status: 503 });
    }
    if (request.signal?.aborted) {
      throw new CouncilApiError('Stopped.', { kind: 'aborted' });
    }
    // Echo the last user message so tests can inspect what the chair received.
    const lastUser = request.messages[request.messages.length - 1]?.content ?? '';
    return {
      text: `Answer from ${request.model} (${lastUser.includes('Synthesis') || lastUser.includes('synthesis') ? 'chair' : 'voice'})`,
      usage: { promptTokens: 100, completionTokens: 50 },
      finishReason: 'stop',
    };
  };
}

describe('runCouncil', () => {
  it('runs all four voices in parallel, then the Chair', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    let inFlight = 0;
    let maxInFlight = 0;
    const base = makeChat(recorded);
    const chatFn: ChatFn = async (request) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      return base(request);
    };

    const controller = new AbortController();
    const summary = await runCouncil('Should I take the job?', 'sk_test', makeHandlers(recorded), controller.signal, chatFn);

    expect(summary).toEqual({ answered: 4, failed: 0, chairDone: true, aborted: false });
    expect(maxInFlight).toBe(4);
    expect(recorded.requests).toHaveLength(5);

    // First four requests are the voices, one per voice model, in cast order.
    const voiceRequests = recorded.requests.slice(0, 4);
    expect(voiceRequests.map((request) => request.model)).toEqual(VOICES.map((voice) => voice.model));
    for (const request of voiceRequests) {
      expect(request.apiKey).toBe('sk_test');
      expect(request.messages[1]?.content).toContain('Should I take the job?');
      expect(request.signal).toBe(controller.signal);
    }

    // The fifth request is the Chair, and it is sent after every voice event.
    const chairRequest = recorded.requests[4]!;
    expect(chairRequest.model).toBe(CHAIR.model);
    const chairUserMessage = chairRequest.messages[1]?.content ?? '';
    for (const voice of VOICES) {
      expect(chairUserMessage).toContain(voice.name);
      expect(chairRequest.messages[1]?.content).not.toContain('Answer from openai/gpt-5.4-nano (chair)');
    }
    expect(chairUserMessage).toContain('Answer from openai/gpt-5.4-nano (voice)');

    const chairStartIndex = recorded.events.indexOf('chair-start');
    const chairDoneIndex = recorded.events.indexOf('chair-done');
    expect(chairStartIndex).toBeGreaterThan(-1);
    expect(chairDoneIndex).toBeGreaterThan(chairStartIndex);
    for (const voice of VOICES) {
      expect(recorded.events.indexOf(`voice-done:${voice.id}`)).toBeLessThan(chairStartIndex);
    }
    // Four voice usages plus one chair usage were reported.
    expect(recorded.events.filter((event) => event.startsWith('usage:'))).toHaveLength(5);
  });

  it('gives the Chair only the voices that answered', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const yusuf = VOICES.find((voice) => voice.id === 'yusuf')!;
    const chatFn = makeChat(recorded, { failModels: [yusuf.model] });
    const controller = new AbortController();

    const summary = await runCouncil('A question', 'sk_test', makeHandlers(recorded), controller.signal, chatFn);

    expect(summary).toEqual({ answered: 3, failed: 1, chairDone: true, aborted: false });
    expect(recorded.events).toContain('voice-error:yusuf');
    expect(recorded.events).toContain('voice-done:nadia');
    const chairRequest = recorded.requests[4]!;
    const chairUserMessage = chairRequest.messages[1]?.content ?? '';
    expect(chairUserMessage).toContain('Nadia');
    expect(chairUserMessage).not.toContain('Yusuf Bello');
    expect(chairUserMessage).not.toContain('A point from Yusuf');
  });

  it('skips the Chair when no voice answered', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const chatFn = makeChat(recorded, { failModels: VOICES.map((voice) => voice.model) });
    const controller = new AbortController();

    const summary = await runCouncil('A question', 'sk_test', makeHandlers(recorded), controller.signal, chatFn);

    expect(summary).toEqual({ answered: 0, failed: 4, chairDone: false, aborted: false });
    expect(recorded.requests).toHaveLength(4);
    expect(recorded.events).toContain('chair-error');
    expect(recorded.events).not.toContain('chair-start');
  });

  it('reports a Chair failure without crashing the round', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const chatFn = makeChat(recorded, { failModels: [CHAIR.model] });
    const controller = new AbortController();

    const summary = await runCouncil('A question', 'sk_test', makeHandlers(recorded), controller.signal, chatFn);

    expect(summary).toEqual({ answered: 4, failed: 0, chairDone: false, aborted: false });
    expect(recorded.events).toContain('chair-error');
    expect(recorded.events).not.toContain('chair-done');
  });

  it('stops cleanly when aborted before the Chair starts', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const controller = new AbortController();
    let started = 0;
    const chatFn: ChatFn = async (request) => {
      recorded.requests.push(request);
      started += 1;
      if (started === 1) controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (controller.signal.aborted) throw new CouncilApiError('Stopped.', { kind: 'aborted' });
      return { text: 'late', usage: null, finishReason: 'stop' };
    };

    const summary = await runCouncil('A question', 'sk_test', makeHandlers(recorded), controller.signal, chatFn);

    expect(summary.aborted).toBe(true);
    expect(summary.chairDone).toBe(false);
    expect(recorded.events).not.toContain('chair-done');
    expect(recorded.events).not.toContain('chair-start');
  });

  it('uses the documented endpoint for every request in a real transport round', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(url);
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: `Reply for ${body.model}` }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const { chat } = await import('../src/api');
    const chatFn: ChatFn = (request) => chat({ ...request, fetchImpl });
    const summary = await runCouncil('Question?', 'sk_test', makeHandlers(recorded), new AbortController().signal, chatFn);

    expect(summary.chairDone).toBe(true);
    expect(urls).toHaveLength(5);
    expect(urls.every((url) => url === CHAT_COMPLETIONS_URL)).toBe(true);
    expect(CAST.voices).toHaveLength(4);
  });
});
