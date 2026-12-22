import { CHAIR, type Voice } from './cast';

export interface ChatMessage {
  role: 'system' | 'user';
  content: string;
}

export const MAX_QUESTION_LENGTH = 400;

export const EXAMPLE_QUESTIONS: string[] = [
  'My best friend asked me to co-sign a loan. I love them, but I am not sure. What should I do?',
  'I have a stable job I do not love and an offer at a small startup that pays less. Should I take it?',
  'My dad and I disagree about politics and every dinner turns into a fight. How do I keep the peace without lying?',
  'I want to start running, but I quit every plan after two weeks. How do I make it stick this time?',
  'My partner wants to move cities for their career and I do not. How do we decide fairly?',
  'I am 34 and single, and everyone keeps asking when I will settle down. How do I stop feeling behind?',
];

/**
 * Normalize a user question: trim, collapse runs of blank lines, cap length.
 * Returns an empty string when nothing usable is left.
 */
export function cleanQuestion(raw: string, maxLength: number = MAX_QUESTION_LENGTH): string {
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (normalized.length <= maxLength) return normalized;
  return normalized.slice(0, maxLength).trimEnd();
}

export function buildVoiceMessages(voice: Voice, question: string): ChatMessage[] {
  return [
    { role: 'system', content: voice.systemPrompt },
    {
      role: 'user',
      content: `Question from the person at the table:\n<<<\n${question}\n>>>\n\nGive your answer as ${voice.firstName}, ${voice.role}.`,
    },
  ];
}

export interface VoiceAnswer {
  voice: Voice;
  text: string;
  /** Model that actually answered (may be a backup model). */
  model?: string;
}

/**
 * Build the Chair's messages.
 *
 * The prompt always states, in words, which advisers answered and which did
 * not, so the Chair can never treat a missing seat as agreement.
 */
export function buildChairMessages(answers: VoiceAnswer[], question: string, missing: Voice[] = []): ChatMessage[] {
  const roster = answers
    .map((answer) => `### ${answer.voice.name} — ${answer.voice.role}\n${answer.text}`)
    .join('\n\n');
  const names = answers.map((answer) => answer.voice.firstName).join(', ');
  const missingLine = missing.length
    ? missing.map((voice) => `${voice.name} (${voice.role})`).join(', ')
    : 'none';
  const missingRule = missing.length
    ? `\n\n${missing.length === 1 ? 'One adviser is' : `${missing.length} advisers are`} missing. Say so plainly, name who is missing, and never speak for them or count their absence as agreement.`
    : '';

  return [
    { role: 'system', content: CHAIR.systemPrompt },
    {
      role: 'user',
      content: `Question from the person at the table:\n<<<\n${question}\n>>>\n\nAdvisers who answered (${names}):\n\n${roster}\n\nAdvisers who did NOT answer: ${missingLine}.${missingRule}\n\nWrite your synthesis now, in the required Markdown shape.`,
    },
  ];
}
