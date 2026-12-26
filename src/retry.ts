import { VOICES, type VoiceId } from './cast';
import type { VoiceAnswer } from './prompts';

export interface RetryPlan {
  /** Answers kept on the table. Only seats missing here are asked again. */
  previous: Partial<Record<VoiceId, VoiceAnswer>>;
  /** Voice seats that will be asked again. Empty means only the Chair is asked. */
  missing: VoiceId[];
  /** True when all four answers are kept, so "Try again" asks only the Chair. */
  chairOnly: boolean;
}

/**
 * Decide what "Try again" retries from the answers already on the table.
 * Missing seats are asked again and kept answers are reused. When all four
 * answers are saved, no voice is called again; only the Chair is asked.
 */
export function planRetry(answers: Partial<Record<VoiceId, VoiceAnswer>>): RetryPlan {
  const previous: Partial<Record<VoiceId, VoiceAnswer>> = {};
  for (const voice of VOICES) {
    const answer = answers[voice.id];
    if (answer && answer.text.trim()) previous[voice.id] = { ...answer, voice };
  }
  const missing = VOICES.filter((voice) => !previous[voice.id]).map((voice) => voice.id);
  return { previous, missing, chairOnly: missing.length === 0 };
}

/* ------------------------------------------------------------------ */
/* Session snapshot (tab-scoped storage, so a finished round survives  */
/* a reload without any server or account)                             */
/* ------------------------------------------------------------------ */

export const ROUND_SESSION_KEY = 'five-chairs:round';

export type SavedChairStatus = 'done' | 'error' | 'incomplete';

export interface SavedVoice {
  text: string;
  model: string;
  error: string;
}

export interface SavedRound {
  question: string;
  voices: Partial<Record<VoiceId, SavedVoice>>;
  chair: { status: SavedChairStatus; text: string; error: string };
  missing: VoiceId[];
  failed: number;
  aborted: boolean;
  costUsd: number;
}

const CHAIR_STATUSES: SavedChairStatus[] = ['done', 'error', 'incomplete'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function saveRound(storage: Storage | null | undefined, saved: SavedRound): void {
  try {
    storage?.setItem(ROUND_SESSION_KEY, JSON.stringify(saved));
  } catch {
    // Storage can be full or blocked; the answers still live in the page.
  }
}

export function clearSavedRound(storage: Storage | null | undefined): void {
  try {
    storage?.removeItem(ROUND_SESSION_KEY);
  } catch {
    // Nothing to clear.
  }
}

/** Read the snapshot back, or null when it is missing or not valid. */
export function loadRound(storage: Storage | null | undefined): SavedRound | null {
  try {
    const raw = storage?.getItem(ROUND_SESSION_KEY);
    if (!raw) return null;
    const data: unknown = JSON.parse(raw);
    if (!isRecord(data)) return null;
    if (typeof data['question'] !== 'string' || !data['question'].trim()) return null;
    if (!isRecord(data['voices']) || !isRecord(data['chair'])) return null;

    const chair = data['chair'];
    const status = chair['status'];
    if (typeof status !== 'string' || !CHAIR_STATUSES.includes(status as SavedChairStatus)) return null;
    if (typeof chair['text'] !== 'string' || typeof chair['error'] !== 'string') return null;

    if (status === 'done' && !chair['text'].trim()) return null;

    const rawVoices = data['voices'];
    const voices: Partial<Record<VoiceId, SavedVoice>> = {};
    for (const voice of VOICES) {
      const entry = rawVoices[voice.id];
      if (entry === undefined) continue;
      if (!isRecord(entry)) return null;
      if (typeof entry['text'] !== 'string' || typeof entry['model'] !== 'string' || typeof entry['error'] !== 'string') return null;
      if (!entry['text'].trim() && !entry['error'].trim()) return null;
      voices[voice.id] = { text: entry['text'], model: entry['model'], error: entry['error'] };
    }

    // Derive the missing seats from the saved answers so a stale snapshot cannot name the wrong seats.
    const missing = VOICES.filter((voice) => !voices[voice.id]?.text.trim()).map((voice) => voice.id);
    if (status === 'incomplete' && missing.length === 0) return null;

    const failed = data['failed'];
    const costUsd = data['costUsd'];
    return {
      question: data['question'],
      voices,
      chair: { status: status as SavedChairStatus, text: chair['text'], error: chair['error'] },
      missing,
      failed: typeof failed === 'number' && Number.isFinite(failed) ? failed : 0,
      aborted: data['aborted'] === true,
      costUsd: typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : 0,
    };
  } catch {
    return null;
  }
}
