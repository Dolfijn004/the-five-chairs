import { describe, expect, it } from 'vitest';
import { VOICES } from '../src/cast';
import { planRetry, saveRound, loadRound, clearSavedRound, type SavedRound } from '../src/retry';
import type { VoiceAnswer } from '../src/prompts';

function voice(id: string) {
  return VOICES.find((candidate) => candidate.id === id)!;
}

function answer(id: string, text = `Saved answer from ${id}.`): VoiceAnswer {
  const v = voice(id);
  return { voice: v, text, model: v.model };
}

function answersFor(ids: string[]): Partial<Record<string, VoiceAnswer>> {
  const result: Partial<Record<string, VoiceAnswer>> = {};
  for (const id of ids) result[id] = answer(id);
  return result;
}

class MemoryStorage implements Storage {
  private items = new Map<string, string>();
  get length(): number {
    return this.items.size;
  }
  clear(): void {
    this.items.clear();
  }
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
}

describe('planRetry', () => {
  it('asks only the Chair when all four answers are saved', () => {
    const plan = planRetry(answersFor(['nadia', 'yusuf', 'wren', 'odetta']));

    expect(plan.chairOnly).toBe(true);
    expect(plan.missing).toEqual([]);
    expect(Object.keys(plan.previous)).toEqual(['nadia', 'yusuf', 'wren', 'odetta']);
  });

  it('asks only the missing voices and keeps the saved answers when a voice failed', () => {
    const plan = planRetry(answersFor(['nadia', 'wren', 'odetta']));

    expect(plan.chairOnly).toBe(false);
    expect(plan.missing).toEqual(['yusuf']);
    expect(Object.keys(plan.previous).sort()).toEqual(['nadia', 'odetta', 'wren']);
    expect(plan.previous.yusuf).toBeUndefined();
  });

  it('asks all four voices again when no answer was saved', () => {
    const plan = planRetry({});

    expect(plan.chairOnly).toBe(false);
    expect(plan.missing).toEqual(['nadia', 'yusuf', 'wren', 'odetta']);
    expect(plan.previous).toEqual({});
  });

  it('ignores empty answers and treats only answered seats as saved', () => {
    const plan = planRetry({ nadia: answer('nadia', '   '), yusuf: answer('yusuf') });

    expect(plan.chairOnly).toBe(false);
    expect(plan.missing).toEqual(['nadia', 'wren', 'odetta']);
    expect(plan.previous.nadia).toBeUndefined();
  });
});

describe('saved round snapshot', () => {
  const chairFailed: SavedRound = {
    question: 'My best friend asked me to co-sign a loan. I love them, but I am not sure.',
    voices: {
      nadia: { text: 'Nadia kept.', model: voice('nadia').model, error: '' },
      yusuf: { text: 'Yusuf kept.', model: voice('yusuf').model, error: '' },
      wren: { text: 'Wren kept.', model: voice('wren').model, error: '' },
      odetta: { text: 'Odetta kept.', model: voice('odetta').model, error: '' },
    },
    chair: { status: 'error', text: '', error: 'The Chair could not finish.' },
    missing: [],
    failed: 0,
    aborted: false,
    costUsd: 0.0019,
  };

  it('keeps all four answers and the Chair error over a reload so only the Chair is retried', () => {
    const storage = new MemoryStorage();
    saveRound(storage, chairFailed);

    const loaded = loadRound(storage);
    expect(loaded).toEqual(chairFailed);

    const answers: Partial<Record<string, VoiceAnswer>> = {};
    for (const voiceItem of VOICES) {
      const saved = loaded!.voices[voiceItem.id];
      if (saved?.text) answers[voiceItem.id] = { voice: voiceItem, text: saved.text, model: saved.model };
    }
    const plan = planRetry(answers);
    expect(plan.chairOnly).toBe(true);
    expect(plan.missing).toEqual([]);
    expect(plan.previous.nadia?.text).toBe('Nadia kept.');
  });

  it('round-trips an incomplete round with a missing seat', () => {
    const storage = new MemoryStorage();
    const incomplete: SavedRound = {
      ...chairFailed,
      voices: {
        nadia: chairFailed.voices.nadia!,
        yusuf: { text: '', model: '', error: 'Blocked by provider content policy.' },
        wren: chairFailed.voices.wren!,
        odetta: chairFailed.voices.odetta!,
      },
      chair: { status: 'incomplete', text: '', error: '' },
      missing: ['yusuf'],
      failed: 1,
    };
    saveRound(storage, incomplete);
    expect(loadRound(storage)).toEqual(incomplete);
  });

  it('derives the missing seats from the saved answers instead of trusting a stale list', () => {
    const storage = new MemoryStorage();
    // A stale snapshot claims Yusuf is missing, but his saved answer is present.
    saveRound(storage, { ...chairFailed, missing: ['yusuf'], failed: 1 });
    const loaded = loadRound(storage);
    expect(loaded?.missing).toEqual([]);
    expect(loaded?.voices.yusuf?.text).toBe('Yusuf kept.');
  });

  it('returns null for broken or incomplete snapshots and clears on request', () => {
    const storage = new MemoryStorage();
    expect(loadRound(storage)).toBeNull();
    storage.setItem('five-chairs:round', 'not json');
    expect(loadRound(storage)).toBeNull();
    storage.setItem('five-chairs:round', JSON.stringify({ question: 'Q', voices: {}, chair: { status: 'done' } }));
    expect(loadRound(storage)).toBeNull();
    storage.setItem(
      'five-chairs:round',
      JSON.stringify({ ...chairFailed, chair: { status: 'incomplete', text: '', error: '' }, missing: [] }),
    );
    expect(loadRound(storage)).toBeNull();

    saveRound(storage, chairFailed);
    clearSavedRound(storage);
    expect(loadRound(storage)).toBeNull();
  });

  it('survives storage that throws', () => {
    const brokenStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    } as unknown as Storage;
    expect(() => saveRound(brokenStorage, chairFailed)).not.toThrow();
    expect(() => clearSavedRound(brokenStorage)).not.toThrow();
    expect(loadRound(brokenStorage)).toBeNull();
  });
});
