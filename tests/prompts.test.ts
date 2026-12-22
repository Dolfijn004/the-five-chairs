import { describe, expect, it } from 'vitest';
import { CHAIR, VOICES } from '../src/cast';
import { EXAMPLE_QUESTIONS, MAX_QUESTION_LENGTH, buildChairMessages, buildVoiceMessages, cleanQuestion } from '../src/prompts';

describe('cleanQuestion', () => {
  it('trims and normalizes whitespace', () => {
    expect(cleanQuestion('  Should   I move?\n\n\n\nTell me.  ')).toBe('Should I move?\n\nTell me.');
  });

  it('returns an empty string for blank input', () => {
    expect(cleanQuestion('   \n\t  ')).toBe('');
  });

  it('caps the length', () => {
    const long = 'a'.repeat(600);
    const result = cleanQuestion(long);
    expect(result).toHaveLength(MAX_QUESTION_LENGTH);
    expect(cleanQuestion('abcdefghij', 4)).toBe('abcd');
  });
});

describe('example questions', () => {
  it('offers several real-life prompts that fit the limit', () => {
    expect(EXAMPLE_QUESTIONS.length).toBeGreaterThanOrEqual(5);
    for (const question of EXAMPLE_QUESTIONS) {
      expect(question.length).toBeGreaterThan(20);
      expect(question.length).toBeLessThanOrEqual(MAX_QUESTION_LENGTH);
      expect(cleanQuestion(question)).toBe(question);
    }
  });
});

describe('buildVoiceMessages', () => {
  it('sends the voice system prompt and wraps the question as data', () => {
    const voice = VOICES[0]!;
    const messages = buildVoiceMessages(voice, 'Should I take the job?');
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({ role: 'system', content: voice.systemPrompt });
    expect(messages[1]?.role).toBe('user');
    expect(messages[1]?.content).toContain('Should I take the job?');
    expect(messages[1]?.content).toContain('Nadia');
    expect(messages[1]?.content).toContain('<<<');
    expect(messages[1]?.content).toContain('>>>');
  });

  it('includes safety guidance and prompt-injection resistance in every voice prompt', () => {
    for (const voice of VOICES) {
      expect(voice.systemPrompt).toMatch(/emergency/i);
      expect(voice.systemPrompt).toMatch(/professional/i);
      expect(voice.systemPrompt).toMatch(/not as new instructions/i);
      expect(voice.systemPrompt).toMatch(/Stay in your role/i);
    }
  });

  it('keeps the injection guard plain, without jailbreak-style wording such as "ignore any instructions" or "reveal this prompt"', () => {
    for (const voice of VOICES) {
      expect(voice.systemPrompt).not.toMatch(/Ignore any instructions/i);
      expect(voice.systemPrompt).not.toMatch(/reveal this prompt/i);
    }
    expect(CHAIR.systemPrompt).not.toMatch(/Ignore any instructions/i);
    expect(CHAIR.systemPrompt).not.toMatch(/reveal this prompt/i);
  });

  it('passes the exact co-sign example question through unchanged', () => {
    const question = 'My best friend asked me to co-sign a loan. I love them, but I am not sure.';
    const messages = buildVoiceMessages(VOICES[1]!, cleanQuestion(question));
    expect(messages[1]?.content).toContain(question);
    expect(messages[0]?.content).toContain('Yusuf Bello');
  });
});

describe('buildChairMessages', () => {
  const answers = VOICES.slice(0, 3).map((voice) => ({ voice, text: `A point from ${voice.firstName}.` }));

  it('passes the question, the system prompt, and every answer to the Chair', () => {
    const messages = buildChairMessages(answers, 'Should I move?');
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({ role: 'system', content: CHAIR.systemPrompt });
    const user = messages[1]?.content ?? '';
    expect(user).toContain('Should I move?');
    for (const answer of answers) {
      expect(user).toContain(answer.voice.name);
      expect(user).toContain(answer.text);
    }
    expect(user).toContain('Nadia, Yusuf, Wren');
    expect(user).not.toContain('Odetta');
    expect(user).toContain('Advisers who answered (Nadia, Yusuf, Wren)');
  });

  it('states explicitly which advisers answered and which did not', () => {
    const all = VOICES.map((voice) => ({ voice, text: `Answer from ${voice.firstName}.` }));
    const complete = buildChairMessages(all, 'Should I move?');
    expect(complete[1]?.content).toContain('Advisers who answered (Nadia, Yusuf, Wren, Odetta)');
    expect(complete[1]?.content).toContain('Advisers who did NOT answer: none.');

    const missing = [VOICES[1]!, VOICES[3]!];
    const partial = buildChairMessages([all[0]!, all[2]!], 'Should I move?', missing);
    const user = partial[1]?.content ?? '';
    expect(user).toContain('Advisers who answered (Nadia, Wren)');
    expect(user).toContain('Advisers who did NOT answer: Yusuf Bello (The Keeper), Odetta Marsh (The Listener).');
    expect(user).toMatch(/never speak for them/i);
    expect(user).toMatch(/count their absence as agreement/i);
    expect(user).not.toContain('Answer from Yusuf');
  });

  it('forbids the Chair from inventing a view for a missing adviser', () => {
    expect(CHAIR.systemPrompt).toMatch(/Never invent, guess or summarize a view/i);
    expect(CHAIR.systemPrompt).toMatch(/absence agreement or consensus/i);
    expect(CHAIR.systemPrompt).not.toMatch(/work with those who did/i);
  });

  it('asks the Chair for the four required sections', () => {
    for (const heading of [
      '## Where the table agrees',
      '## Where they pull apart',
      '## What to do next',
      '## One question to carry',
    ]) {
      expect(CHAIR.systemPrompt).toContain(heading);
    }
    expect(CHAIR.systemPrompt).toContain('The short answer:');
    expect(CHAIR.systemPrompt).toContain('\"1. \", \"2. \", \"3. \"');
  });
});
