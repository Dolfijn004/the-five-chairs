import { CAST, seatOptions, type ModelOption, type Usage, type Voice, type VoiceId } from './cast';
import { chat, CouncilApiError, friendlyErrorMessage, isAbortError, type ChatRequestOptions, type ChatResult } from './api';
import { buildChairMessages, buildVoiceMessages, type ChatMessage, type VoiceAnswer } from './prompts';

export type ChatFn = (options: ChatRequestOptions) => Promise<ChatResult>;

export interface RoundHandlers {
  onVoiceDone(id: VoiceId, text: string, model: string): void;
  onVoiceError(id: VoiceId, message: string): void;
  /** Called instead of starting the Chair when one or more seats have no answer. */
  onRoundIncomplete(missing: VoiceId[]): void;
  onChairStart(): void;
  onChairDone(text: string): void;
  onChairError(message: string): void;
  onUsage?(model: string, usage: Usage | null): void;
}

export interface RoundSummary {
  answered: number;
  failed: number;
  chairDone: boolean;
  /** True when at least one voice failed, so no ruling was written. */
  incomplete: boolean;
  aborted: boolean;
}

export interface RunCouncilOptions {
  /** Answers already on the table (used when retrying only the missing seats). */
  previous?: VoiceAnswer[];
}

/** Error kinds that no fallback model can fix for the same key and question. */
const STOP_FALLBACK_KINDS = new Set(['auth', 'balance', 'aborted']);

/**
 * Ask one seat, trying its primary model first and then each backup model.
 * A blocked, cut-off, rate-limited or failing model moves on to the next one.
 * Auth, balance and abort errors stop the chain at once.
 */
export async function askWithFallback(
  chain: ModelOption[],
  messages: ChatMessage[],
  apiKey: string,
  signal: AbortSignal,
  chatFn: ChatFn = chat,
  onUsage?: RoundHandlers['onUsage'],
): Promise<{ text: string; model: string }> {
  let lastError: unknown = new CouncilApiError('The model could not answer. Try again.', { kind: 'empty' });

  for (const option of chain) {
    try {
      const result = await chatFn({
        apiKey,
        model: option.model,
        messages,
        maxTokens: option.maxTokens,
        extra: option.requestExtra,
        signal,
      });
      onUsage?.(option.model, result.usage);
      const text = result.text.trim();
      if (!text) {
        throw new CouncilApiError('The model returned an empty answer.', { kind: 'empty' });
      }
      return { text, model: option.model };
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw error;
      lastError = error;
      const kind = error instanceof CouncilApiError ? error.kind : 'unknown';
      if (STOP_FALLBACK_KINDS.has(kind)) throw error;
    }
  }

  throw lastError;
}

function seatErrorMessage(error: unknown, modelsTried: number): string {
  const base = friendlyErrorMessage(error);
  if (error instanceof CouncilApiError && (error.kind === 'blocked' || error.kind === 'truncated') && modelsTried > 1) {
    return `${base} Tried ${modelsTried} models for this seat.`;
  }
  return base;
}

/**
 * Run one round of the council:
 * 1. Every voice that has no answer yet tries its primary model, then backups, in parallel.
 * 2. Only when all four voices have answered does the Chair synthesize them.
 * 3. If any seat is still missing, the round is marked incomplete and no ruling is made.
 */
export async function runCouncil(
  question: string,
  apiKey: string,
  handlers: RoundHandlers,
  signal: AbortSignal,
  chatFn: ChatFn = chat,
  options: RunCouncilOptions = {},
): Promise<RoundSummary> {
  const voices = CAST.voices;
  const previous = (options.previous ?? []).filter((answer) => voices.some((voice) => voice.id === answer.voice.id));
  const previousIds = new Set(previous.map((answer) => answer.voice.id));
  const pending = voices.filter((voice) => !previousIds.has(voice.id));

  const settled = await Promise.all(
    pending.map(async (voice): Promise<VoiceAnswer | null> => {
      const chain = seatOptions(voice);
      try {
        const { text, model } = await askWithFallback(chain, buildVoiceMessages(voice, question), apiKey, signal, chatFn, handlers.onUsage);
        handlers.onVoiceDone(voice.id, text, model);
        return { voice, text, model };
      } catch (error) {
        if (signal.aborted || isAbortError(error)) return null;
        handlers.onVoiceError(voice.id, seatErrorMessage(error, chain.length));
        return null;
      }
    }),
  );

  const byId = new Map<VoiceId, VoiceAnswer>();
  for (const answer of [...previous, ...settled.filter((answer): answer is VoiceAnswer => answer !== null)]) {
    byId.set(answer.voice.id, answer);
  }
  // Keep the cast order for the Chair.
  const answers = voices.map((voice) => byId.get(voice.id)).filter((answer): answer is VoiceAnswer => answer !== undefined);
  const missing = voices.filter((voice) => !byId.has(voice.id));
  const missingIds = missing.map((voice) => voice.id);
  const failed = missingIds.length;

  if (signal.aborted) {
    return { answered: answers.length, failed, chairDone: false, incomplete: false, aborted: true };
  }

  // Never ask the Chair to rule over an incomplete table.
  if (missing.length > 0) {
    handlers.onRoundIncomplete(missingIds);
    return { answered: answers.length, failed, chairDone: false, incomplete: true, aborted: false };
  }

  handlers.onChairStart();
  try {
    const chairText = buildChairMessages(answers, question, []);
    const { text } = await askWithFallback(seatOptions(CAST.chair), chairText, apiKey, signal, chatFn, handlers.onUsage);
    handlers.onChairDone(text);
    return { answered: answers.length, failed: 0, chairDone: true, incomplete: false, aborted: false };
  } catch (error) {
    if (signal.aborted || isAbortError(error)) {
      return { answered: answers.length, failed: 0, chairDone: false, incomplete: false, aborted: true };
    }
    handlers.onChairError(friendlyErrorMessage(error));
    return { answered: answers.length, failed: 0, chairDone: false, incomplete: false, aborted: false };
  }
}

export type { Voice };
