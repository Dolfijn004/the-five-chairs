import type { ChatMessage } from './prompts';
import type { Usage } from './cast';

export const API_BASE = 'https://gen.pollinations.ai';
export const CHAT_COMPLETIONS_URL = `${API_BASE}/v1/chat/completions`;

export type ApiErrorKind =
  | 'auth'
  | 'balance'
  | 'forbidden'
  | 'rate'
  | 'blocked'
  | 'truncated'
  | 'server'
  | 'network'
  | 'empty'
  | 'bad_request'
  | 'aborted'
  | 'unknown';

export class CouncilApiError extends Error {
  status: number | null;
  code: string | null;
  kind: ApiErrorKind;

  constructor(message: string, options: { status?: number | null; code?: string | null; kind?: ApiErrorKind } = {}) {
    super(message);
    this.name = 'CouncilApiError';
    this.status = options.status ?? null;
    this.code = options.code ?? null;
    this.kind = options.kind ?? 'unknown';
  }
}

export interface ChatResult {
  text: string;
  usage: Usage | null;
  finishReason: string | null;
}

export interface ChatRequestOptions {
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  maxTokens: number;
  signal?: AbortSignal;
  /** Extra model-specific parameters (for example reasoning_effort or temperature). */
  extra?: Record<string, string | number>;
  fetchImpl?: typeof fetch;
}

export interface ChatRequestBody {
  model: string;
  messages: ChatMessage[];
  max_tokens: number;
  [key: string]: unknown;
}

/** Build the OpenAI-compatible Chat Completions request body. */
export function buildChatRequestBody(options: Pick<ChatRequestOptions, 'model' | 'messages' | 'maxTokens' | 'extra'>): ChatRequestBody {
  return {
    ...(options.extra ?? {}),
    model: options.model,
    messages: options.messages,
    max_tokens: options.maxTokens,
  };
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: string; code?: number | string };
  return candidate.name === 'AbortError' || candidate.code === 20 || candidate.code === 'ABORT_ERR';
}

export function errorKindForStatus(status: number, code?: string | null): ApiErrorKind {
  const upper = (code ?? '').toUpperCase();
  if (status === 401) return 'auth';
  if (status === 402) return 'balance';
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rate';
  if (status === 422) return 'blocked';
  if (status === 400 && (upper === 'CONTENT_BLOCKED' || upper === 'CONTENT_POLICY_VIOLATION')) return 'blocked';
  if (status === 422 && (upper === 'CONTENT_BLOCKED' || upper === '' || upper === 'CONTENT_POLICY_VIOLATION')) return 'blocked';
  if (status === 400 && upper === 'OUTPUT_TOKEN_LIMIT_EXCEEDED') return 'truncated';
  if (status === 400 || status === 413) return 'bad_request';
  if (status >= 500) return 'server';
  return 'unknown';
}

/** A short, human message for the person at the table. */
export function friendlyErrorMessage(error: unknown): string {
  if (error instanceof CouncilApiError) {
    switch (error.kind) {
      case 'auth':
        return 'Your Pollinations connection is missing or expired. Connect your account again to keep asking.';
      case 'balance':
        return 'Your Pollinations balance or key budget cannot cover this request. Add credit or reconnect with a larger budget.';
      case 'forbidden':
        return 'This connection is not allowed to use this model. Reconnect and allow text models.';
      case 'rate':
        return 'Pollinations is limiting requests right now. Wait a moment, then try again.';
      case 'blocked':
        return 'The provider content policy blocked this request. Try rephrasing the question.';
      case 'truncated':
        return 'The model ran out of room before it finished. Try again.';
      case 'bad_request':
      case 'empty':
        return error.message || 'The model could not finish an answer. Try again.';
      case 'server':
        return 'Pollinations is having a rough moment. Try again in a few seconds.';
      case 'network':
        return 'Could not reach Pollinations. Check your connection, then try again.';
      case 'aborted':
        return 'Stopped.';
      default:
        return error.message || 'Something went wrong. Try again.';
    }
  }
  return 'Something went wrong. Try again.';
}

function readErrorMessage(payload: unknown): { message: string | null; code: string | null } {
  if (!payload || typeof payload !== 'object') return { message: null, code: null };
  const record = payload as Record<string, unknown>;
  const nested = record['error'];
  if (nested && typeof nested === 'object') {
    const err = nested as Record<string, unknown>;
    return {
      message: typeof err['message'] === 'string' ? err['message'] : null,
      code: typeof err['code'] === 'string' ? err['code'] : null,
    };
  }
  if (typeof nested === 'string') return { message: nested, code: null };
  return {
    message: typeof record['message'] === 'string' ? record['message'] : null,
    code: typeof record['code'] === 'string' ? record['code'] : null,
  };
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const text = (part as Record<string, unknown>)['text'];
          if (typeof text === 'string') return text;
        }
        return '';
      })
      .join('');
  }
  return '';
}

function readUsage(payload: Record<string, unknown>): Usage | null {
  const usage = payload['usage'];
  if (!usage || typeof usage !== 'object') return null;
  const record = usage as Record<string, unknown>;
  const prompt = Number(record['prompt_tokens'] ?? record['input_tokens']);
  const completion = Number(record['completion_tokens'] ?? record['output_tokens']);
  if (!Number.isFinite(prompt) || !Number.isFinite(completion)) return null;
  return { promptTokens: prompt, completionTokens: completion };
}

