#!/usr/bin/env node
/**
 * Verify that every model used by The Five Chairs is still listed by
 * Pollinations and still eligible for Quest credit (paid_only !== true).
 *
 * Usage: npm run check:models
 * Requires network access to https://gen.pollinations.ai/text/models.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const castSource = await readFile(path.join(root, 'src', 'cast.ts'), 'utf8');

/** Extract `model: '...'` ids and the MODEL_PRICES entries from cast.ts. */
function readPricesFromSource(source) {
  const prices = new Map();
  const entryRe = /'([a-z0-9-]+\/[a-z0-9.:-]+)':\s*\{\s*id:\s*'[^']+',\s*shortName:\s*'[^']+',\s*promptPerMillionUsd:\s*([0-9.]+),\s*completionPerMillionUsd:\s*([0-9.]+),\s*paidOnly:\s*(true|false),?\s*\}/g;
  let match;
  while ((match = entryRe.exec(source)) !== null) {
    prices.set(match[1], {
      promptPerMillionUsd: Number(match[2]),
      completionPerMillionUsd: Number(match[3]),
      paidOnly: match[4] === 'true',
    });
  }
  const used = new Set();
  const modelRe = /model:\s*'([a-z0-9-]+\/[a-z0-9.:-]+)'/g;
  while ((match = modelRe.exec(source)) !== null) used.add(match[1]);
  return { prices, used: [...used] };
}

const { prices, used } = readPricesFromSource(castSource);
if (used.length === 0 || prices.size === 0) {
  console.error('Could not read models from src/cast.ts');
  process.exit(1);
}

console.log(`Checking ${used.length} models against https://gen.pollinations.ai/text/models ...`);
const response = await fetch('https://gen.pollinations.ai/text/models', { headers: { Accept: 'application/json' } });
if (!response.ok) {
  console.error(`Model list request failed: HTTP ${response.status}`);
  process.exit(1);
}
const list = await response.json();
const byName = new Map((Array.isArray(list) ? list : list.data ?? []).map((model) => [model.name, model]));

let failures = 0;
for (const id of used) {
  const live = byName.get(id);
  const local = prices.get(id);
  const problems = [];
  if (!live) problems.push('missing from /text/models');
  if (!local) problems.push('missing from MODEL_PRICES');
  if (live && live.paid_only === true) problems.push('is paid_only (Quest credit cannot pay)');
  if (live && !live.pricing?.promptTextTokens) problems.push('has no live price');
  if (live && !live.pricing?.completionTextTokens) problems.push('has no live completion price');
  if (live && local) {
    const livePrompt = Number(live.pricing?.promptTextTokens) * 1_000_000;
    const liveCompletion = Number(live.pricing?.completionTextTokens) * 1_000_000;
    if (Math.abs(livePrompt - local.promptPerMillionUsd) > 1e-6) {
      problems.push(`prompt price changed: local ${local.promptPerMillionUsd}/M vs live ${livePrompt}/M`);
    }
    if (Math.abs(liveCompletion - local.completionPerMillionUsd) > 1e-6) {
      problems.push(`completion price changed: local ${local.completionPerMillionUsd}/M vs live ${liveCompletion}/M`);
    }
  }
  if (live && live.paid_only === true) {
    // extra clarity for the most important failure
  }
  if (problems.length > 0) {
    failures += 1;
    console.error(`FAIL ${id}: ${problems.join('; ')}`);
  } else {
    const health = live.health?.status ?? 'unknown';
    console.log(`ok   ${id}  (quest-credit eligible, health: ${health})`);
  }
}

if (failures > 0) {
  console.error(`${failures} model check(s) failed.`);
  process.exit(1);
}
console.log('All models are listed, quest-credit eligible, and priced as expected.');
