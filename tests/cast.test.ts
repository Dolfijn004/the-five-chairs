import { describe, expect, it } from 'vitest';
import {
  CAST,
  CHAIR,
  MODEL_PRICES,
  USED_MODEL_IDS,
  VOICES,
  costUsd,
  estimateRoundUsd,
  formatUsd,
} from '../src/cast';

describe('cast and models', () => {
  it('seats four voices and one Chair', () => {
    expect(VOICES).toHaveLength(4);
    expect(CAST.voices.map((voice) => voice.role)).toEqual(['The Builder', 'The Keeper', 'The Spark', 'The Listener']);
    expect(CHAIR.role).toBe('The Chair');
    expect(new Set(VOICES.map((voice) => voice.id)).size).toBe(4);
    expect(new Set(VOICES.map((voice) => voice.name)).size).toBe(4);
  });

  it('uses only quest-credit eligible models (never paid-only)', () => {
    for (const modelId of USED_MODEL_IDS) {
      const info = MODEL_PRICES[modelId];
      expect(info, `price entry for ${modelId}`).toBeDefined();
      expect(info?.paidOnly, `${modelId} must not be paid-only`).toBe(false);
      expect(info?.promptPerMillionUsd).toBeGreaterThan(0);
      expect(info?.completionPerMillionUsd).toBeGreaterThan(0);
    }
  });

  it('gives every seat a different model and a different worldview', () => {
    expect(new Set(USED_MODEL_IDS).size).toBe(5);
    expect(new Set(VOICES.map((voice) => voice.systemPrompt)).size).toBe(4);
    for (const voice of VOICES) {
      expect(voice.systemPrompt).toContain(voice.name);
      expect(voice.systemPrompt).toContain(voice.role);
    }
    expect(CHAIR.systemPrompt).toContain('Imani Vale');
    expect(CHAIR.systemPrompt).toContain('The Chair');
  });

  it('keeps the round cost modest', () => {
    const estimate = estimateRoundUsd();
    expect(estimate).toBeGreaterThan(0);
    expect(estimate).toBeLessThan(0.01);
    expect(formatUsd(estimate)).toBe('$0.0021');
  });

  it('computes usage cost from the price table', () => {
    const cost = costUsd('openai/gpt-5.4-nano', { promptTokens: 1_000_000, completionTokens: 1_000_000 });
    expect(cost).toBeCloseTo(0.15 + 0.9375, 6);
    expect(costUsd('unknown/model', { promptTokens: 1000, completionTokens: 1000 })).toBe(0);
    expect(costUsd('openai/gpt-5.4-nano', { promptTokens: -5, completionTokens: -5 })).toBe(0);
  });

  it('formats small and large amounts', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(0.00206)).toBe('$0.0021');
    expect(formatUsd(0.5)).toBe('$0.50');
    expect(formatUsd(Number.NaN)).toBe('$0.00');
  });

  it('asks each model only for parameters it supports', () => {
    // mistral-large-3 does not list reasoning_effort; the others use low effort to keep costs small.
    const yusuf = VOICES.find((voice) => voice.id === 'yusuf');
    expect(yusuf?.requestExtra).not.toHaveProperty('reasoning_effort');
    expect(yusuf?.requestExtra).toHaveProperty('temperature');
    for (const voice of VOICES) {
      expect(typeof voice.maxTokens).toBe('number');
      expect(voice.maxTokens).toBeGreaterThanOrEqual(400);
      expect(voice.maxTokens).toBeLessThanOrEqual(1000);
    }
    expect(CHAIR.maxTokens).toBeGreaterThanOrEqual(800);
  });
});
