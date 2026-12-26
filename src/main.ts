import './styles.css';
import './hold.css';
import {
  CAST,
  MODEL_PRICES,
  costUsd,
  estimateRoundUsd,
  formatUsd,
  type Usage,
  type Voice,
  type VoiceId,
} from './cast';
import { EXAMPLE_QUESTIONS, MAX_QUESTION_LENGTH, cleanQuestion, type VoiceAnswer } from './prompts';
import { runCouncil } from './council';
import { escapeHtml, markdownToPlain, renderMarkdownLite, splitRuling } from './markdown';
import { clearSavedRound, loadRound, planRetry, saveRound, type SavedRound } from './retry';

/* ------------------------------------------------------------------ */
/* DOM helpers                                                         */
/* ------------------------------------------------------------------ */

function must<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Missing element: ${selector}`);
  return element;
}

const form = must<HTMLFormElement>('#ask-form');
const textarea = must<HTMLTextAreaElement>('#question');
const askBtn = must<HTMLButtonElement>('#ask-btn');
const askBtnLabel = must<HTMLElement>('#ask-btn-label');
const stopBtn = must<HTMLButtonElement>('#stop-btn');
const charCount = must<HTMLElement>('#char-count');
const formError = must<HTMLElement>('#form-error');
const callout = must<HTMLElement>('#connect-callout');
const calloutConnect = must<HTMLButtonElement>('#callout-connect');
const connectNote = must<HTMLElement>('#connect-note');
const exampleList = must<HTMLUListElement>('#example-list');
const castIntro = must<HTMLElement>('#cast-intro');
const stage = must<HTMLElement>('#stage');
const liveStatus = must<HTMLElement>('#live-status');
const askCost = must<HTMLElement>('#ask-cost');
const footerCost = must<HTMLElement>('#footer-cost');

type PolliConnectElement = HTMLElement & { apiKey?: string | null };
const connectEl = document.querySelector<PolliConnectElement>('polli-connect');

const prefersReducedMotion = (): boolean =>
  typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function announce(message: string): void {
  liveStatus.textContent = '';
  window.setTimeout(() => {
    liveStatus.textContent = message;
  }, 30);
}

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

let apiKey: string | null = null;

type VoiceStatus = 'pending' | 'done' | 'error';
type ChairStatus = 'waiting' | 'pending' | 'done' | 'error' | 'incomplete';

interface VoiceUiState {
  status: VoiceStatus;
  text: string;
  error: string;
  /** Model that actually answered (the primary or a backup). */
  model: string;
}

interface ChairUiState {
  status: ChairStatus;
  text: string;
  error: string;
}

interface RoundState {
  question: string;
  voices: Record<VoiceId, VoiceUiState>;
  /** Answers that are on the table, kept for retrying only the missing seats. */
  answers: Partial<Record<VoiceId, VoiceAnswer>>;
  /** Seats that failed in the last attempt. */
  missing: VoiceId[];
  chair: ChairUiState;
  running: boolean;
  failed: number;
  aborted: boolean;
  costUsd: number;
  controller: AbortController | null;
}

let round: RoundState | null = null;

interface StageRefs {
  title: HTMLElement;
  meta: HTMLElement;
  retryBtn: HTMLButtonElement | null;
  grid: HTMLElement;
  chairEl: HTMLElement;
  chairKicker: HTMLElement;
  chairBody: HTMLElement;
  chairCopy: HTMLButtonElement | null;
  chairCost: HTMLElement;
}

let stageRefs: StageRefs | null = null;

// Tab-scoped storage: a finished round survives a reload, and cleared when a new question starts.
const sessionStore = (() => {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
})();

function snapshotRound(state: RoundState): SavedRound {
  const voices: SavedRound['voices'] = {};
  for (const voice of CAST.voices) {
    const entry = state.voices[voice.id];
    if (entry.status === 'done') voices[voice.id] = { text: entry.text, model: entry.model, error: '' };
    else if (entry.status === 'error') voices[voice.id] = { text: '', model: '', error: entry.error };
  }
  const chairStatus = state.chair.status === 'done' || state.chair.status === 'incomplete' ? state.chair.status : 'error';
  return {
    question: state.question,
    voices,
    chair: {
      status: chairStatus,
      text: state.chair.text,
      error: state.chair.error || (chairStatus === 'error' ? 'The Chair could not finish. Try again.' : ''),
    },
    missing: state.missing,
    failed: state.failed,
    aborted: state.aborted,
    costUsd: state.costUsd,
  };
}

function restoreRound(saved: SavedRound): RoundState {
  const voices = initialVoices();
  const answers: Partial<Record<VoiceId, VoiceAnswer>> = {};
  for (const voice of CAST.voices) {
    const entry = saved.voices[voice.id];
    if (entry && entry.text.trim()) {
      const model = entry.model || voice.model;
      voices[voice.id] = { status: 'done', text: entry.text, error: '', model };
      answers[voice.id] = { voice, text: entry.text, model };
    } else {
      voices[voice.id] = {
        status: 'error',
        text: '',
        error: entry?.error || 'No answer was saved for this seat. Try again.',
        model: '',
      };
    }
  }
  return {
    question: saved.question,
    voices,
    answers,
    missing: saved.missing,
    chair: { status: saved.chair.status, text: saved.chair.text, error: saved.chair.error },
    running: false,
    failed: saved.failed,
    aborted: saved.aborted,
    costUsd: saved.costUsd,
    controller: null,
  };
}

function persistRound(state: RoundState): void {
  saveRound(sessionStore, snapshotRound(state));
}

function voiceById(id: VoiceId): Voice {
  const voice = CAST.voices.find((candidate) => candidate.id === id);
  if (!voice) throw new Error(`Unknown voice: ${id}`);
  return voice;
}

function initialVoices(): Record<VoiceId, VoiceUiState> {
  const states = {} as Record<VoiceId, VoiceUiState>;
  for (const voice of CAST.voices) {
    states[voice.id] = { status: 'pending', text: '', error: '', model: '' };
  }
  return states;
}

/* ------------------------------------------------------------------ */
/* Sign-in (Pollinations Pay drop-in)                                  */
/* ------------------------------------------------------------------ */

function syncKey(next: string | null | undefined): void {
  const key = typeof next === 'string' && next.trim() ? next.trim() : null;
  const wasConnected = apiKey !== null;
  apiKey = key;
  if (apiKey) {
    callout.hidden = true;
    connectNote.textContent = 'Connected · your balance pays';
    connectNote.classList.add('is-on');
  } else {
    callout.hidden = false;
    connectNote.textContent = 'Your Pollinations balance pays';
    connectNote.classList.remove('is-on');
  }
  if (wasConnected !== (apiKey !== null) && round && !round.running) {
    // Connection changed between rounds: keep the finished answers on screen.
    updateMeta(round);
  }
}

function initConnect(): void {
  if (!connectEl) return;
  connectEl.addEventListener('change', () => syncKey(connectEl.apiKey ?? null));
  if (connectEl.apiKey) syncKey(connectEl.apiKey);
  calloutConnect.addEventListener('click', () => {
    const innerButton = connectEl.querySelector<HTMLButtonElement>('button');
    if (innerButton) {
      innerButton.click();
    } else {
      connectEl.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' });
      connectEl.focus?.();
    }
  });
}

/* ------------------------------------------------------------------ */
/* Static content                                                      */
/* ------------------------------------------------------------------ */

function buildExamples(): void {
  exampleList.innerHTML = EXAMPLE_QUESTIONS.map(
    (question) => `<li><button type="button" class="chip" data-question="${escapeHtml(question)}">${escapeHtml(question)}</button></li>`,
  ).join('');
  exampleList.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>('.chip');
    if (!target) return;
    const question = target.dataset['question'] ?? '';
    textarea.value = question;
    updateCharCount();
    form.requestSubmit();
  });
}

function shortModelName(modelId: string): string {
  return MODEL_PRICES[modelId]?.shortName ?? modelId;
}

function buildCastIntro(): void {
  const voiceCards = CAST.voices
    .map(
      (voice) => `
      <li class="cast-card" style="--voice-color: ${voice.color}">
        <div class="cast-head">
          <span class="seal" aria-hidden="true">${escapeHtml(voice.initial)}</span>
          <div>
            <h3 class="cast-name">${escapeHtml(voice.name)}</h3>
            <p class="cast-role">${escapeHtml(voice.role)}</p>
          </div>
        </div>
        <p class="cast-motto">“${escapeHtml(voice.motto)}”</p>
        <p class="cast-bio">${escapeHtml(voice.bio)}</p>
        <p class="cast-foot"><span class="model-chip" title="Model on Pollinations: ${escapeHtml(voice.model)}">${escapeHtml(shortModelName(voice.model))}</span></p>
      </li>`,
    )
    .join('');

  castIntro.innerHTML = `
    <div class="cast-intro-head">
      <p class="eyebrow"><span class="eyebrow-dot" aria-hidden="true"></span>Meet the table</p>
      <h2 id="cast-title" class="cast-title">Four voices that rarely agree. One Chair who makes that useful.</h2>
      <p class="cast-lede">
        Every seat is a fictional character played by a different model on Pollinations. Ask one question.
        They answer at the same time, each from their own worldview.
      </p>
    </div>
    <ul class="cast-grid">
      ${voiceCards}
      <li class="cast-card cast-card-chair" style="--voice-color: ${CAST.chair.color}">
        <div class="cast-head">
          <span class="seal seal-chair" aria-hidden="true">${escapeHtml(CAST.chair.initial)}</span>
          <div>
            <h3 class="cast-name">${escapeHtml(CAST.chair.name)}</h3>
            <p class="cast-role">${escapeHtml(CAST.chair.role)}</p>
          </div>
        </div>
        <p class="cast-motto">“${escapeHtml(CAST.chair.motto)}”</p>
        <p class="cast-bio">Imani listens to all four, names where they agree and where they pull apart, and ends with steps you can start this week.</p>
        <p class="cast-foot"><span class="model-chip model-chip-dark" title="Model on Pollinations: ${escapeHtml(CAST.chair.model)}">${escapeHtml(shortModelName(CAST.chair.model))}</span></p>
      </li>
    </ul>`;
}

function updateCharCount(): void {
  const length = textarea.value.length;
  charCount.textContent = `${length}/${MAX_QUESTION_LENGTH}`;
  charCount.classList.toggle('is-near-limit', length >= MAX_QUESTION_LENGTH - 30);
}

function updateCostHints(): void {
  const estimate = estimateRoundUsd();
  const formatted = formatUsd(estimate);
  askCost.innerHTML = `One round costs about <strong>${formatted}</strong> of credit, paid from your own Pollinations balance. <span class="cost-aside">Quest credit works · 5 model calls</span>`;
  footerCost.textContent = formatted;
}

function showFormError(message: string): void {
  formError.textContent = message;
  formError.hidden = false;
  textarea.setAttribute('aria-invalid', 'true');
}

function clearFormError(): void {
  formError.hidden = true;
  formError.textContent = '';
  textarea.removeAttribute('aria-invalid');
}

/* ------------------------------------------------------------------ */
/* Stage rendering                                                     */
/* ------------------------------------------------------------------ */

function voiceCardShell(voice: Voice): string {
  return `
    <article class="voice-card" data-voice="${voice.id}" style="--voice-color: ${voice.color}" aria-labelledby="voice-${voice.id}-name">
      <header class="voice-head">
        <span class="seal" aria-hidden="true">${escapeHtml(voice.initial)}</span>
        <div class="voice-id">
          <h3 class="voice-name" id="voice-${voice.id}-name">${escapeHtml(voice.name)}</h3>
          <p class="voice-role">${escapeHtml(voice.role)}</p>
        </div>
        <span class="voice-status" data-role="status"></span>
      </header>
      <p class="voice-motto">“${escapeHtml(voice.motto)}”</p>
      <div class="voice-body" data-role="body"></div>
      <footer class="voice-foot">
        <span class="model-chip" data-role="model-chip" title="Model on Pollinations: ${escapeHtml(voice.model)}">${escapeHtml(shortModelName(voice.model))}</span>
      </footer>
    </article>`;
}

function renderStage(state: RoundState): void {
  stage.innerHTML = `
    <div class="stage-head">
      <div class="stage-head-top">
        <p class="eyebrow"><span class="eyebrow-dot" aria-hidden="true"></span>On the table</p>
        <div class="stage-tools">
          <button type="button" class="btn-text" data-action="retry" hidden>Try again</button>
          <button type="button" class="btn-text" data-action="again">Ask another question</button>
        </div>
      </div>
      <h2 id="stage-title" class="stage-question" tabindex="-1">“${escapeHtml(state.question)}”</h2>
      <p class="stage-meta" id="stage-meta"></p>
    </div>
    <div class="voices" id="voice-grid">
      ${CAST.voices.map(voiceCardShell).join('')}
    </div>
    <section class="chair" id="chair" aria-labelledby="chair-title">
      <header class="chair-head">
        <span class="seal seal-chair" aria-hidden="true">${escapeHtml(CAST.chair.initial)}</span>
        <div class="chair-id">
          <p class="chair-kicker" data-role="chair-kicker">The ruling</p>
          <h3 class="chair-title" id="chair-title">${escapeHtml(CAST.chair.name)}, ${escapeHtml(CAST.chair.role)}</h3>
        </div>
        <span class="model-chip model-chip-dark" title="Model on Pollinations: ${escapeHtml(CAST.chair.model)}">${escapeHtml(shortModelName(CAST.chair.model))}</span>
      </header>
      <div class="chair-body" data-role="chair-body"></div>
      <footer class="chair-foot">
        <button type="button" class="btn-light" data-action="copy" hidden>Copy the ruling</button>
        <span class="chair-cost" data-role="chair-cost"></span>
      </footer>
    </section>`;

  stageRefs = {
    title: must<HTMLElement>('#stage-title'),
    meta: must<HTMLElement>('#stage-meta'),
    retryBtn: stage.querySelector<HTMLButtonElement>('[data-action="retry"]'),
    grid: must<HTMLElement>('#voice-grid'),
    chairEl: must<HTMLElement>('#chair'),
    chairKicker: stage.querySelector<HTMLElement>('[data-role="chair-kicker"]') ?? must<HTMLElement>('#chair'),
    chairBody: stage.querySelector<HTMLElement>('[data-role="chair-body"]') ?? must<HTMLElement>('#chair'),
    chairCopy: stage.querySelector<HTMLButtonElement>('[data-action="copy"]'),
    chairCost: stage.querySelector<HTMLElement>('[data-role="chair-cost"]') ?? must<HTMLElement>('#chair'),
  };

  for (const voice of CAST.voices) updateVoiceCard(voice.id);
  updateChair();
  updateMeta(state);
}

function thinkingMarkup(label: string, dark = false): string {
  return `<div class="thinking${dark ? ' thinking-dark' : ''}">
      <span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>
      <span>${escapeHtml(label)}</span>
    </div>`;
}

function updateVoiceCard(id: VoiceId): void {
  if (!stageRefs || !round) return;
  const voice = voiceById(id);
  const state = round.voices[id];
  const card = stageRefs.grid.querySelector<HTMLElement>(`[data-voice="${id}"]`);
  if (!card) return;
  const body = card.querySelector<HTMLElement>('[data-role="body"]');
  const status = card.querySelector<HTMLElement>('[data-role="status"]');
  if (!body || !status) return;

  card.classList.toggle('is-pending', state.status === 'pending');
  card.classList.toggle('is-done', state.status === 'done');
  card.classList.toggle('is-error', state.status === 'error');
  body.setAttribute('aria-busy', state.status === 'pending' ? 'true' : 'false');

  if (state.status === 'pending') {
    body.innerHTML = thinkingMarkup('Thinking it through…');
    status.textContent = 'Thinking';
  } else if (state.status === 'done') {
    body.innerHTML = `<div class="answer">${renderMarkdownLite(state.text)}</div>`;
    status.textContent = 'Answered';
  } else {
    body.innerHTML = `<p class="voice-error">${escapeHtml(state.error)}</p>`;
    status.textContent = 'No answer';
  }

  // The model chip shows which model really answered (the primary or a backup).
  const chip = card.querySelector<HTMLElement>('[data-role="model-chip"]');
  if (chip) {
    const used = state.status === 'done' && state.model ? state.model : voice.model;
    chip.textContent = shortModelName(used);
    chip.title = state.status === 'done' && state.model && state.model !== voice.model
      ? `Answered by backup model ${used} on Pollinations (primary: ${voice.model})`
      : `Model on Pollinations: ${voice.model}`;
  }

  if (state.status === 'done') {
    card.setAttribute('aria-label', `${voice.name}, ${voice.role}: answered${state.model && state.model !== voice.model ? ' by a backup model' : ''}`);
  } else {
    card.removeAttribute('aria-label');
  }
}

function renderHold(missing: VoiceId[]): string {
  const names = missing.map((id) => voiceById(id).name);
  const listed = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : (names[0] ?? 'One voice');
  const seats = names.length === 1 ? 'seat' : 'seats';
  return `<div class="ruling-hold" role="status">
      <p class="ruling-hold-title">No ruling yet: the table is incomplete.</p>
      <p class="ruling-hold-text">${escapeHtml(listed)} did not answer, so ${escapeHtml(CAST.chair.name)} will not write a ruling. A ruling needs all four voices; anything less would put words or agreement in a missing voice's mouth. Your other answers stay on the table.</p>
      <button type="button" class="btn-light" data-action="retry-missing">Try the missing ${seats} again</button>
    </div>`;
}

function updateChair(): void {
  if (!stageRefs || !round) return;
  const chair = round.chair;
  const doneCount = CAST.voices.filter((voice) => round?.voices[voice.id].status === 'done').length;

  stageRefs.chairEl.classList.toggle('is-done', chair.status === 'done');
  stageRefs.chairEl.classList.toggle('is-pending', chair.status === 'pending' || chair.status === 'waiting');
  stageRefs.chairEl.classList.toggle('is-error', chair.status === 'error');
  stageRefs.chairEl.classList.toggle('is-incomplete', chair.status === 'incomplete');
  stageRefs.chairKicker.textContent = chair.status === 'incomplete' ? 'Ruling on hold' : 'The ruling';

  const copyButton = stageRefs.chairCopy;
  if (copyButton) copyButton.hidden = chair.status !== 'done';

  if (chair.status === 'waiting') {
    stageRefs.chairBody.innerHTML = thinkingMarkup('The Chair listens until every voice has spoken.', true);
  } else if (chair.status === 'pending') {
    const label = doneCount >= CAST.voices.length ? 'The Chair is weighing four voices…' : `The Chair is weighing ${doneCount} of 4 voices…`;
    stageRefs.chairBody.innerHTML = thinkingMarkup(label, true);
  } else if (chair.status === 'done') {
    stageRefs.chairBody.innerHTML = renderRuling(chair.text);
  } else if (chair.status === 'incomplete') {
    stageRefs.chairBody.innerHTML = renderHold(round.missing);
  } else {
    const keepNote =
      doneCount === CAST.voices.length
        ? `<p class="chair-keep-note" data-role="chair-keep-note">All four answers are saved. <strong>Try the Chair again</strong> asks only ${escapeHtml(CAST.chair.name)} again; the four voices will not be called again.</p>`
        : '';
    stageRefs.chairBody.innerHTML = `<p class="voice-error voice-error-dark">${escapeHtml(chair.error)}</p>${keepNote}`;
  }

  updateChairFoot();
}

function renderRuling(markdown: string): string {
  const parsed = splitRuling(markdown);
  const lede = parsed.opening ? `<div class="ruling-lede">${renderMarkdownLite(parsed.opening)}</div>` : '';
  const sections = parsed.sections.length
    ? `<div class="ruling-grid">${parsed.sections
        .map(
          (section) =>
            `<section class="ruling-section"><h3>${escapeHtml(section.heading)}</h3>${renderMarkdownLite(section.body)}</section>`,
        )
        .join('')}</div>`
    : '';
  return `<div class="ruling">${lede}${sections}</div>`;
}

function updateChairFoot(): void {
  if (!stageRefs || !round) return;
  if (round.chair.status !== 'done') {
    stageRefs.chairCost.textContent = '';
    return;
  }
  if (round.costUsd > 0) {
    stageRefs.chairCost.textContent = `About ${formatUsd(round.costUsd)} of Pollinations credit`;
  } else {
    stageRefs.chairCost.textContent = 'Paid from your Pollinations balance';
  }
}

function updateMeta(state: RoundState): void {
  if (!stageRefs) return;
  const doneCount = CAST.voices.filter((voice) => state.voices[voice.id].status === 'done').length;
  const parts: string[] = [];

  if (state.running) {
    if (state.chair.status === 'waiting') {
      parts.push(doneCount === 0 ? 'Four voices are answering in parallel' : `${doneCount} of 4 voices heard`);
    } else if (state.chair.status === 'pending') {
      parts.push(doneCount === CAST.voices.length ? 'Four voices heard' : `${doneCount} of 4 voices heard`, 'the Chair is weighing them');
    }
  } else {
    parts.push(doneCount === CAST.voices.length ? 'Four voices' : `${doneCount} of 4 voices`);
    parts.push(state.chair.status === 'incomplete' ? 'ruling on hold' : 'one Chair');
    if (state.aborted) parts.push('stopped');
    if (state.costUsd > 0) parts.push(`${formatUsd(state.costUsd)} of credit used`);
  }

  stageRefs.meta.textContent = parts.join(' · ');
  if (stageRefs.retryBtn) {
    const plan = planRetry(state.answers);
    const canRetry = state.missing.length > 0 || state.failed > 0 || state.chair.status === 'error' || state.aborted;
    stageRefs.retryBtn.hidden = state.running || !canRetry;
    stageRefs.retryBtn.textContent = plan.chairOnly
      ? 'Try the Chair again'
      : plan.missing.length === 1
        ? 'Retry missing voice'
        : plan.missing.length > 1
          ? 'Retry missing voices'
          : 'Try again';
  }
}

/* ------------------------------------------------------------------ */
/* Round lifecycle                                                     */
/* ------------------------------------------------------------------ */

function setAskingUi(running: boolean): void {
  askBtn.disabled = running;
  askBtn.classList.toggle('is-busy', running);
  askBtnLabel.textContent = running ? 'The table is talking…' : 'Ask the table';
  stopBtn.hidden = !running;
  form.classList.toggle('is-running', running);
}

function startRound(question: string): void {
  clearSavedRound(sessionStore);
  beginRound(question, {}, 0);
}

/**
 * Run a round. `previous` holds answers already on the table (a retry of the
 * missing seats keeps them), and `carriedCost` keeps the credit spent so far.
 */
function beginRound(question: string, previous: Partial<Record<VoiceId, VoiceAnswer>>, carriedCost: number): void {
  if (!apiKey) return;
  round?.controller?.abort();

  const controller = new AbortController();
  const voices = initialVoices();
  const answers: Partial<Record<VoiceId, VoiceAnswer>> = {};
  for (const voice of CAST.voices) {
    const prior = previous[voice.id];
    if (prior) {
      voices[voice.id] = { status: 'done', text: prior.text, error: '', model: prior.model ?? voice.model };
      answers[voice.id] = { ...prior, voice };
    }
  }
  const priorList = CAST.voices.map((voice) => answers[voice.id]).filter((answer): answer is VoiceAnswer => answer !== undefined);
  const retrying = priorList.length > 0;

  const state: RoundState = {
    question,
    voices,
    answers,
    missing: [],
    chair: { status: 'waiting', text: '', error: '' },
    running: true,
    failed: 0,
    aborted: false,
    costUsd: carriedCost,
    controller,
  };
  round = state;

  setAskingUi(true);
  castIntro.hidden = true;
  stage.hidden = false;
  renderStage(state);

  const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth';
  stage.scrollIntoView({ behavior, block: 'start' });
  stageRefs?.title.focus({ preventScroll: true });
  const pendingCount = CAST.voices.length - priorList.length;
  announce(
    !retrying
      ? 'Four voices are answering your question in parallel.'
      : pendingCount === 0
        ? 'All four answers are saved. Asking only the Chair again.'
        : `Trying the ${pendingCount === 1 ? 'missing voice' : 'missing voices'} again.`,
  );

  const isCurrent = (): boolean => round === state;

  runCouncil(
    question,
    apiKey,
    {
      onVoiceDone(id, text, model) {
        if (!isCurrent()) return;
        state.voices[id] = { status: 'done', text, error: '', model };
        state.answers[id] = { voice: voiceById(id), text, model };
        updateVoiceCard(id);
        updateMeta(state);
        const done = CAST.voices.filter((voice) => state.voices[voice.id].status === 'done').length;
        announce(`${voiceById(id).firstName} has answered. ${done} of 4 voices heard.`);
      },
      onVoiceError(id, message) {
        if (!isCurrent()) return;
        state.voices[id].status = 'error';
        state.voices[id].error = message;
        state.voices[id].model = '';
        updateVoiceCard(id);
        updateMeta(state);
        announce(`${voiceById(id).firstName} could not answer.`);
      },
      onRoundIncomplete(missing) {
        if (!isCurrent()) return;
        state.missing = missing;
        state.chair = { status: 'incomplete', text: '', error: '' };
        updateChair();
        updateMeta(state);
        const names = missing.map((id) => voiceById(id).name).join(', ');
        announce(`The table is incomplete: ${names} did not answer. There is no ruling yet.`);
      },
      onChairStart() {
        if (!isCurrent()) return;
        state.missing = [];
        state.chair = { status: 'pending', text: '', error: '' };
        updateChair();
        updateMeta(state);
        announce('All voices are in. The Chair is weighing them.');
      },
      onChairDone(text) {
        if (!isCurrent()) return;
        state.chair = { status: 'done', text, error: '' };
        updateChair();
        updateMeta(state);
        announce('The Chair has finished the synthesis.');
      },
      onChairError(message) {
        if (!isCurrent()) return;
        state.chair = { status: 'error', text: '', error: message };
        updateChair();
        updateMeta(state);
        announce('The Chair could not finish.');
      },
      onUsage(model: string, usage: Usage | null) {
        if (!isCurrent() || !usage) return;
        state.costUsd += costUsd(model, usage);
      },
    },
    controller.signal,
    undefined,
    { previous: priorList },
  )
    .then((summary) => {
      if (!isCurrent()) return;
      state.running = false;
      state.failed = summary.failed;
      state.aborted = summary.aborted;
      state.controller = null;

      if (summary.aborted) {
        for (const voice of CAST.voices) {
          if (state.voices[voice.id].status === 'pending') {
            state.voices[voice.id].status = 'error';
            state.voices[voice.id].error = 'Stopped before this voice answered.';
            updateVoiceCard(voice.id);
          }
        }
        if (state.chair.status === 'waiting' || state.chair.status === 'pending') {
          state.chair = { status: 'error', text: '', error: 'Stopped before the Chair spoke.' };
          updateChair();
        }
      }

      setAskingUi(false);
      updateMeta(state);
      const doneCount = CAST.voices.filter((voice) => state.voices[voice.id].status === 'done').length;
      if (summary.aborted) {
        announce('Stopped.');
      } else if (state.chair.status === 'done') {
        announce(`The table has finished: ${doneCount} voices and the Chair.`);
      } else if (summary.incomplete) {
        // The hold message and the live status already explain which seats are missing.
      } else if (doneCount === 0) {
        announce('No voice could answer. Try again in a moment.');
      } else if (doneCount === CAST.voices.length) {
        announce('The Chair could not finish. Your four answers are saved; try the Chair again.');
      } else {
        announce('The round ended before the Chair finished.');
      }
      persistRound(state);
    })
    .catch((error: unknown) => {
      if (!isCurrent()) return;
      state.running = false;
      state.failed = CAST.voices.filter((voice) => state.voices[voice.id].status !== 'done').length;
      state.controller = null;
      for (const voice of CAST.voices) {
        if (state.voices[voice.id].status === 'pending') {
          state.voices[voice.id].status = 'error';
          state.voices[voice.id].error = 'Something interrupted this answer. Try again.';
          updateVoiceCard(voice.id);
        }
      }
      const stillMissing = CAST.voices.filter((voice) => state.voices[voice.id].status !== 'done').map((voice) => voice.id);
      state.missing = stillMissing;
      if (state.chair.status === 'waiting' || state.chair.status === 'pending') {
        state.chair = stillMissing.length > 0
          ? { status: 'incomplete', text: '', error: '' }
          : { status: 'error', text: '', error: 'The Chair could not finish. Try again.' };
        updateChair();
      }
      setAskingUi(false);
      updateMeta(state);
      persistRound(state);
      console.error('Round failed unexpectedly', error);
    });
}

/** Retry only the seats that failed; answers already on the table are kept. */
function promptConnect(message = 'Connect your Pollinations account to ask the table.'): void {
  callout.hidden = false;
  callout.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' });
  callout.classList.remove('is-nudged');
  // Restart the nudge animation.
  void callout.offsetWidth;
  callout.classList.add('is-nudged');
  calloutConnect.focus();
  announce(message);
}

function retryMissing(): void {
  if (!round || round.running) return;
  if (!apiKey) {
    promptConnect('Connect your Pollinations account to try again.');
    return;
  }
  // Keep every saved answer. With all four answers saved this asks only the Chair;
  // with a missing voice it asks only that seat, then the Chair.
  const plan = planRetry(round.answers);
  beginRound(round.question, plan.previous, round.costUsd);
}

function focusAsk(): void {
  textarea.focus();
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  form.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' });
}

async function copyRuling(): Promise<void> {
  if (!round || round.chair.status !== 'done' || !stageRefs?.chairCopy) return;
  const button = stageRefs.chairCopy;
  const text = `Question: ${round.question}\n\nThe Five Chairs — ${CAST.chair.name}, ${CAST.chair.role}:\n\n${markdownToPlain(round.chair.text)}`;
  let label = 'Copy the ruling';
  try {
    await navigator.clipboard.writeText(text);
    label = 'Copied';
    announce('The ruling was copied to your clipboard.');
  } catch {
    label = 'Copy failed';
    announce('Copy failed. Select the ruling text instead.');
  }
  button.textContent = label;
  window.setTimeout(() => {
    if (stageRefs?.chairCopy === button) button.textContent = 'Copy the ruling';
  }, 2000);
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (round?.running) return;
  const question = cleanQuestion(textarea.value);
  if (question.length < 2) {
    showFormError('Write a question first. Even a rough one works.');
    textarea.focus();
    return;
  }
  clearFormError();
  if (!apiKey) {
    promptConnect();
    return;
  }
  startRound(question);
});

textarea.addEventListener('input', () => {
  updateCharCount();
  if (!formError.hidden) clearFormError();
});

textarea.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    form.requestSubmit();
  }
});

stopBtn.addEventListener('click', () => {
  round?.controller?.abort();
});

stage.addEventListener('click', (event) => {
  const target = (event.target as HTMLElement).closest<HTMLElement>('[data-action]');
  if (!target) return;
  const action = target.dataset['action'];
  if (action === 'again') {
    focusAsk();
  } else if (action === 'retry' || action === 'retry-missing') {
    if (round && !round.running) retryMissing();
  } else if (action === 'copy') {
    void copyRuling();
  }
});

/* ------------------------------------------------------------------ */
/* Init                                                                */
/* ------------------------------------------------------------------ */

function init(): void {
  buildCastIntro();
  buildExamples();
  updateCharCount();
  updateCostHints();
  syncKey(null);
  initConnect();
  const saved = loadRound(sessionStore);
  if (saved) {
    round = restoreRound(saved);
    castIntro.hidden = true;
    stage.hidden = false;
    renderStage(round);
    setAskingUi(false);
  }
}

init();
