#!/usr/bin/env node
// catalog-backup.mjs — one JSON file with the whole live catalog, sent to the owner's Telegram as a
// document every night at 00:00 (Türkiye) and kept on the catalog-backup branch (owner, 2026-12-26).
//
// The catalog lives on the Cloudflare worker (api/catalog + api/overrides). If the worker or the
// catalog sites go down, this file is what brings the store back: one self-contained JSON holding
// both the merged catalog and the publisher layer (hidden/featured/custom/overrides).
//
// Env: TELEGRAM_BOT_TOKEN (GitHub secret; without it the file is still written and the Action keeps
// the branch copy), TELEGRAM_CHAT_ID (default the owner 742595201), CATALOG_URL / OVERRIDES_URL.
//
// Usage: node tools/catalog-backup.mjs [--out backup/catalog-backup.json]

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const args = process.argv.slice(2);
const arg = (name, dflt) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] ? args[at + 1] : dflt;
};
const OUT = resolve(arg('out', 'backup/catalog-backup.json'));
const CATALOG_URL = process.env.CATALOG_URL || 'https://ps5.blackboxps.workers.dev/api/catalog';
const OVERRIDES_URL = process.env.OVERRIDES_URL || 'https://ps5.blackboxps.workers.dev/api/overrides';
const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const CHAT = process.env.TELEGRAM_CHAT_ID || '742595201';

const sleep = (ms) => new Promise((resolve2) => setTimeout(resolve2, ms));

async function getJSON(url, tries = 3) {
  let last = null;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const response = await fetch(url, { headers: { 'User-Agent': 'BlackBoxCatalogBackup/1.0', Accept: 'application/json' }, signal: AbortSignal.timeout(90e3) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      return { data: JSON.parse(text), bytes: Buffer.byteLength(text) };
    } catch (error) {
      last = error;
      console.error(`[catalog-backup] ${url} attempt ${attempt}/${tries}: ${error.message}`);
      if (attempt < tries) await sleep(3000 * attempt);
    }
  }
  throw new Error(`could not read ${url}: ${last && last.message}`);
}

async function sendDocument(path, caption) {
  if (!TOKEN) {
    console.log('[catalog-backup] TELEGRAM_BOT_TOKEN is not set; the file is not sent');
    return false;
  }
  const { readFileSync } = await import('node:fs');
  const bytes = readFileSync(path);
  const form = new FormData();
  form.append('chat_id', CHAT);
  form.append('caption', caption.slice(0, 1024));
  form.append('disable_notification', 'true');
  form.append('document', new Blob([bytes], { type: 'application/json' }), path.split(/[\\/]/).pop());
  const response = await fetch(`https://api.telegram.org/bot${TOKEN}/sendDocument`, { method: 'POST', body: form, signal: AbortSignal.timeout(180e3) });
  const text = await response.text();
  if (!response.ok) throw new Error(`Telegram refused the document: HTTP ${response.status} ${text.slice(0, 200)}`);
  console.log('[catalog-backup] sent to Telegram as a document');
  return true;
}

async function main() {
  const now = new Date();
  const iso = now.toISOString();
  const catalog = await getJSON(CATALOG_URL);
  const games = Array.isArray(catalog.data?.games) ? catalog.data.games : null;
  if (!games || !games.length) throw new Error('the catalog has no games; refusing to save an empty backup');
  let overrides = null;
  try {
    overrides = (await getJSON(OVERRIDES_URL)).data;
  } catch (error) {
    console.error(`[catalog-backup] the publisher layer could not be read: ${error.message}`);
  }
  const backup = {
    savedAt: iso,
    source: CATALOG_URL,
    count: games.length,
    catalog: catalog.data,
    overrides
  };
  const text = JSON.stringify(backup);
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, text);
  const mb = (Buffer.byteLength(text) / 1048576).toFixed(2);
  const layers = overrides && typeof overrides === 'object'
    ? `${(overrides.hidden || []).length} hidden, ${(overrides.featured || []).length} featured, ${(overrides.custom || []).length} custom, ${Object.keys(overrides.overrides || {}).length} edited`
    : 'publisher layer unavailable';
  console.log(`[catalog-backup] ${games.length} games, ${mb} MiB, ${layers} -> ${OUT}`);
  if (!overrides) console.log('[catalog-backup] WARNING: the backup holds the catalog but no publisher layer');
  const caption = [
    'BlackBox katalog yedeği',
    `${now.toISOString().replace('T', ' ').slice(0, 16)} UTC · ${games.length} oyun · ${mb} MiB`,
    layers,
    'Bu dosya: worker /api/catalog + /api/overrides (tek JSON). Yedek branch: catalog-backup'
  ].join('\n');
  if (!(await sendDocument(OUT, caption))) process.exitCode = 0;
}

main().catch(async (error) => {
  console.error(`[catalog-backup] FAILED: ${error.message}`);
  // A failed night is the moment the owner must hear about it: say so on Telegram, then fail the job.
  if (TOKEN) {
    try {
      await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: CHAT, text: `BlackBox katalog yedeği ALINAMADI: ${error.message}` }),
        signal: AbortSignal.timeout(30e3)
      });
    } catch {
    }
  }
  process.exitCode = 1;
});
