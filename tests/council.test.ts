import { describe, expect, it } from 'vitest';
import { CAST, CHAIR, VOICES, seatOptions } from '../src/cast';
import { CHAT_COMPLETIONS_URL, CouncilApiError, chat } from '../src/api';
import { askWithFallback, runCouncil, type ChatFn, type RoundHandlers } from '../src/council';
import { markdownToPlain, renderMarkdownLite, splitRuling } from '../src/markdown';
import type { ChatRequestOptions, ChatResult } from '../src/api';
import type { VoiceAnswer } from '../src/prompts';

/** The exact question from the live failure report (screenshot). */
const COSIGN_QUESTION = 'My best friend asked me to co-sign a loan. I love them, but I am not sure.';

interface Recorded {
  events: string[];
  requests: ChatRequestOptions[];
}

function voice(id: string) {
  return VOICES.find((candidate) => candidate.id === id)!;
}

/** Models in the fallback chain of each seat, primary first. */
const NADIA_MODELS = seatOptions(voice('nadia')).map((option) => option.model);
const YUSUF_MODELS = seatOptions(voice('yusuf')).map((option) => option.model);
const WREN_MODELS = seatOptions(voice('wren')).map((option) => option.model);
const ODETTA_MODELS = seatOptions(voice('odetta')).map((option) => option.model);
const CHAIR_MODELS = seatOptions(CHAIR).map((option) => option.model);

