// Caption translator — translates the spoken-language captions into another language
// while preserving every timing/highlight field. Used to publish an edit with Spanish
// on-screen text from Italian footage (the audio track is untouched).
//
// Usage:
//   node scripts/translate-captions.mjs --input=raw-edits/<slug>/captions-trimmed.json \
//     --output=raw-edits/<slug>/captions-es.json --lang=es [--batch=50] [--force]
//
// Batched because a full long-form transcript (1000+ chunks) does not fit comfortably
// in one local-model reply. The cache key covers the source text + language, so a
// re-run is instant and only changed chunks trigger new calls.

import { readFile, writeFile, mkdir } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadEnv, getConfig, chatJsonValidated, hashInputs, readCache, writeCache } from './llm-config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

await loadEnv(rootDir);

function argValue(name, fallback = null) {
  const arg = process.argv.slice(2).find((item) => item.startsWith(`--${name}=`));
  return arg ? arg.split('=').slice(1).join('=') : fallback;
}

const inputPath = argValue('input');
const outputPath = argValue('output');
const lang = argValue('lang', 'es');
const batchSize = Math.max(1, Number(argValue('batch', '50')));
const force = process.argv.includes('--force');

if (!inputPath || !outputPath) {
  console.error('Uso: node scripts/translate-captions.mjs --input=raw-edits/<slug>/captions-trimmed.json --output=raw-edits/<slug>/captions-es.json [--lang=es] [--batch=50] [--force]');
  process.exit(1);
}

const LANGUAGE_NAMES = {
  es: 'Spanish (neutral Latin American Spanish, es-419)',
  en: 'English',
  it: 'Italian',
  pt: 'Portuguese (Brazil)',
  fr: 'French',
};
const targetLanguage = LANGUAGE_NAMES[lang] ?? lang;

const { MODEL } = getConfig();
const data = JSON.parse(await readFile(path.resolve(inputPath), 'utf-8'));
const chunks = data.chunks || [];
if (!chunks.length) {
  console.error('Nessun chunk trovato.');
  process.exit(1);
}

const inputHash = hashInputs('translate-captions', 'v1', MODEL, lang, JSON.stringify(chunks.map((c) => c.text)));
const cachePath = outputPath + '.llm-cache.json';
const cached = force ? null : readCache(cachePath, inputHash);
if (cached && Array.isArray(cached.chunks) && cached.chunks.length === chunks.length) {
  await mkdir(path.dirname(path.resolve(outputPath)), { recursive: true });
  await writeFile(path.resolve(outputPath), JSON.stringify(cached, null, 2) + '\n', 'utf-8');
  console.log(`Cache hit - traduzione scritta da cache: ${outputPath}`);
  process.exit(0);
}

const SYSTEM_PROMPT = `You are a professional subtitle translator. Translate each Italian caption in the input JSON array into ${targetLanguage}.

Rules:
- Short, natural on-screen subtitle phrasing; keep the original meaning and tone.
- Never add explanations, notes, quotation marks or speaker labels.
- Keep numbers, proper nouns and brand names unchanged.
- Return ONLY valid JSON in the shape {"translations": ["...", "..."]} with exactly one string per input item, in the same order.`;

const translated = [];
let done = 0;
for (let start = 0; start < chunks.length; start += batchSize) {
  const batch = chunks.slice(start, start + batchSize);
  const payload = batch.map((c) => c.text);
  const parsed = await chatJsonValidated(
    [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(payload) },
    ],
    (p) => {
      if (!Array.isArray(p?.translations)) return { ok: false, errors: 'translations must be an array' };
      if (p.translations.length !== batch.length) {
        return { ok: false, errors: `translations must contain exactly ${batch.length} strings (got ${p.translations.length})` };
      }
      if (!p.translations.every((t) => typeof t === 'string' && t.trim())) {
        return { ok: false, errors: 'every translation must be a non-empty string' };
      }
      return true;
    },
    { temperature: 0.15, numPredict: 2048, maxAttempts: 4, title: 'Marketizzati Caption Translator' },
  );
  for (const text of parsed.translations) translated.push(text.trim());
  done += batch.length;
  console.log(`  tradotti ${done}/${chunks.length}`);
}

const out = {
  ...data,
  language: lang,
  chunks: chunks.map((chunk, i) => ({ ...chunk, text: translated[i] })),
};

await mkdir(path.dirname(path.resolve(outputPath)), { recursive: true });
await writeFile(path.resolve(outputPath), JSON.stringify(out, null, 2) + '\n', 'utf-8');
writeCache(cachePath, inputHash, out);
console.log(`Caption tradotte scritte: ${outputPath} (${out.chunks.length} chunk, lingua ${lang})`);
