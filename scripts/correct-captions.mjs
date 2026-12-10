// Contextual AI caption correction — reads the caption chunks (captions-trimmed.json)
// and asks an LLM to spot and fix words that Whisper plausibly mis-heard given the
// context of the whole transcript (e.g. "la gente" instead of "l'agente" in a video
// about AI agents). Runs when no exact script is available for align-script.py (with a
// script, ground-truth alignment beats any guess). Only chunk TEXT is touched — start/end
// timestamps and chunking are preserved so downstream stages (zoom plan, render) are
// unaffected. Reuses the OpenRouter call pattern from zoom-plan.mjs/parse-script.mjs.
//
// Every applied correction is printed and saved to a JSON log next to the captions (the
// log also acts as the pipeline's cache marker for this stage), so corrections can always
// be reviewed after the fact.

import { readFile, writeFile } from 'fs/promises';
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

const captionsPath = argValue('captions');
if (!captionsPath) {
  console.error('Uso: node scripts/correct-captions.mjs --captions=raw-edits/<slug>/captions-trimmed.json [--output=...] [--log=...]');
  process.exit(1);
}
const outputPath = argValue('output', captionsPath);
const logPath = argValue(
  'log',
  path.join(path.dirname(path.resolve(captionsPath)), 'captions-corrections.json'),
);

const { MODEL } = getConfig();

const captionsData = JSON.parse(await readFile(path.resolve(captionsPath), 'utf-8'));
const chunks = captionsData.chunks || [];
if (!chunks.length) {
  console.error('Nessun chunk di sottotitoli trovato.');
  process.exit(1);
}

const numberedLines = chunks.map((c, i) => `#${i}: ${c.text}`).join('\n');
const flowingText = chunks.map((c) => c.text).join(' ');
const inputHash = hashInputs('correct-captions', 'v1', MODEL, JSON.stringify(chunks));
const cachePath = logPath + '.llm-cache.json';
const force = process.argv.includes('--force');
const cachedCorrections = (!force) ? readCache(cachePath, inputHash) : null;


const SYSTEM_PROMPT = `Sei un correttore di trascrizioni automatiche (ASR/Whisper) in italiano per video talking-head su marketing, business e IA.

Ricevi i sottotitoli di un video: prima il discorso completo come testo scorrevole (per capire il contesto), poi gli stessi sottotitoli come lista numerata di chunk brevi (2-3 parole l'uno, in ordine). Sono il risultato GREZZO del riconoscimento vocale: contengono quasi sempre qualche parola fraintesa che nel contesto del discorso non ha senso.

Il tuo compito: trovare SOLO le parole plausibilmente fraintese dall'ASR e ricostruire ciò che l'oratore ha REALMENTE DETTO.

VINCOLO FONDAMENTALE — somiglianza fonetica: l'ASR sbaglia trascrivendo suoni simili, quindi la correzione deve SUONARE quasi identica al testo sbagliato pronunciato ad alta voce. "della gente" → "dell'agente" è una correzione valida (stesso suono); "della gente" → "dell'azienda" NON lo è MAI, anche se "azienda" avrebbe più senso nel contesto: l'oratore non può aver detto una cosa che suona così diversa. Prima di proporre una correzione, pronuncia mentalmente il testo sbagliato e il testo corretto: se non suonano quasi uguali, la correzione è vietata. Se nessuna parola foneticamente vicina funziona nel contesto, lascia il chunk com'è.

Esempi tipici di errori ASR:
- omofoni e segmentazioni sbagliate: "la gente" ↔ "l'agente", "ha detto" ↔ "adetto", "c'è l'ha" ↔ "ce l'ha"
- nomi di prodotti/brand tech storpiati: "clod"/"cloud" → "Claude", "gpt" → "GPT", "ciat gpt" → "ChatGPT"
- refusi/parole in altre lingue vicine: "construire" → "costruire"

GLOSSARIO DEL CANALE (l'oratore parla di questi nomi in quasi ogni video — se un suono ci si avvicina, è quasi certamente uno di questi): Claude, Anthropic, ChatGPT, OpenAI, Make, N8N, API, IDE, agenti IA, chiavi di accesso, infrastruttura cloud. In particolare: "Lo ha/cloude/clod" a inizio frase su un annuncio è quasi sempre "Claude"; "antropic/entropic" è "Anthropic".

CTA RICORRENTE: quando l'oratore invita a commentare una parola ("commenta la parola X"), la parola da commentare va scritta in MAIUSCOLO (es. "AGENTE").

PUNTEGGIATURA: se una frase è chiaramente una domanda diretta ("Ci stai", "Il costo reale"), assicurati che il chunk finale termini con "?" — proponi la correzione anche solo per la punteggiatura in questi casi.

Regole ferree:
- NON riformulare, NON migliorare lo stile, NON correggere il parlato colloquiale o le ripetizioni: correggi solo ciò che l'ASR ha quasi certamente sbagliato.
- Ogni correzione sostituisce l'INTERO testo di un chunk con un nuovo testo di lunghezza simile (stesso numero di parole o quasi): i timestamp restano quelli del chunk.
- Se una parola fraintesa è spezzata su due chunk adiacenti, correggi entrambi i chunk (una correzione per chunk).
- Nel dubbio, NON correggere: un falso positivo è peggio di un errore lasciato.
- Rispondi SOLO con un oggetto JSON valido, nessun testo fuori dal JSON.

Formato risposta (corrections può essere vuoto):
{
  "corrections": [
    { "index": 12, "old": "testo attuale esatto del chunk", "new": "testo corretto", "reason": "breve motivazione" }
  ]
}`;

