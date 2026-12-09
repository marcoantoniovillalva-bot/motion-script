// Shared LLM configuration for the AI directors (parse-script.mjs, zoom-plan.mjs,
// correct-captions.mjs, broll-plan.mjs).
//
// Single source of truth for: env loading, base URL / model / key resolution,
// local-vs-cloud detection, the /no_think suffix, and the LLM call itself.
// Local calls use Ollama's native /api/chat with format:"json" (robust, no regex
// needed); cloud calls (OpenRouter) use the OpenAI-compat endpoint with
// response_format json_object.
//
// Transport uses Node's http/https modules (not fetch) so there is no default
// 300s body timeout: large prompts (e.g. whole-transcript caption correction)
// can take several minutes on a local 30B model.

import { readFile } from 'fs/promises';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import path from 'path';
import crypto from 'crypto';
import http from 'http';
import https from 'https';

export async function loadEnv(rootDir) {
  for (const filename of ['.env', '.env.local']) {
    try {
      const env = await readFile(path.join(rootDir, filename), 'utf-8');
      for (const line of env.split('\n')) {
        const trimmed = line.trim().replace(/^\uFEFF/, '');
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx === -1) continue;
        process.env[trimmed.slice(0, eqIdx).trim()] = trimmed.slice(eqIdx + 1).trim();
      }
    } catch {}
  }
}

export function getConfig() {
  const baseUrl = process.env.LOCAL_LLM_BASE_URL || (process.env.OPENROUTER_API_KEY ? 'https://openrouter.ai/api/v1' : 'http://localhost:11434/v1');
  const model   = process.env.LOCAL_LLM_MODEL    || (process.env.OPENROUTER_API_KEY ? 'anthropic/claude-sonnet-4-5' : 'huihui_ai/qwen3-coder-abliterated:30b');
  const apiKey  = process.env.LOCAL_LLM_API_KEY   || process.env.OPENROUTER_API_KEY || 'ollama';
  const isLocal = /localhost|127\.0\.0\.1/.test(baseUrl);
  return {
    baseUrl,
    MODEL: model,
    apiKey,
    IS_LOCAL: isLocal,
    NO_THINK: ' /no_think',
  };
}

// Extract the first {...} JSON object from a reply (safety net).
function extractJson(text) {
  const m = String(text ?? '').match(/\{[\s\S]*\}/);
  return m ? m[0] : null;
}

// Select the usable raw text from an assistant message (reasoning models may put
// the answer in `reasoning` while `content` is empty) and extract the first
// {...} JSON object from it, falling back to the raw text. Single source of
// truth for the reasoning/content + JSON-selection fallback.
export function extractRaw(message) {
  let text;
  if (message && typeof message === 'object' && !Array.isArray(message)) {
    text = message.content;
    if (text == null || text === '') text = message.reasoning;
    if (Array.isArray(text)) text = text.map(p => (typeof p === 'string' ? p : (p?.text ?? ''))).join(' ');
  } else {
    text = message;
  }
  text = String(text ?? '');
  const m = text.match(/\{[\s\S]*\}/);
  return m ? m[0] : text;
}

// Low-level HTTP request with no client-side timeout. Returns { status, body }.
function httpRequest(url, init) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const opts = {
      method: init.method || 'POST',
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      headers: init.headers || {},
    };
    const req = lib.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf-8') });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    // Disable socket/request timeouts entirely.
    req.setTimeout(0);
    if (init.body != null) req.write(init.body);
    req.end();
  });
}