function parseSuccess(payload: unknown): ChatResult {
  if (!payload || typeof payload !== 'object') {
    throw new CouncilApiError('Pollinations returned an empty response.', { kind: 'empty' });
  }
  const data = payload as Record<string, unknown>;

  // Budget errors can arrive as a JSON body with zero usage instead of an HTTP error.
  if (data['success'] === false || data['error']) {
    const { message, code } = readErrorMessage(data);
    const status = typeof data['status'] === 'number' ? (data['status'] as number) : 402;
    const kind = errorKindForStatus(status, code);
    throw new CouncilApiError(message || 'Pollinations refused the request.', {
      status,
      code,
      kind: kind === 'unknown' ? 'balance' : kind,
    });
  }

  const choices = data['choices'];
  if (!Array.isArray(choices) || choices.length === 0) {
    const { message, code } = readErrorMessage(data);
    throw new CouncilApiError(message || 'The model returned no answer.', { code, kind: 'empty' });
  }

  const choice = choices[0] as Record<string, unknown>;
  const message = choice['message'];
  const content = message && typeof message === 'object' ? (message as Record<string, unknown>)['content'] : null;
  const text = contentToText(content).trim();
  const finishReason = typeof choice['finish_reason'] === 'string' ? (choice['finish_reason'] as string) : null;
  const usage = readUsage(data);

  if (!text) {
    if (finishReason === 'length') {
      throw new CouncilApiError('The model ran out of room before it answered. Try again.', {
        code: 'output_token_limit_exceeded',
        kind: 'truncated',
      });
    }
    throw new CouncilApiError('The model returned an empty answer. Try again.', { kind: 'empty' });
  }

  return { text, usage, finishReason };
}

async function readJsonSafely(response: Response): Promise<unknown> {
  const raw = await response.text();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return { error: { message: raw.slice(0, 300), code: null } };
  }
}

/** Largest output cap used when a cut-off answer is retried. */
export const MAX_OUTPUT_RETRY_CAP = 4096;
/** How many times one model is tried when its answer is cut off. */
export const MAX_OUTPUT_ATTEMPTS = 3;
/** A partial answer at least this long is accepted if every retry is cut off. */
export const MIN_PARTIAL_CHARS = 240;

/** Grow the output cap after a cut-off answer, without going over the hard cap. */
export function nextOutputCap(maxTokens: number): number {
  return Math.min(Math.max(maxTokens * 2, maxTokens + 256), MAX_OUTPUT_RETRY_CAP);
}

/**
 * Call Pollinations Chat Completions for one model.
 *
 * When an answer is cut off by the output token cap (HTTP 400
 * output_token_limit_exceeded, or a 200 with finish_reason "length", which is
 * what reasoning models do when they spend the whole budget thinking), the
 * same model is retried with a larger cap before giving up. A long partial
 * answer is kept if every retry is still cut off.
 */
export async function chat(options: ChatRequestOptions): Promise<ChatResult> {
  const { apiKey, signal, fetchImpl = fetch } = options;
  if (!apiKey) {
    throw new CouncilApiError('No Pollinations key is connected.', { kind: 'auth', status: 401 });
  }

  let maxTokens = options.maxTokens;
  let bestPartial: ChatResult | null = null;

  for (let attempt = 0; attempt < MAX_OUTPUT_ATTEMPTS; attempt += 1) {
    const body = buildChatRequestBody({ ...options, maxTokens });
    let response: Response;
    try {
      response = await fetchImpl(CHAT_COMPLETIONS_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        throw new CouncilApiError('Stopped.', { kind: 'aborted' });
      }
      throw new CouncilApiError('Could not reach Pollinations.', { kind: 'network' });
    }

    const payload = await readJsonSafely(response);

    if (!response.ok) {
      const { message, code } = readErrorMessage(payload);
      const kind = errorKindForStatus(response.status, code);
      const limitHit = response.status === 400 && (code ?? '').toUpperCase() === 'OUTPUT_TOKEN_LIMIT_EXCEEDED';
      if (limitHit && attempt < MAX_OUTPUT_ATTEMPTS - 1) {
        maxTokens = nextOutputCap(maxTokens);
        continue;
      }
      throw new CouncilApiError(message || `Pollinations returned HTTP ${response.status}.`, {
        status: response.status,
        code,
        kind,
      });
    }

    let result: ChatResult;
    try {
      result = parseSuccess(payload);
    } catch (error) {
      if (error instanceof CouncilApiError && error.kind === 'truncated' && attempt < MAX_OUTPUT_ATTEMPTS - 1) {
        maxTokens = nextOutputCap(maxTokens);
        continue;
      }
      throw error;
    }

    if (result.finishReason === 'length') {
      if (result.text.length >= (bestPartial?.text.length ?? 0)) bestPartial = result;
      if (attempt < MAX_OUTPUT_ATTEMPTS - 1) {
        maxTokens = nextOutputCap(maxTokens);
        continue;
      }
      if (bestPartial && bestPartial.text.length >= MIN_PARTIAL_CHARS) return bestPartial;
      throw new CouncilApiError('The model ran out of room before it finished. Try again.', {
        code: 'output_token_limit_exceeded',
        kind: 'truncated',
      });
    }

    return result;
  }

  throw new CouncilApiError('The model could not finish an answer. Try again.', { kind: 'truncated' });
}