function makeHandlers(recorded: Recorded): RoundHandlers {
  return {
    onVoiceDone(id, _text, model) {
      recorded.events.push(`voice-done:${id}:${model}`);
    },
    onVoiceError(id) {
      recorded.events.push(`voice-error:${id}`);
    },
    onRoundIncomplete(missing) {
      recorded.events.push(`round-incomplete:${missing.join('+')}`);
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

type Behavior = (request: ChatRequestOptions, attempt: number) => ChatResult | Promise<ChatResult>;

/** Build a chat function from per-model behaviors. Unlisted models answer normally. */
function makeChat(recorded: Recorded, behaviors: Record<string, Behavior> = {}, delayMs = 0): ChatFn {
  const attempts = new Map<string, number>();
  return async (request: ChatRequestOptions): Promise<ChatResult> => {
    recorded.requests.push(request);
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (request.signal?.aborted) {
      throw new CouncilApiError('Stopped.', { kind: 'aborted' });
    }
    const attempt = (attempts.get(request.model) ?? 0) + 1;
    attempts.set(request.model, attempt);
    const behavior = behaviors[request.model];
    if (behavior) return behavior(request, attempt);
    const isChair = request.messages[0]?.content === CHAIR.systemPrompt;
    return {
      text: isChair
        ? 'The short answer: **test it first**.\n\n## Where the table agrees\nAll four want a trial.\n\n## What they pull apart\nThey differ on speed.\n\n## What to do next\n1. First step.\n2. Second step.\n3. Third step.\n\n## One question to carry\n**What would make you say no?**'
        : `Answer from ${request.model} (${isChair ? 'chair' : 'voice'})`,
      usage: { promptTokens: 100, completionTokens: 50 },
      finishReason: 'stop',
    };
  };
}

const blocked = () => {
  throw new CouncilApiError('Request blocked by provider content filter.', {
    status: 422,
    code: 'content_policy_violation',
    kind: 'blocked',
  });
};

const truncated = () => {
  throw new CouncilApiError('The model ran out of room before it answered. Try again.', {
    code: 'output_token_limit_exceeded',
    kind: 'truncated',
  });
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('runCouncil', () => {
  it('runs all four voices in parallel, then the Chair', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    let inFlight = 0;
    let maxInFlight = 0;
    const base = makeChat(recorded, {}, 15);
    const chatFn: ChatFn = async (request) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const result = await base(request);
      inFlight -= 1;
      return result;
    };

    const controller = new AbortController();
    const summary = await runCouncil('Should I take the job?', 'sk_test', makeHandlers(recorded), controller.signal, chatFn);

    expect(summary).toEqual({ answered: 4, failed: 0, chairDone: true, incomplete: false, aborted: false });
    expect(maxInFlight).toBe(4);
    expect(recorded.requests).toHaveLength(5);

    // First four requests are the voices, one per primary model, in cast order.
    const voiceRequests = recorded.requests.slice(0, 4);
    expect(voiceRequests.map((request) => request.model)).toEqual(VOICES.map((v) => v.model));
    for (const request of voiceRequests) {
      expect(request.apiKey).toBe('sk_test');
      expect(request.messages[1]?.content).toContain('Should I take the job?');
      expect(request.signal).toBe(controller.signal);
    }

    // The fifth request is the Chair, sent after every voice event.
    const chairRequest = recorded.requests[4]!;
    expect(chairRequest.model).toBe(CHAIR.model);
    const chairUserMessage = chairRequest.messages[1]?.content ?? '';
    for (const v of VOICES) {
      expect(chairUserMessage).toContain(v.name);
    }
    expect(chairUserMessage).toContain('Advisers who answered (Nadia, Yusuf, Wren, Odetta)');
    expect(chairUserMessage).toContain('Advisers who did NOT answer: none.');
    expect(chairUserMessage).toContain('Answer from openai/gpt-5.4-nano (voice)');

    const chairStartIndex = recorded.events.indexOf('chair-start');
    const chairDoneIndex = recorded.events.indexOf('chair-done');
    expect(chairStartIndex).toBeGreaterThan(-1);
    expect(chairDoneIndex).toBeGreaterThan(chairStartIndex);
    for (const v of VOICES) {
      expect(recorded.events.indexOf(`voice-done:${v.id}:${v.model}`)).toBeLessThan(chairStartIndex);
    }
    // Four voice usages plus one chair usage were reported.
    expect(recorded.events.filter((event) => event.startsWith('usage:'))).toHaveLength(5);
  });

  it('recovers the exact co-sign question from the live failure with backup models', async () => {
    // Reproduces the live incident:
    // - Nadia (primary) answers.
    // - Yusuf's primary (mistral-large-3) is blocked by the provider content filter; glm-5.3-flash answers instead.
    // - Wren's primary (grok-4.3) is blocked too; deepseek-v4.1-flash answers instead.
    // - Odetta's primary (minimax-m3) runs out of room with no answer; a retry with a larger cap answers.
    // - The Chair then rules over all four answers.
    const recorded: Recorded = { events: [], requests: [] };
    let chairReply = '';
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string; max_tokens: number; messages: Array<{ role: string; content: string }> };
      const isChair = body.messages[0]?.content === CHAIR.systemPrompt;
      recorded.requests.push({
        apiKey: 'sk_test',
        model: body.model,
        messages: body.messages as ChatRequestOptions['messages'],
        maxTokens: body.max_tokens,
      });
      if (body.model === 'mistralai/mistral-large-3' || body.model === 'x-ai/grok-4.3') {
        return jsonResponse({ success: false, status: 422, error: { code: 'content_policy_violation', message: 'Content policy violation' } }, 422);
      }
      if (body.model === 'minimax/minimax-m3' && body.max_tokens < 2800) {
        return jsonResponse({ choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'length' }], usage: { prompt_tokens: 300, completion_tokens: 700 } });
      }
      const text = isChair
        ? 'The short answer: **do not co-sign yet**.\n\n## Where the table agrees\nAll four want the terms in writing.\n\n## What they pull apart\nNadia wants a smaller yes, Yusuf wants a cap.\n\n## What to do next\n1. Ask for the terms.\n\n2. Cap the amount.\n\n3. Set a review date.\n\n## One question to carry\n**What happens if they miss a payment?**'
        : `Grounded answer from ${body.model} to: ${body.messages[1]?.content.split('\n')[2] ?? ''}`;
      if (isChair) chairReply = text;
      return jsonResponse({
        choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 300, completion_tokens: 160 },
      });
    }) as typeof fetch;
    const chatFn: ChatFn = (request) => chat({ ...request, fetchImpl });

    const controller = new AbortController();
    const summary = await runCouncil(COSIGN_QUESTION, 'sk_test', makeHandlers(recorded), controller.signal, chatFn);

    expect(summary).toEqual({ answered: 4, failed: 0, chairDone: true, incomplete: false, aborted: false });

    // Every seat answered: Nadia primary, Yusuf + Wren backups, Odetta after a token-cap retry.
    expect(recorded.events).toContain(`voice-done:nadia:${NADIA_MODELS[0]}`);
    expect(recorded.events).toContain(`voice-done:yusuf:${YUSUF_MODELS[1]}`);
    expect(recorded.events).toContain(`voice-done:wren:${WREN_MODELS[1]}`);
    expect(recorded.events).toContain(`voice-done:odetta:${ODETTA_MODELS[0]}`);
    expect(recorded.events).not.toContain('voice-error:yusuf');
    expect(recorded.events).not.toContain('voice-error:wren');
    expect(recorded.events).not.toContain('voice-error:odetta');
    expect(recorded.events.some((event) => event.startsWith('round-incomplete'))).toBe(false);

    // The token-cap retry raised minimax's cap instead of failing (Odetta starts at 1400).
    const odettaCalls = recorded.requests.filter((request) => request.model === 'minimax/minimax-m3');
    expect(odettaCalls.map((request) => request.maxTokens)).toEqual([1400, 2800]);

    // The question reached every voice request unchanged.
    const voiceRequests = recorded.requests.filter((request) => request.messages[0]?.content !== CHAIR.systemPrompt);
    expect(voiceRequests.length).toBeGreaterThanOrEqual(4);
    for (const request of voiceRequests) {
      expect(request.messages[1]?.content).toContain(`${COSIGN_QUESTION}`);
    }

    // The Chair ran last and received all four answers, with an explicit roster.
    const chairRequests = recorded.requests.filter((request) => request.messages[0]?.content === CHAIR.systemPrompt);
    expect(chairRequests).toHaveLength(1);
    expect(recorded.requests[recorded.requests.length - 1]?.model).toBe(CHAIR.model);
    const chairUser = chairRequests[0]!.messages[1]?.content ?? '';
    expect(chairUser).toContain('Advisers who answered (Nadia, Yusuf, Wren, Odetta)');
    expect(chairUser).toContain('Advisers who did NOT answer: none.');
    for (const v of VOICES) {
      expect(chairUser).toContain(v.name);
      expect(chairUser).toContain(`Grounded answer from`);
    }
    expect(chairUser).toContain('deepseek/deepseek-v4.1-flash-1017');
    expect(chairUser).toContain('z-ai/glm-5.3-flash');

    // The ruling's three steps (written with blank lines between them) render as ONE ordered list, so the page shows 1, 2, 3.
    const steps = splitRuling(chairReply).sections.find((section) => section.heading === 'What to do next');
    expect(steps).toBeDefined();
    const stepsHtml = renderMarkdownLite(steps!.body);
    expect((stepsHtml.match(/<ol>/g) ?? []).length).toBe(1);
    expect((stepsHtml.match(/<\/ol>/g) ?? []).length).toBe(1);
    expect((stepsHtml.match(/<li>/g) ?? []).length).toBe(3);
    expect(stepsHtml).toContain('<li>Ask for the terms.</li>');
    expect(stepsHtml).toContain('<li>Cap the amount.</li>');
    expect(stepsHtml).toContain('<li>Set a review date.</li>');
    expect(markdownToPlain(steps!.body)).toBe('1. Ask for the terms.\n\n2. Cap the amount.\n\n3. Set a review date.');
  });

  it('never calls the Chair when a voice fails on every model, and reports the missing seat', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const behaviors: Record<string, Behavior> = {};
    for (const model of YUSUF_MODELS) behaviors[model] = blocked;
    const chatFn = makeChat(recorded, behaviors);
    const controller = new AbortController();

    const summary = await runCouncil(COSIGN_QUESTION, 'sk_test', makeHandlers(recorded), controller.signal, chatFn);

    expect(summary).toEqual({ answered: 3, failed: 1, chairDone: false, incomplete: true, aborted: false });
    // Yusuf tried his primary and both backups before giving up.
    expect(recorded.requests.filter((request) => request.model === YUSUF_MODELS[0])).toHaveLength(1);
    expect(recorded.requests.filter((request) => request.model === YUSUF_MODELS[1])).toHaveLength(1);
    expect(recorded.requests.filter((request) => request.model === YUSUF_MODELS[2])).toHaveLength(1);
    // No Chair request was sent at all.
    expect(recorded.requests.some((request) => request.messages[0]?.content === CHAIR.systemPrompt)).toBe(false);
    expect(recorded.requests.some((request) => request.model === CHAIR.model)).toBe(false);
    expect(recorded.requests).toHaveLength(3 + YUSUF_MODELS.length);
    expect(recorded.events).toContain('voice-error:yusuf');
    expect(recorded.events).toContain('round-incomplete:yusuf');
    expect(recorded.events).not.toContain('chair-start');
    expect(recorded.events).not.toContain('chair-done');
  });

  it('moves a cut-off voice to its backup model when every token-cap retry is still cut off', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const chatFn = makeChat(recorded, { [ODETTA_MODELS[0]!]: truncated });

    const summary = await runCouncil(COSIGN_QUESTION, 'sk_test', makeHandlers(recorded), new AbortController().signal, chatFn);

    expect(summary).toEqual({ answered: 4, failed: 0, chairDone: true, incomplete: false, aborted: false });
    expect(recorded.events).toContain(`voice-done:odetta:${ODETTA_MODELS[1]}`);
    expect(recorded.requests.filter((request) => request.model === ODETTA_MODELS[0])).toHaveLength(1);
    expect(recorded.requests.filter((request) => request.model === ODETTA_MODELS[1])).toHaveLength(1);
  });

  it('treats content policy and token cutoff as per-seat failures after every backup is exhausted', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const behaviors: Record<string, Behavior> = {};
    for (const model of YUSUF_MODELS) behaviors[model] = blocked;
    for (const model of ODETTA_MODELS) behaviors[model] = truncated;
    const chatFn = makeChat(recorded, behaviors);

    const summary = await runCouncil(COSIGN_QUESTION, 'sk_test', makeHandlers(recorded), new AbortController().signal, chatFn);

    expect(summary).toEqual({ answered: 2, failed: 2, chairDone: false, incomplete: true, aborted: false });
    expect(recorded.events).toContain('round-incomplete:yusuf+odetta');
    expect(recorded.requests.some((request) => request.model === CHAIR.model)).toBe(false);
  });

  it('skips the Chair when no voice answered', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const behaviors: Record<string, Behavior> = {};
    for (const v of VOICES) for (const model of seatOptions(v).map((option) => option.model)) behaviors[model] = blocked;
    const chatFn = makeChat(recorded, behaviors);

    const summary = await runCouncil('A question', 'sk_test', makeHandlers(recorded), new AbortController().signal, chatFn);

    expect(summary).toEqual({ answered: 0, failed: 4, chairDone: false, incomplete: true, aborted: false });
    expect(recorded.requests.some((request) => request.model === CHAIR.model)).toBe(false);
    expect(recorded.events).toContain('round-incomplete:nadia+yusuf+wren+odetta');
    expect(recorded.events).not.toContain('chair-start');
  });

  it('does not fall back on an auth or balance error', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const behaviors: Record<string, Behavior> = {
      [YUSUF_MODELS[0]!]: () => {
        throw new CouncilApiError('Budget exceeded', { status: 402, code: 'KEY_BUDGET_EXHAUSTED', kind: 'balance' });
      },
    };
    const chatFn = makeChat(recorded, behaviors);

    const summary = await runCouncil('A question', 'sk_test', makeHandlers(recorded), new AbortController().signal, chatFn);

    expect(summary.incomplete).toBe(true);
    expect(summary.answered).toBe(3);
    expect(recorded.requests.filter((request) => request.model === YUSUF_MODELS[0])).toHaveLength(1);
    expect(recorded.requests.some((request) => request.model === YUSUF_MODELS[1])).toBe(false);
    expect(recorded.events).not.toContain('chair-start');
  });

  it('retries only the missing seats and keeps the answers already on the table', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const yusuf = voice('yusuf');
    const previous = [
      { voice: voice('nadia'), text: 'Nadia answer kept.', model: NADIA_MODELS[0] },
      { voice: voice('wren'), text: 'Wren answer kept.', model: WREN_MODELS[0] },
      { voice: voice('odetta'), text: 'Odetta answer kept.', model: ODETTA_MODELS[0] },
    ];
    const chatFn = makeChat(recorded);

    const summary = await runCouncil(COSIGN_QUESTION, 'sk_test', makeHandlers(recorded), new AbortController().signal, chatFn, { previous });

    expect(summary).toEqual({ answered: 4, failed: 0, chairDone: true, incomplete: false, aborted: false });
    // Only Yusuf was asked again.
    const voiceRequests = recorded.requests.filter((request) => request.messages[0]?.content !== CHAIR.systemPrompt);
    expect(voiceRequests).toHaveLength(1);
    expect(voiceRequests[0]!.model).toBe(yusuf.model);
    // The Chair received the kept answers plus Yusuf's new one.
    const chairRequest = recorded.requests[recorded.requests.length - 1]!;
    expect(chairRequest.model).toBe(CHAIR.model);
    const chairUser = chairRequest.messages[1]?.content ?? '';
    expect(chairUser).toContain('Advisers who answered (Nadia, Yusuf, Wren, Odetta)');
    expect(chairUser).toContain('Nadia answer kept.');
    expect(chairUser).toContain('Wren answer kept.');
    expect(chairUser).toContain('Odetta answer kept.');
    expect(chairUser).toContain(`Answer from ${yusuf.model} (voice)`);
  });

  it('retries only the Chair with all four saved answers and makes no new voice calls', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const previous: VoiceAnswer[] = VOICES.map((v) => ({ voice: v, text: `Kept answer from ${v.name}.`, model: v.model }));
    const chatFn = makeChat(recorded);

    const summary = await runCouncil(COSIGN_QUESTION, 'sk_test', makeHandlers(recorded), new AbortController().signal, chatFn, { previous });

    expect(summary).toEqual({ answered: 4, failed: 0, chairDone: true, incomplete: false, aborted: false });
    // Exactly one request: the Chair. None of the four voices is called again.
    expect(recorded.requests).toHaveLength(1);
    expect(recorded.requests[0]!.model).toBe(CHAIR.model);
    expect(recorded.requests.some((request) => request.messages[0]?.content !== CHAIR.systemPrompt)).toBe(false);
    const chairUser = recorded.requests[0]!.messages[1]?.content ?? '';
    expect(chairUser).toContain('Advisers who answered (Nadia, Yusuf, Wren, Odetta)');
    for (const v of VOICES) expect(chairUser).toContain(`Kept answer from ${v.name}.`);
    expect(recorded.events).not.toContain('chair-error');
    expect(recorded.events.filter((event) => event.startsWith('usage:'))).toHaveLength(1);
  });

  it('keeps the four answers after a Chair failure so the retry asks only the Chair', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const saved: VoiceAnswer[] = [];
    const baseHandlers = makeHandlers(recorded);
    const collect: RoundHandlers = {
      ...baseHandlers,
      onVoiceDone(id, text, model) {
        baseHandlers.onVoiceDone(id, text, model);
        saved.push({ voice: voice(id), text, model });
      },
    };
    const chairDown: Record<string, Behavior> = {};
    for (const model of CHAIR_MODELS) {
      chairDown[model] = () => {
        throw new CouncilApiError('Upstream failed', { status: 503, kind: 'server' });
      };
    }
    const firstChat = makeChat(recorded, chairDown);

    const first = await runCouncil(COSIGN_QUESTION, 'sk_test', collect, new AbortController().signal, firstChat);

    expect(first).toEqual({ answered: 4, failed: 0, chairDone: false, incomplete: false, aborted: false });
    expect(saved).toHaveLength(4);

    // The retry reuses the four saved answers: only the Chair is called, and it succeeds.
    const retryRecorded: Recorded = { events: [], requests: [] };
    const retryChat = makeChat(retryRecorded);
    const second = await runCouncil(COSIGN_QUESTION, 'sk_test', makeHandlers(retryRecorded), new AbortController().signal, retryChat, { previous: saved });

    expect(second).toEqual({ answered: 4, failed: 0, chairDone: true, incomplete: false, aborted: false });
    expect(retryRecorded.requests).toHaveLength(1);
    expect(retryRecorded.requests[0]!.model).toBe(CHAIR.model);
    const chairUser = retryRecorded.requests[0]!.messages[1]?.content ?? '';
    for (const answer of saved) expect(chairUser).toContain(answer.text);
  });

  it('asks all four voices again when no previous answers were saved', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const chatFn = makeChat(recorded);

    const summary = await runCouncil(COSIGN_QUESTION, 'sk_test', makeHandlers(recorded), new AbortController().signal, chatFn, { previous: [] });

    expect(summary.chairDone).toBe(true);
    const voiceRequests = recorded.requests.filter((request) => request.messages[0]?.content !== CHAIR.systemPrompt);
    expect(voiceRequests.map((request) => request.model)).toEqual(VOICES.map((v) => v.model));
  });

  it('keeps saved answers and asks only the two missing voices when two seats failed', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const previous: VoiceAnswer[] = [
      { voice: voice('nadia'), text: 'Nadia kept.', model: NADIA_MODELS[0] },
      { voice: voice('wren'), text: 'Wren kept.', model: WREN_MODELS[0] },
    ];
    const chatFn = makeChat(recorded);

    const summary = await runCouncil(COSIGN_QUESTION, 'sk_test', makeHandlers(recorded), new AbortController().signal, chatFn, { previous });

    expect(summary).toEqual({ answered: 4, failed: 0, chairDone: true, incomplete: false, aborted: false });
    const voiceRequests = recorded.requests.filter((request) => request.messages[0]?.content !== CHAIR.systemPrompt);
    expect(voiceRequests.map((request) => request.model)).toEqual([voice('yusuf').model, voice('odetta').model]);
    const chairUser = recorded.requests[recorded.requests.length - 1]!.messages[1]?.content ?? '';
    expect(chairUser).toContain('Nadia kept.');
    expect(chairUser).toContain('Wren kept.');
  });

  it('reports a Chair failure without crashing the round, after trying the Chair backups', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const behaviors: Record<string, Behavior> = {};
    for (const model of CHAIR_MODELS) behaviors[model] = () => { throw new CouncilApiError('Upstream failed', { status: 503, kind: 'server' }); };
    const chatFn = makeChat(recorded, behaviors);

    const summary = await runCouncil('A question', 'sk_test', makeHandlers(recorded), new AbortController().signal, chatFn);

    expect(summary).toEqual({ answered: 4, failed: 0, chairDone: false, incomplete: false, aborted: false });
    expect(recorded.requests.filter((request) => request.model === CHAIR.model)).toHaveLength(1);
    expect(recorded.requests.filter((request) => CHAIR_MODELS.slice(1).includes(request.model))).toHaveLength(CHAIR_MODELS.length - 1);
    expect(recorded.events).toContain('chair-error');
    expect(recorded.events).not.toContain('chair-done');
  });

  it('uses a backup Chair model when the primary Chair is blocked', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const behaviors: Record<string, Behavior> = { [CHAIR.model]: blocked };
    const chatFn = makeChat(recorded, behaviors);

    const summary = await runCouncil('A question', 'sk_test', makeHandlers(recorded), new AbortController().signal, chatFn);

    expect(summary).toEqual({ answered: 4, failed: 0, chairDone: true, incomplete: false, aborted: false });
    expect(recorded.events).toContain('chair-done');
    expect(recorded.events).toContain(`usage:${CHAIR_MODELS[1]}:150`);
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
    expect(summary.incomplete).toBe(false);
    expect(recorded.events).not.toContain('chair-done');
    expect(recorded.events).not.toContain('chair-start');
    expect(recorded.events).not.toContain('round-incomplete:any');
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

    const chatFn: ChatFn = (request) => chat({ ...request, fetchImpl });
    const summary = await runCouncil('Question?', 'sk_test', makeHandlers(recorded), new AbortController().signal, chatFn);

    expect(summary.chairDone).toBe(true);
    expect(urls).toHaveLength(5);
    expect(urls.every((url) => url === CHAT_COMPLETIONS_URL)).toBe(true);
    expect(CAST.voices).toHaveLength(4);
  });
});

describe('askWithFallback', () => {
  it('returns the first good answer and reports which model gave it', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const chatFn = makeChat(recorded);
    const chain = seatOptions(voice('nadia'));
    const result = await askWithFallback(chain, [{ role: 'user', content: 'Hi' }], 'sk_test', new AbortController().signal, chatFn);
    expect(result.model).toBe(chain[0]!.model);
    expect(recorded.requests).toHaveLength(1);
  });

  it('moves to the next model on a content block and returns the backup model', async () => {
    const recorded: Recorded = { events: [], requests: [] };
    const chain = seatOptions(voice('yusuf'));
    const chatFn = makeChat(recorded, { [chain[0]!.model]: blocked });
    const result = await askWithFallback(chain, [{ role: 'user', content: 'Hi' }], 'sk_test', new AbortController().signal, chatFn);
    expect(result.model).toBe(chain[1]!.model);
    expect(recorded.requests.map((request) => request.model)).toEqual([chain[0]!.model, chain[1]!.model]);
  });
});