// Unified LLM call. Returns the assistant content (a JSON string on success).
// opts: { temperature, numPredict, maxTokens, signal, title, numCtx }
export async function chatJson(messages, opts = {}) {
  const cfg = getConfig();
  const temperature = opts.temperature ?? 0.3;
  const numPredict  = opts.numPredict ?? 4096;
  const maxTokens   = opts.maxTokens ?? numPredict;
  const signal      = opts.signal;
  const title       = opts.title ?? 'Marketizzati Talking Head Editor';
  const numCtx      = opts.numCtx ?? (process.env.LOCAL_LLM_NUM_CTX ? Number(process.env.LOCAL_LLM_NUM_CTX) : 32768);

  const msgs = cfg.IS_LOCAL
    ? messages.map(m => m.role === 'system' ? { ...m, content: m.content + cfg.NO_THINK } : m)
    : messages;

  if (cfg.IS_LOCAL) {
    const normMsgs = msgs.map(m => ({
      ...m,
      content: Array.isArray(m.content) ? m.content.map(p => (typeof p === 'string' ? p : (p?.text ?? ''))).join(' ') : m.content,
    }));
    const root = cfg.baseUrl.replace(/\/v1\/?$/, '').replace(/\/$/, '');
    const url = `${root}/api/chat`;
    const body = {
      model: cfg.MODEL,
      messages: normMsgs,
      stream: false,
      format: 'json',
      think: false,
      options: { temperature, num_predict: numPredict, num_ctx: numCtx },
    };
    const res = await httpRequest(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status < 200 || res.status >= 300) throw new Error(`Errore API (${res.status}): ${res.body}`);
    const data = JSON.parse(res.body);
    return extractRaw(data.message);
  }

  const url = `${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const body = {
    model: cfg.MODEL,
    messages: msgs,
    temperature,
    max_tokens: maxTokens,
    response_format: { type: 'json_object' },
  };
  const res = await httpRequest(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://github.com/marketizzati',
      'X-Title': title,
    },
    body: JSON.stringify(body),
  });
  if (res.status < 200 || res.status >= 300) throw new Error(`Errore API (${res.status}): ${res.body}`);
  const data = JSON.parse(res.body);
  return extractRaw(data.choices?.[0]?.message);
}

export async function chatJsonValidated(messages, validate, opts = {}) {
  const maxAttempts = opts.maxAttempts ?? 3;
  const baseMessages = messages.map(m => ({ ...m }));
  let msgs = baseMessages;
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let raw;
    try {
      raw = await chatJson(msgs, opts);
    } catch (e) {
      lastError = e;
      continue;
    }
    const candidate = extractRaw(raw);
    let parsed;
    try {
      parsed = JSON.parse(candidate);
    } catch (e) {
      lastError = new Error('invalid JSON: ' + e.message);
      msgs = baseMessages.concat([
        { role: 'assistant', content: raw },
        { role: 'user', content: 'Your previous reply was not valid JSON (' + e.message + '). Reply with ONLY a valid JSON object, no prose, no markdown fences.' },
      ]);
      continue;
    }
    let result;
    try { result = validate(parsed); }
    catch (e) { result = { ok: false, errors: e.message }; }
    const ok = result === true || (result && result.ok);
    if (ok) return parsed;
    const errors = (result && result.errors) ? result.errors : 'schema validation failed';
    lastError = new Error(errors);
    msgs = baseMessages.concat([
      { role: 'assistant', content: raw },
      { role: 'user', content: 'Your previous JSON failed validation: ' + errors + '. Fix it and reply with ONLY the corrected JSON object.' },
    ]);
  }
  throw lastError ?? new Error('LLM call failed after retries');
}

export function hashInputs(...parts) {
  return crypto.createHash('sha256').update(parts.map(String).join('\u0000')).digest('hex');
}

export function readCache(cachePath, hash) {
  try {
    if (!existsSync(cachePath)) return null;
    const c = JSON.parse(readFileSync(cachePath, 'utf-8'));
    if (c && c.hash === hash && c.data != null) return c.data;
  } catch {}
  return null;
}

export function writeCache(cachePath, hash, data) {
  try {
    mkdirSync(path.dirname(path.resolve(cachePath)), { recursive: true });
    writeFileSync(cachePath, JSON.stringify({ hash, data }), 'utf-8');
  } catch {}
}