const userContent = `DISCORSO COMPLETO (contesto):\n---\n${flowingText}\n---\n\nSOTTOTITOLI (${chunks.length} chunk):\n---\n${numberedLines}\n---\n\nTrova e correggi gli errori di trascrizione contestuali.`;

let corrections;
if (cachedCorrections) {
  corrections = Array.isArray(cachedCorrections) ? cachedCorrections : [];
  console.log(`Cache hit - ${corrections.length} correzioni caricate da cache.`);
} else {
  console.log(`Chiamata AI (${MODEL}) per la correzione contestuale dei sottotitoli...`);
  let parsed;
  try {
    parsed = await chatJsonValidated([
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userContent },
    ], (p) => Array.isArray(p?.corrections) ? true : { ok: false, errors: 'corrections must be an array' },
    { temperature: 0.2, numPredict: 4096, maxTokens: 4096, title: 'Marketizzati Talking Head Editor' });
  } catch (e) { console.error(e.message); process.exit(1); }
  corrections = Array.isArray(parsed.corrections) ? parsed.corrections : [];
  writeCache(cachePath, inputHash, corrections);
}
const applied = [];
const skipped = [];

for (const corr of corrections) {
  const chunk = chunks[corr.index];
  // The old text must match the chunk exactly — protects against the model
  // hallucinating indices or the captions having changed since the AI saw them.
  if (!chunk || chunk.text !== corr.old) {
    skipped.push(corr);
    console.warn(`  SALTATA (mismatch) #${corr.index}: "${corr.old}" -> "${corr.new}"`);
    continue;
  }
  chunk.text = corr.new;
  // Keep the keyword-highlight consistent if it referenced the corrected text.
  if (chunk.highlight && !corr.new.toLowerCase().includes(chunk.highlight.toLowerCase())) {
    chunk.highlight = corr.old === chunk.highlight ? corr.new : chunk.highlight;
  }
  applied.push(corr);
  console.log(`  #${corr.index} [${chunk.start.toFixed(2)}s]: "${corr.old}" -> "${corr.new}" (${corr.reason || 'n/d'})`);
}

// Captions first, log last: the log is the stage's cache marker in edit_pipeline.py, so
// it must end up newer than the captions file it describes.
if (applied.length > 0) {
  await writeFile(path.resolve(outputPath), JSON.stringify(captionsData, null, 1) + '\n', 'utf-8');
}
await writeFile(
  path.resolve(logPath),
  JSON.stringify({ model: MODEL, checkedAt: new Date().toISOString(), applied, skipped }, null, 2) + '\n',
  'utf-8',
);

console.log(
  applied.length > 0
    ? `Applicate ${applied.length} correzioni (${skipped.length} saltate). Log: ${logPath}`
    : `Nessuna correzione necessaria (${skipped.length} proposte saltate). Log: ${logPath}`,
);
