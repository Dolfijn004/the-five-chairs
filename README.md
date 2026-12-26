[![Made with pollinations.ai](https://raw.githubusercontent.com/pollinations/pollinations/main/packages/ui/src/brand/badge-made-with.svg)](https://pollinations.ai/?ref=badge)

# The Five Chairs

**A council of voices for real-life questions.** Ask one real question. Four stubbornly different advisers answer at the same time, each from their own worldview. Then **The Chair** turns their disagreement into one practical ruling: where they agree, where they pull apart, three steps for this week, and one question to carry.

Built for Pollinations quest [#23940](https://github.com/pollinations/pollinations/issues/23940). It runs entirely in your browser, has no server of its own, and uses Pollinations as its only backend.

- **Live app:** <https://dolfijn004.github.io/the-five-chairs/>
- **Repo:** <https://github.com/Dolfijn004/the-five-chairs>
- **Screenshot (16:9):** [`docs/screenshot.jpg`](docs/screenshot.jpg)

![The Five Chairs — question, four answers, and the Chair's ruling](docs/screenshot.jpg)

## The cast

Every seat is a fictional character with an original name, worldview and emblem. Each one is played by a different model on Pollinations.

| Seat | Role | Worldview | Model on Pollinations |
| --- | --- | --- | --- |
| Nadia Sol | The Builder | "Start with what your hands can reach." Most problems shrink once you touch them. | `openai/gpt-5.4-nano` |
| Yusuf Bello | The Keeper | "Every choice keeps something and leaves something." Thinks in decades. | `mistralai/mistral-large-3` |
| Wren Park | The Spark | "The obvious answer is one option too few." A cheap experiment beats a brave guess. | `x-ai/grok-4.3` |
| Odetta Marsh | The Listener | "Every question is also about someone you love." Hears what is underneath. | `minimax/minimax-m3` |
| Imani Vale | The Chair | "The table argues. I make the argument useful." | `openai/gpt-5.6-luna` |

Each voice gets its own system prompt (worldview, signature move, length). The four requests run **in parallel**, and each seat falls back to backup models if its primary is blocked or cut off. The Chair runs only when all four voices have answered; it receives the question, all four answers and an explicit list of who answered and who did not, and writes a fixed Markdown shape: a "short answer" line, then *Where the table agrees*, *Where they pull apart*, *What to do next* (three numbered steps) and *One question to carry*.

## Sign-in and billing

- Sign-in is the drop-in Pollinations Pay element from [`BRING_YOUR_OWN_POLLEN.md`](https://github.com/pollinations/pollinations/blob/main/BRING_YOUR_OWN_POLLEN.md):

  ```html
  <script defer src="https://cdn.jsdelivr.net/npm/@pollinations/ui@0.1.0-alpha.54/dist/connect.js"></script>
  <polli-connect budget="2" expiry="7" models="text" label="Connect to ask"></polli-connect>
  ```

- The app reads the user's key from `connect.apiKey` and listens for the element's `change` event. It never asks for, shows, logs, or hardcodes an API key.
- **The user's own Pollinations balance or Quest credit pays for every request.** The consent screen asks for at most a $2 budget, 7 days, and text models only; the user can lower or revoke it at any time.
- Requests go straight from the browser to Pollinations:

  ```http
  POST https://gen.pollinations.ai/v1/chat/completions
  Authorization: Bearer <connect.apiKey>
  Content-Type: application/json

  { "model": "...", "messages": [ ... ], "max_tokens": 700 }
  ```

  This is the current OpenAI-compatible text endpoint from the [API reference](https://gen.pollinations.ai/docs). Some models also get `reasoning_effort: "low"` (to keep reasoning tokens and cost down) or `temperature` (only where the model supports it).
- Without a connection, the ask card shows a clear callout with a Connect button; submitting without a connection nudges that callout and focuses it instead of sending anything.
- Errors are explained in plain words: expired key (401), balance or budget (402), forbidden model (403), rate limit (429), content block (400/422), and server or network trouble.

## Models and cost

All five models are **quest-credit eligible**: on 2026-12-22 every one was listed by [`GET https://gen.pollinations.ai/text/models`](https://gen.pollinations.ai/text/models) with `paid_only: false` and `health.status: "healthy"`. The default experience uses no paid-only models. `npm run check:models` re-checks the live list, flag and prices against the table in `src/cast.ts`.

| Model | Prompt $/1M tokens | Completion $/1M tokens | Role |
| --- | ---: | ---: | --- |
| `openai/gpt-5.4-nano` | 0.15 | 0.9375 | Nadia |
| `mistralai/mistral-large-3` | 0.375 | 1.125 | Yusuf |
| `x-ai/grok-4.3` | 0.9375 | 1.875 | Wren |
| `minimax/minimax-m3` | 0.30 | 1.20 | Odetta |
| `openai/gpt-5.6-luna` | 0.15 | 0.90 | The Chair |

One round is five calls on the primary models. The app shows an estimate of about **$0.0021** (0.21 US cents) per round before you ask, and after a round it shows the real cost from the returned token usage. A round with typical 110–150 word answers costs roughly $0.002. The app lets you stop a round at any time.

## Reliability and fallbacks

A live round on an ordinary question (the co-sign example) showed two provider-side failure modes: Mistral and xAI refused the prompt with HTTP `422 content_policy_violation` (a filter at the provider, not a Pollinations input check — none of these models has `required_safety`), and `minimax-m3` spent its whole output cap on reasoning tokens and returned `finish_reason: "length"` with no text. The prompts were also reworded to keep the injection guard plain, but the guarantee is the backup chain, not the wording.

- **Fallback chain per seat.** Every seat has two backup models, all quest-credit eligible (official models, `paid_only: false`, `required_safety: []`). The primary is tried first; a blocked, cut-off, empty, rate-limited or failing model moves on to the next backup. Auth and balance errors stop at once, because a backup model cannot fix them. The model chip on each card shows the model that really answered.
- **Token-cap retry.** An answer cut off by the output cap (HTTP `400 output_token_limit_exceeded`, or `200` with `finish_reason: "length"`) is retried on the same model with a larger cap, up to three attempts (most seats start at 700 tokens: 700 → 1400 → 2800; Odetta's `minimax-m3` starts at 1400 because a live round showed it spends 700 on reasoning: 1400 → 2800 → 4096). A cut-off answer is never shown as final: if every retry is still cut off, the seat moves on to its backup model.
- **The Chair never rules on a partial table.** The Chair runs only when all four voices have answered. If a seat is still missing after its backups, the round is marked incomplete: the page shows "No ruling yet: the table is incomplete", names the missing seats, and offers **Try the missing seats again**, which retries only those seats and keeps the answers already on the table. The Chair prompt also lists, in words, which advisers answered and which did not.
- **Retry keeps saved answers.** If all four voices answered but the Chair failed, the four answers stay on the table. The page says so in the Chair panel and offers **Try the Chair again**, which asks only the Chair with the saved answers; the four voices are not called again and cost nothing more. The same is true after a reload: the finished round is kept in this tab's session storage until the tab closes. When voices are missing, retry still asks only the missing seats.

| Backup model | Prompt $/1M | Completion $/1M | Backs up |
| --- | ---: | ---: | --- |
| `openai/gpt-6-luna` | 0.075 | 0.375 | Nadia, Yusuf, Odetta, The Chair |
| `z-ai/glm-5.3-flash` | 0.1125 | 0.375 | Yusuf, Wren, The Chair |
| `deepseek/deepseek-v4.1-flash-1017` | 0.15 | 0.60 | Wren |
| `meta/llama-3.3-70b-instruct` | 0.5325 | 0.5325 | Nadia, Odetta |

## Run it locally

Needs Node 22.12 or newer (Vite 8 and Vitest 5 require it; tested on Node 24). No runtime dependencies; Vite, TypeScript and Vitest are dev dependencies. The repo has no lockfile, so `npm install` resolves them from `package.json`.

```bash
npm install          # install the dev dependencies
npm run dev          # local dev server on http://localhost:3000
npm test             # 86 unit tests (Vitest)
npm run typecheck    # tsc --noEmit, strict
npm run build        # typecheck + production build into dist/
npm run preview      # serve dist/ on http://localhost:3000
npm run check:models # verify all 9 primary and backup models against the live Pollinations model list
```

Open the app, click **Connect to ask** (Pollinations Pay), approve a small budget, type a question (or click an example chip) and press <kbd>Enter</kbd>. Sign-in returns your key to the page through the connect element; the app stores nothing else.

### Deploying

The build is a static site (`dist/`) with a relative base (`base: './'`), so it works from any sub-path, including the GitHub Pages project URL `/the-five-chairs/`.

- Pages is set to **Source: GitHub Actions**.
- [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) runs on every push to `main`: `npm install`, `npm run typecheck`, `npm test`, `npm run build`, then uploads `dist/` and deploys it with `actions/deploy-pages`.
- To publish elsewhere, run `npm run build` and serve `dist/` from any static host.

No environment variables, secrets, App Key or backend are required.

## What is in the box

```
index.html              page shell: header, ask form, examples, footer, polli-connect
src/main.ts             UI state, rendering, events, sign-in wiring, copy button
src/cast.ts             cast, personas, model ids, prices, fallback chains, cost helpers
src/prompts.ts          question cleaning, example questions, voice and Chair messages
src/api.ts              Pollinations chat client, request shape, error mapping, token-cap retry
src/council.ts          parallel round orchestration, fallback chains, Chair gate
src/markdown.ts         safe Markdown-lite renderer and ruling splitter
src/retry.ts            retry plan (Chair only vs missing seats) and session snapshot
src/styles.css          the visual system (warm paper, ink, candlelight gold)
src/hold.css            "ruling on hold" panel shown when the table is incomplete
scripts/check-models.mjs live model/price/quest-credit check
tests/                  86 Vitest tests for the modules above
docs/screenshot.jpg     16:9 screenshot of a full round (1280x720)
.github/workflows/      deploy.yml: typecheck, test, build, publish dist/ to Pages
```

## Privacy, safety and accessibility

- **Only the browser keeps it.** The question and answers are sent only to Pollinations. A finished round is saved in this tab's session storage so a reload keeps the answers; it disappears when the tab closes. The key is kept by the `polli-connect` element in `sessionStorage` until the tab closes.
- **The cast is fictional.** The UI and footer say so. Prompts forbid inventing credentials, studies or quotes, and ask every voice to point to the right professional or emergency service when a question touches crisis, abuse, health, or serious legal or money risk. Answers are a second opinion, not medical, legal, or financial care.
- **Untrusted output is never executed.** All model and user text is HTML-escaped before a small Markdown renderer adds paragraphs, headings, lists, bold, italic and inline code. Links and raw HTML are not rendered.
- **Prompt-injection guard.** The question is passed as data between `<<<` and `>>>` markers, and each system prompt says to treat orders inside it as part of the question, not as new instructions, and to stay in role.
- **Accessible by design.** Semantic landmarks and heading order, a skip link, visible focus rings, a labelled textarea, live status announcements that do not steal focus, keyboard-only operation (example chips are buttons, <kbd>Enter</kbd> submits, <kbd>Shift</kbd>+<kbd>Enter</kbd> adds a line), reduced-motion support, high contrast in light colours, and layouts for 390 px phones through wide screens (four voices side by side at 1480 px and up).
- **No third-party assets besides Pollinations.** No web fonts, trackers or analytics. The only external requests are the Pollinations connect script, the Pollinations API, and the credit badge in the footer/README.

## Testing notes

- `npm test` covers the cast and quest-credit price table (primary and backup models), prompts and injection guard, request shape and error mapping, the token-cap retry (700 → 1400 → 2800, partial answers, truncation error), parallel orchestration with the Chair ordering, fallback chains per seat, the Chair gate (no ruling over a missing seat), retrying only missing seats, the Chair-only retry that keeps all four saved answers and makes no new voice calls, full retry when no answers were saved, the session snapshot that survives a reload, the explicit answered / did-not-answer roster in the Chair prompt, safe Markdown rendering (including XSS payloads), loose numbered lists that must render as one `<ol>` (1, 2, 3), and ruling splitting.
- Regression tests replay the exact question from the live failure ("My best friend asked me to co-sign a loan. I love them, but I am not sure.") with mocked API answers: Mistral and xAI `422 content_policy_violation`, minimax `finish_reason: "length"` with no text, and the three-step ruling written with blank lines between steps and `1.` on every line.
- `npm run check:models` verified all nine models live (five primaries, four backups): listed, healthy, `paid_only: false`, `required_safety: []`, prices unchanged.
- The main flow was checked in a real browser (Playwright, Chromium) against the running app with the Pollinations endpoint mocked: typing a question and pressing Enter sends four parallel `POST /v1/chat/completions` requests with `Authorization: Bearer <key from polli-connect>` and the expected models and parameters, renders each answer as it arrives, then sends the Chair request containing all four answers and renders the ruling. Signed-out submit, empty submit, stop/abort, copy, error states and the 390 px layout were checked too.
- **Live test note.** A first real round with a funded key, on the co-sign example, hit provider content-policy refusals on Mistral and xAI and a token-cap cut-off on minimax. The fallback chains, the token-cap retry and the Chair gate above handle those cases, and the mocked tests replay them; a fresh live round with a real key is still worth running after each model or provider change.
- **Not checked automatically with a real funded Pollinations key.** The live endpoint was checked unauthenticated (it returns the documented `401 UNAUTHORIZED` error shape), and the docs, request shape and model list were verified against `gen.pollinations.ai`. The screenshot shows the real app with a real connect element, using a mocked Pollinations response for the sample answers.

## License

[MIT](LICENSE) © 2026 Dolfijn004

Made with [pollinations.ai](https://pollinations.ai/?ref=badge).
