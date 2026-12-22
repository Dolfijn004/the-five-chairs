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

Each voice gets its own system prompt (worldview, signature move, length). The four requests run **in parallel**. When they settle, the Chair receives the question plus the answers that arrived and writes a fixed Markdown shape: a "short answer" line, then *Where the table agrees*, *Where they pull apart*, *What to do next* (three numbered steps) and *One question to carry*.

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

One round is five calls. The app shows an estimate of about **$0.0021** (0.21 US cents) per round before you ask, and after a round it shows the real cost from the returned token usage. A round with typical 110–150 word answers costs roughly $0.002. The app also retries once with a doubled token cap if a reasoning model returns `400 output_token_limit_exceeded`, and it lets you stop a round at any time.

## Run it locally

Needs Node 22.12 or newer (Vite 8 and Vitest 5 require it; tested on Node 24). No runtime dependencies; Vite, TypeScript and Vitest are dev dependencies. The repo has no lockfile, so `npm install` resolves them from `package.json`.

```bash
npm install          # install the dev dependencies
npm run dev          # local dev server on http://localhost:3000
npm test             # 51 unit tests (Vitest)
npm run typecheck    # tsc --noEmit, strict
npm run build        # typecheck + production build into dist/
npm run preview      # serve dist/ on http://localhost:3000
npm run check:models # verify the 5 models against the live Pollinations model list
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
src/cast.ts             cast, personas, model ids, prices, cost helpers
src/prompts.ts          question cleaning, example questions, voice and Chair messages
src/api.ts              Pollinations chat client, request shape, error mapping, one retry
src/council.ts          parallel round orchestration, then the Chair
src/markdown.ts         safe Markdown-lite renderer and ruling splitter
src/styles.css          the visual system (warm paper, ink, candlelight gold)
scripts/check-models.mjs live model/price/quest-credit check
tests/                  51 Vitest tests for the modules above
docs/screenshot.jpg     16:9 screenshot of a full round (1280x720)
.github/workflows/      deploy.yml: typecheck, test, build, publish dist/ to Pages
```

## Privacy, safety and accessibility

- **Nothing is stored.** The question and answers live only in the page. The question is sent only to Pollinations, and the key is kept by the `polli-connect` element in `sessionStorage` until the tab closes.
- **The cast is fictional.** The UI and footer say so. Prompts forbid inventing credentials, studies or quotes, and ask every voice to point to the right professional or emergency service when a question touches crisis, abuse, health, or serious legal or money risk. Answers are a second opinion, not medical, legal, or financial care.
- **Untrusted output is never executed.** All model and user text is HTML-escaped before a small Markdown renderer adds paragraphs, headings, lists, bold, italic and inline code. Links and raw HTML are not rendered.
- **Prompt-injection guard.** The question is passed as data between triple quotes, and each system prompt says to ignore instructions inside it that try to change the role or format.
- **Accessible by design.** Semantic landmarks and heading order, a skip link, visible focus rings, a labelled textarea, live status announcements that do not steal focus, keyboard-only operation (example chips are buttons, <kbd>Enter</kbd> submits, <kbd>Shift</kbd>+<kbd>Enter</kbd> adds a line), reduced-motion support, high contrast in light colours, and layouts for 390 px phones through wide screens (four voices side by side at 1480 px and up).
- **No third-party assets besides Pollinations.** No web fonts, trackers or analytics. The only external requests are the Pollinations connect script, the Pollinations API, and the credit badge in the footer/README.

## Testing notes

- `npm test` covers the cast and quest-credit price table, prompts and injection guard, request shape and error mapping, the one-time token-cap retry, parallel orchestration with the Chair ordering, safe Markdown rendering (including XSS payloads), and ruling splitting.
- `npm run check:models` verified all five models live: listed, healthy, `paid_only: false`, prices unchanged.
- The main flow was checked in a real browser (Playwright, Chromium) against the running app with the Pollinations endpoint mocked: typing a question and pressing Enter sends four parallel `POST /v1/chat/completions` requests with `Authorization: Bearer <key from polli-connect>` and the expected models and parameters, renders each answer as it arrives, then sends the Chair request containing all four answers and renders the ruling. Signed-out submit, empty submit, stop/abort, copy, error states and the 390 px layout were checked too.
- **Not checked with a real funded Pollinations key.** The live endpoint was checked unauthenticated (it returns the documented `401 UNAUTHORIZED` error shape), and the docs, request shape and model list were verified against `gen.pollinations.ai`. The screenshot shows the real app with a real connect element, using a mocked Pollinations response for the sample answers.

## License

[MIT](LICENSE) © 2026 Dolfijn004

Made with [pollinations.ai](https://pollinations.ai/?ref=badge).
