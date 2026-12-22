import { CAST, type Usage, type Voice, type VoiceId } from './cast';
import { chat, CouncilApiError, friendlyErrorMessage, isAbortError } from './api';
import { buildChairMessages, buildVoiceMessages, type VoiceAnswer } from './prompts';
import type { ChatRequestOptions, ChatResult } from './api';

export type ChatFn = (options: ChatRequestOptions) => Promise<ChatResult>;

export interface RoundHandlers {
  onVoiceDone(id: VoiceId, text: string): void;
  onVoiceError(id: VoiceId, message: string): void;
  onChairStart(): void;
  onChairDone(text: string): void;
  onChairError(message: string): void;
  onUsage?(model: string, usage: Usage | null): void;
}

export interface RoundSummary {
  answered: number;
  failed: number;
  chairDone: boolean;
  aborted: boolean;
}

/**
 * Run one round of the council:
 * 1. All four voices answer in parallel.
 * 2. As soon as every voice has settled, the Chair synthesizes the voices that answered.
 */
export async function runCouncil(
  question: string,
  apiKey: string,
  handlers: RoundHandlers,
  signal: AbortSignal,
  chatFn: ChatFn = chat,
): Promise<RoundSummary> {
  const voices = CAST.voices;

  const settled = await Promise.all(
    voices.map(async (voice): Promise<VoiceAnswer | null> => {
      try {
        const result = await chatFn({
          apiKey,
          model: voice.model,
          messages: buildVoiceMessages(voice, question),
          maxTokens: voice.maxTokens,
          extra: voice.requestExtra,
          signal,
        });
        handlers.onUsage?.(voice.model, result.usage);
        const text = result.text.trim();
        if (!text) {
          throw new CouncilApiError('The voice returned an empty answer.', { kind: 'empty' });
        }
        handlers.onVoiceDone(voice.id, text);
        return { voice, text };
      } catch (error) {
        if (signal.aborted || isAbortError(error)) return null;
        handlers.onVoiceError(voice.id, friendlyErrorMessage(error));
        return null;
      }
    }),
  );

  if (signal.aborted) {
    return { answered: 0, failed: 0, chairDone: false, aborted: true };
  }

  const answers = settled.filter((answer): answer is VoiceAnswer => answer !== null);
  const failed = voices.length - answers.length;

  if (answers.length === 0) {
    handlers.onChairError('No voice could answer, so the Chair has nothing to weigh yet. Try again in a moment.');
    return { answered: 0, failed, chairDone: false, aborted: false };
  }

  handlers.onChairStart();
  try {
    const result = await chatFn({
      apiKey,
      model: CAST.chair.model,
      messages: buildChairMessages(answers, question),
      maxTokens: CAST.chair.maxTokens,
      extra: CAST.chair.requestExtra,
      signal,
    });
    handlers.onUsage?.(CAST.chair.model, result.usage);
    const text = result.text.trim();
    if (!text) {
      throw new CouncilApiError('The Chair returned an empty answer.', { kind: 'empty' });
    }
    handlers.onChairDone(text);
    return { answered: answers.length, failed, chairDone: true, aborted: false };
  } catch (error) {
    if (signal.aborted || isAbortError(error)) {
      return { answered: answers.length, failed, chairDone: false, aborted: true };
    }
    handlers.onChairError(friendlyErrorMessage(error));
    return { answered: answers.length, failed, chairDone: false, aborted: false };
  }
}

export type { Voice };
