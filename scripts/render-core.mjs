// Shared implementation behind render-edit.mjs (vertical) and
// render-edit-horizontal.mjs (16:9). Both CLIs are thin wrappers over
// runTalkingHeadRender(), so flags, validation and chunked rendering can never
// drift apart between the two formats again.
//
// Improvements over the previous duplicated scripts:
//  - b-roll plan is validated BEFORE bundling: a missing image/video, an unknown
//    template or a broken segment fails in one second with a readable list,
//    instead of crashing the render hours in.
//  - --chunks=N renders the video in N parts and concatenates them with ffmpeg
//    (the 19-minute horizontal edit used to be split and joined by hand).
//  - --resume skips parts that are already finished, so an interrupted render
//    picks up where it stopped.
//  - duration falls back to the last caption when captions.duration is missing
//    (it used to produce a NaN frame count and an empty video).
//  - --frames is validated instead of silently becoming NaN.

import { closeSync, existsSync, openSync, readSync, statSync, writeFileSync } from 'fs';
import { mkdir, readFile, rename, copyFile, link, rm, statfs } from 'fs/promises';
import { spawnSync } from 'child_process';
import os from 'os';
import path from 'path';
import { bundle } from '@remotion/bundler';
import { getCompositions, renderMedia } from '@remotion/renderer';
import { argValue, hasFlag, formatBytes, fmtDuration } from './cli-utils.mjs';
import { qcRender, formatQcReport, lufsOptions, verifyAudioSeams, readVideoInfo, resolveFfmpeg, resolveFfprobe } from './qc-render.mjs';
import {
  SIDECAR_VERSION,
  checkPartInfo,
  createAssetHasher,
  hashFileOrMissing,
  hashData,
  overlaps,
  partInputHash,
  sha256File,
  sidecarPath,
  verifyPartFile,
  writePartSidecar,
} from './render-parts.mjs';

const FPS = 30;

const TEMPLATES = new Set(['card', 'split', 'pip', 'takeover', 'bubbles']);

/**
 * Make the composited footage available in public/ as a hardlink when the file system
 * allows it, so the 7.5 GB file is not stored twice. A copy is the fallback: no hardlink
 * across disks (EXDEV), or a file system that refuses it. The existing target is compared
 * by content, not by size, so a second file that happens to have the same size is still
 * replaced. Returns the sha256 of the footage, which also signs the render parts.
 */
export async function ensurePublicFootage(sourcePath, targetPath) {
  console.log(`Impronta del footage (${formatBytes(statSync(sourcePath).size)}): calcolo sha256…`);
  const startedHash = Date.now();
  const sourceHash = await sha256File(sourcePath);
  console.log(`  sha256 ${sourceHash.slice(0, 16)}… in ${fmtDuration((Date.now() - startedHash) / 1000)}`);

  if (existsSync(targetPath)) {
    if (sameFile(sourcePath, targetPath)) {
      console.log('Footage in public/: già un hardlink allo stesso file, nessuno spazio sprecato.');
      return sourceHash;
    }
    const targetSize = statSync(targetPath).size;
    if (targetSize === statSync(sourcePath).size && (await sha256File(targetPath)) === sourceHash) {
      console.log('Footage in public/: copia con lo stesso contenuto, la sostituisco con un hardlink.');
    } else {
      console.log('Footage in public/: copia diversa, la rifaccio.');
    }
    await rm(targetPath, { force: true });
  }

  try {
    await link(sourcePath, targetPath);
    console.log('Footage in public/: hardlink creato (un solo file sul disco).');
  } catch (error) {
    if (!['EXDEV', 'EPERM', 'EACCES', 'EMLINK', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
    console.log(`Footage in public/: hardlink non possibile (${error.code}), copia del file…`);
    const startedCopy = Date.now();
    await copyFile(sourcePath, targetPath);
    console.log(`  copia fatta in ${fmtDuration((Date.now() - startedCopy) / 1000)}`);
  }
  return sourceHash;
}

/** True when both paths are the same file (two hardlinks of one inode). */
function sameFile(a, b) {
  try {
    const left = statSync(a);
    const right = statSync(b);
    return left.ino !== 0 && left.ino === right.ino && left.dev === right.dev;
  } catch {
    return false;
  }
}
const ASSET_KINDS = new Set(['stat', 'list', 'text', 'image', 'video', 'logos', 'mockui']);
const MOCKUI_VARIANTS = new Set(['tasks', 'chat', 'product', 'doc', 'compare', 'phone', 'iconrow', 'orbit', 'agentconsole']);

/**
 * Static analysis of a b-roll plan against public/. Returns { errors, warnings }:
 * errors mean the render cannot produce what the plan asks for, warnings are
 * quality problems (overlaps, empty fields) that still render.
 */
export function validateBrollPlan(plan, publicDir) {
  const errors = [];
  const warnings = [];
  if (!plan || typeof plan !== 'object') {
    return { errors: ['plan is not an object'], warnings };
  }
  const segments = plan.segments;
  if (!Array.isArray(segments)) {
    return { errors: ['plan.segments is not an array'], warnings };
  }
  if (!segments.length) warnings.push('the plan has no segments: the video renders clean');

  const missingFiles = new Map(); // relative path -> first segment index
  const checkFile = (rel, where) => {
    if (typeof rel !== 'string' || !rel.trim()) {
      errors.push(`${where}: missing asset path`);
      return;
    }
    if (!existsSync(path.join(publicDir, rel))) {
      if (!missingFiles.has(rel)) missingFiles.set(rel, where);
      return;
    }
    try {
      if (statSync(path.join(publicDir, rel)).size === 0) errors.push(`${where}: "${rel}" is empty (0 bytes)`);
    } catch {}
  };

  let previousEnd = -Infinity;
  segments.forEach((seg, index) => {
    const at = `segments[${index}]`;
    if (!seg || typeof seg !== 'object') {
      errors.push(`${at}: not an object`);
      return;
    }
    const start = Number(seg.start);
    const end = Number(seg.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      errors.push(`${at}: start/end must be numbers (got ${JSON.stringify(seg.start)}/${JSON.stringify(seg.end)})`);
    } else if (end <= start) {
      errors.push(`${at}: end (${end}) must be greater than start (${start})`);
    } else {
      if (start < 0) errors.push(`${at}: start (${start}) is negative`);
      if (start < previousEnd - 0.001) {
        warnings.push(`${at}: starts at ${start.toFixed(2)}s while the previous segment still runs to ${previousEnd.toFixed(2)}s`);
      }
      previousEnd = Math.max(previousEnd, end);
    }

    const template = seg.template ?? 'card';
    if (!TEMPLATES.has(template)) errors.push(`${at}: unknown template "${template}" (use ${[...TEMPLATES].join(', ')})`);

    const asset = seg.asset;
    if (!asset || typeof asset !== 'object') {
      errors.push(`${at}: missing asset`);
      return;
    }
    if (!ASSET_KINDS.has(asset.kind)) {
      errors.push(`${at}: unknown asset.kind "${asset.kind}" (use ${[...ASSET_KINDS].join(', ')})`);
      return;
    }
    if (asset.kind === 'mockui' && asset.variant && !MOCKUI_VARIANTS.has(asset.variant)) {
      errors.push(`${at}: unknown mockui variant "${asset.variant}"`);
    }

    switch (asset.kind) {
      case 'image':
      case 'video':
        checkFile(asset.src, at);
        break;
      case 'logos':
        if (!Array.isArray(asset.srcs) || !asset.srcs.length) errors.push(`${at}: logos needs a non-empty "srcs" array`);
        else asset.srcs.forEach((src, k) => checkFile(src, `${at}.srcs[${k}]`));
        break;
      case 'mockui':
        if (asset.logoSrc) checkFile(asset.logoSrc, `${at}.logoSrc`);
        if (asset.variant && ['tasks', 'chat', 'doc', 'phone', 'iconrow', 'compare'].includes(asset.variant)) {
          if (!Array.isArray(asset.items) || !asset.items.length) warnings.push(`${at}: mockui "${asset.variant}" has no items, the mock renders empty`);
        }
        break;
      case 'stat':
        if (!asset.value) errors.push(`${at}: stat needs a "value"`);
        if (!asset.label) warnings.push(`${at}: stat has no "label"`);
        break;
      case 'list':
        if (!Array.isArray(asset.items) || !asset.items.length) errors.push(`${at}: list needs a non-empty "items" array`);
        break;
      case 'text':
        if (!asset.text) errors.push(`${at}: text needs a "text"`);
        break;
      default:
        break;
    }
  });

  for (const [rel, where] of missingFiles) {
    errors.push(`${where}: file not found in public/: ${rel}`);
  }

  return { errors, warnings };
}

/** Bits per second from "45M", "9000k" or "8000000"; null when unreadable. */
function parseBitrate(raw) {
  const match = String(raw ?? '').trim().match(/^([\d.]+)\s*([km]?)$/i);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const scale = /^m$/i.test(match[2]) ? 1e6 : /^k$/i.test(match[2]) ? 1e3 : 1;
  return value * scale;
}

/**
 * Rough size of the finished picture. CRF 18 measured 8.8 Mbps on this project
 * (1920×1080, 30 fps, b-roll and captions); every +6 CRF halves the rate and the
 * rate follows the pixel count. The estimate only decides whether a render can
 * start, so being a little pessimistic is fine.
 */
function estimateVideoBytes({ seconds, width, height, crf, videoBitrate, brollOnly }) {
  const pixels = width * height;
  if (brollOnly) return (330e6 / 8) * seconds * (pixels / (1920 * 1080)); // ProRes 4444
  const fixed = parseBitrate(videoBitrate);
  if (fixed) return (fixed / 8) * seconds;
  const mbps = 8.8 * 2 ** ((18 - crf) / 6) * (pixels / (1920 * 1080));
  return (mbps * 1e6 / 8) * seconds;
}

/**
 * Why the render cannot read a file, or null when it can. It opens the file and reads
 * one byte: existsSync() is true for a file locked by another program, and a 0-byte file
 * only fails in the middle of the render.
 */
function readBlockedReason(file) {
  if (!existsSync(file)) return 'file non trovato';
  try {
    const stats = statSync(file);
    if (!stats.isFile()) return 'non è un file';
    if (stats.size === 0) return 'file vuoto (0 byte)';
    const fd = openSync(file, 'r');
    try {
      readSync(fd, Buffer.alloc(1), 0, 1, 0);
    } finally {
      closeSync(fd);
    }
    return null;
  } catch (error) {
    return `non leggibile (${error.code ?? error.message})`;
  }
}

/** Free bytes on the file system that holds `dir`, or null when unreadable. */
async function freeBytesAt(dir) {
  try {
    const stats = await statfs(dir);
    const free = Number(stats.bavail) * Number(stats.bsize);
    return Number.isFinite(free) ? free : null;
  } catch {
    return null;
  }
}

function parseFrameRangeArg(raw) {
  if (!raw) return null;
  const match = String(raw).match(/^(\d+)(?:-(\d+))?$/);
  if (!match) {
    throw new Error(`--frames must look like 200-260 or 200 (got "${raw}")`);
  }
  const from = Number(match[1]);
  const to = match[2] != null ? Number(match[2]) : from;
  if (to < from) throw new Error(`--frames: end (${to}) is before start (${from})`);
  return [from, to];
}

// Put one audio track (rendered once for the whole timeline) on a video file.
// -c:v copy keeps the concatenated picture untouched; -t keeps picture and sound
// exactly as long as the requested frame range.
function muxContinuousAudio(videoPath, audioPath, outPath, seconds) {
  const ffmpeg = resolveFfmpeg();
  const result = spawnSync(
    ffmpeg,
    [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', videoPath,
      '-i', audioPath,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'copy',
      '-c:a', 'aac', '-b:a', '320k', '-ar', '48000',
      '-t', seconds.toFixed(6),
      '-movflags', '+faststart',
      outPath,
    ],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) {
    throw new Error(`ffmpeg non è riuscito a unire audio e video (exit ${result.status})`);
  }
}

/**
 * Checks before the bundle: that the footage and the music can be read, the tools the
 * render calls, the memory the browser tabs need, and the space the files will take.
 * A render that cannot finish says so in one second, not after an hour.
 * --skip-preflight reports the problems and goes on.
 *
 * Peak space, with --chunks: the parts, the joined picture and the muxed copy all
 * exist at the same moment, plus the whole audio track as wav.
 * Returns the concurrency to use (lowered when memory is tight).
 */
async function preflight({ outDir, partsCount, audioOnly, brollOnly, seconds, width, height, crf, videoBitrate, concurrency, inputs }) {
  const problems = [];
  const notes = [];

  // --- files the browser reads through staticFile() ------------------------
  for (const { what, file } of inputs) {
    const reason = readBlockedReason(file);
    if (reason) problems.push(`${what}: ${reason} — ${file}`);
  }

  // --- tools ---------------------------------------------------------------
  if (spawnSync(resolveFfmpeg(), ['-version'], { stdio: 'ignore', timeout: 20000 }).status !== 0) {
    problems.push('ffmpeg non trovato: serve per unire le parti e la traccia audio (installa FFmpeg sul PATH, oppure `npm i`)');
  }
  if (!resolveFfprobe()) {
    notes.push('ffprobe non trovato: i controlli finali saranno ridotti (durata e risoluzione da ffmpeg -i)');
  }

  // --- memory --------------------------------------------------------------
  // One browser tab per render slot, about 0.7 GB each at 1080p, plus 1.2 GB for the
  // rest of the run. Tight memory lowers the concurrency instead of failing.
  const totalGb = os.totalmem() / 1024 ** 3;
  const freeGb = os.freemem() / 1024 ** 3;
  const tabsThatFit = Math.floor((freeGb - 1.2) / 0.7);
  const effectiveConcurrency = Math.max(1, Math.min(concurrency, tabsThatFit));
  if (effectiveConcurrency < concurrency) {
    notes.push(`memoria: ${freeGb.toFixed(1)} GB liberi su ${totalGb.toFixed(1)} GB, concurrency ${concurrency} → ${effectiveConcurrency}`);
  }
  if (freeGb < 1) {
    problems.push(`memoria: ${freeGb.toFixed(1)} GB liberi su ${totalGb.toFixed(1)} GB. Chiudi le altre applicazioni.`);
  }

  // --- space ---------------------------------------------------------------
  const videoBytes = estimateVideoBytes({ seconds, width, height, crf, videoBitrate, brollOnly });
  const audioBytes = audioOnly ? 48000 * 2 * 2 * seconds : 0; // 48 kHz, stereo, 16 bit
  const partsBytes = partsCount > 1 ? videoBytes : 0;
  const muxBytes = audioOnly ? videoBytes + audioBytes : 0;
  const reserveBytes = 300 * 1024 ** 2;
  const needed = videoBytes + partsBytes + muxBytes + audioBytes + reserveBytes;
  const free = await freeBytesAt(outDir);
  const detail = [
    `video ~${formatBytes(videoBytes)}`,
    partsBytes ? `${partsCount} parti ~${formatBytes(partsBytes)}` : null,
    muxBytes ? `audio ${formatBytes(audioBytes)} e copia unita ~${formatBytes(muxBytes)}` : null,
    `margine ${formatBytes(reserveBytes)}`,
  ].filter(Boolean).join(' + ');

  if (free === null) {
    notes.push(`spazio: spazio libero di ${outDir} non leggibile, controllo saltato`);
  } else if (free < needed) {
    problems.push(
      `spazio: servono ~${formatBytes(needed)} (${detail}), liberi ${formatBytes(free)} in ${outDir}. ` +
        'Libera spazio, scegli un altro disco con --output, o passa --skip-preflight.',
    );
  } else {
    notes.push(`spazio: ~${formatBytes(needed)} necessari (${detail}), ${formatBytes(free)} liberi`);
  }

  const skipped = hasFlag('skip-preflight');
  if (!problems.length) {
    for (const note of notes) console.log(`  preflight: ${note}`);
    return effectiveConcurrency;
  }
  console.error(`\nPreflight ${skipped ? 'con problemi (ignorati: --skip-preflight)' : 'non superato'}:`);
  for (const problem of problems) console.error(`  - ${problem}`);
  for (const note of notes) console.error(`  nota: ${note}`);
  if (!skipped) {
    console.error('Il render non è iniziato: nessun tempo perso.');
    process.exit(1);
  }
  return effectiveConcurrency;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Errors that a second attempt usually fixes. The reported one: the browser tab that
 * renders a part loses the stream of the multi-GB composited footage, its delayRender
 * times out, and Remotion reports "Downloading … failed: server sent no data for 20
 * seconds". The file is fine and the next attempt reads it.
 * Exported so the retry rule can be checked without a render.
 */
export function isTransientRenderError(error) {
  const text = `${error?.message ?? error}\n${error?.stack ?? ''}`;
  return /delayRender|server sent no data|Downloading .* failed|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|timed out|ETIMEDOUT/i.test(text);
}

/**
 * Runs one render step and retries it after a wait when it fails for a transient
 * reason, so a first pass does not need a relaunch by hand. The wait doubles at every
 * attempt (15 s, then 30 s) and the partial file is removed before each retry.
 * --render-retries=0 turns the retry off, --retry-delay=<s> sets the first wait.
 * Exported so the rule can be checked with a stub instead of a real render.
 */
export async function withRenderRetry(label, run, { outputLocation, retries, delayMs } = {}) {
  const rawRetries = Number(argValue('render-retries', '2'));
  const attempts = retries ?? (Number.isFinite(rawRetries) ? Math.max(0, Math.min(5, rawRetries)) : 2);
  const firstDelay = delayMs ?? Math.max(0, Number(argValue('retry-delay', '15')) || 0) * 1000;

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const firstLine = String(error?.message ?? error).split('\n')[0];
      if (attempt >= attempts || !isTransientRenderError(error)) throw error;
      const wait = firstDelay * 2 ** attempt;
      console.error(`\n  ${label}: interrotto (${firstLine})`);
      console.error(`  riprovo tra ${Math.round(wait / 1000)} s · tentativo ${attempt + 2} di ${attempts + 1}…`);
      if (outputLocation) await rm(outputLocation, { force: true });
      await sleep(wait);
    }
  }
}

function concatChunks(chunks, outPath, workDir) {
  const ffmpeg = resolveFfmpeg();
  const listPath = path.join(workDir, 'concat.txt');
  // The concat demuxer wants quotes escaped with a backslash.
  const list = chunks
    .map((file) => `file '${file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
    .join('\n');
  writeFileSync(listPath, list + '\n', 'utf-8');
  const result = spawnSync(
    ffmpeg,
    ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', '-movflags', '+faststart', outPath],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) {
    throw new Error(`ffmpeg concat failed (exit ${result.status}); parts kept in ${workDir}`);
  }
}

export async function runTalkingHeadRender({ rootDir, defaultFormat = 'vertical' }) {
  const slug = argValue('slug');
  if (!slug) {
    console.error('Uso: node render-edit.mjs --slug=esempio [--format=vertical|horizontal] [--output=...]');
    console.error('      [--broll=plan.json | --no-broll] [--broll-only] [--frames=200-260]');
    console.error('      [--chunks=4] [--resume] [--keep-chunks] [--concurrency=8]');
    console.error('      [--crf=18 (default) | --video-bitrate=45M] [--skip-plan-check]');
    console.error('      [--skip-preflight] [--skip-qc] [--strict-qc] [--skip-loudness]');
    console.error('      [--skip-seam-check] [--render-retries=2] [--retry-delay=15]');
    console.error('      [--lufs-target=-14] [--lufs-tolerance=1.5]');
    process.exit(1);
  }

  const noBroll = hasFlag('no-broll');
  const brollOnly = hasFlag('broll-only');
  const format = argValue('format', defaultFormat);
  const horizontal = format === 'horizontal';
  const musicSrc = argValue('music');
  const musicVolumeRaw = argValue('music-volume', '0.28');
  const musicVolume = Number(musicVolumeRaw);
  if (!Number.isFinite(musicVolume) || musicVolume < 0) {
    console.error(`--music-volume must be a positive number (got "${musicVolumeRaw}")`);
    process.exit(1);
  }

  const workDir = path.join(rootDir, 'raw-edits', slug);
  const captionsPath = argValue('captions', path.join(workDir, 'captions-trimmed.json'));
  const zoomPlanPath = path.join(workDir, 'zoom-plan.json');
  const faceTrackPath = path.join(workDir, 'face-track.json');
  const compositedPath = path.join(workDir, 'composited.mp4');

  const required = [captionsPath, zoomPlanPath, faceTrackPath, compositedPath];
  const missing = required.filter((p) => !existsSync(p));
  if (missing.length) {
    console.error('File mancante:');
    for (const p of missing) console.error(`  - ${p}`);
    console.error('Esegui prima python edit_pipeline.py --input=<grezzo> --slug=<slug>');
    process.exit(1);
  }
  if (musicSrc && !existsSync(path.join(rootDir, 'public', musicSrc))) {
    console.error(`Musica mancante in public/: ${musicSrc}`);
    process.exit(1);
  }

  // staticFile()/OffthreadVideo only read from public/: the composited footage must be
  // there too. A hardlink keeps a single copy on disk; the copy is only the fallback.
  const publicFootageDir = path.join(rootDir, 'public', 'raw-edits', slug);
  await mkdir(publicFootageDir, { recursive: true });
  const publicCompositedPath = path.join(publicFootageDir, 'composited.mp4');
  const footageHash = await ensurePublicFootage(compositedPath, publicCompositedPath);

  const publicDir = path.join(rootDir, 'public');
  const captionsData = JSON.parse(await readFile(captionsPath, 'utf-8'));
  const zoomPlan = JSON.parse(await readFile(zoomPlanPath, 'utf-8'));
  const faceTrack = JSON.parse(await readFile(faceTrackPath, 'utf-8'));

  let brollPlan;
  if (!noBroll) {
    const explicitBroll = argValue('broll');
    const brollPath = explicitBroll ? path.resolve(rootDir, explicitBroll) : path.join(workDir, 'broll-plan.json');
    // An explicit --broll=<path> that does not exist is a typo, not "render clean".
    if (explicitBroll && !existsSync(brollPath)) {
      console.error(`Piano b-roll non trovato: ${brollPath}`);
      process.exit(1);
    }
    if (existsSync(brollPath)) {
      brollPlan = JSON.parse(await readFile(brollPath, 'utf-8'));
      console.log(`B-roll plan: ${brollPath} (${brollPlan.segments?.length ?? 0} segmenti)`);
      if (!hasFlag('skip-plan-check')) {
        const { errors, warnings } = validateBrollPlan(brollPlan, publicDir);
        for (const warning of warnings.slice(0, 10)) console.warn(`  warning: ${warning}`);
        if (warnings.length > 10) console.warn(`  … ${warnings.length - 10} altri warning`);
        if (errors.length) {
          console.error(`Piano b-roll non valido (${errors.length} errori):`);
          for (const error of errors.slice(0, 25)) console.error(`  - ${error}`);
          if (errors.length > 25) console.error(`  … ${errors.length - 25} altri errori`);
          process.exit(1);
        }
      }
    }
  }

  // Duration: prefer the explicit field, fall back to the last caption (a missing
  // duration used to become NaN → durationInFrames 0 → an empty render).
  const lastCaptionEnd = Array.isArray(captionsData.chunks) && captionsData.chunks.length
    ? Number(captionsData.chunks[captionsData.chunks.length - 1].end)
    : 0;
  const durationSeconds = Number(captionsData.duration) || lastCaptionEnd;
  if (!(durationSeconds > 0)) {
    console.error('Impossibile determinare la durata: captions.duration mancante e nessun chunk.');
    process.exit(1);
  }
  if (!Number(captionsData.duration)) {
    console.warn(`captions.duration mancante: uso la fine dell'ultimo sottotitolo (${durationSeconds.toFixed(2)}s)`);
  }

  const inputProps = {
    footageSrc: `raw-edits/${slug}/composited.mp4`,
    durationSeconds,
    format,
    captions: captionsData.chunks || [],
    zoomPlan,
    faceTrack,
    brollPlan,
    music: musicSrc ? { src: musicSrc, volume: musicVolume } : undefined,
    transparentBase: brollOnly,
  };

  let frameRange;
  try {
    frameRange = parseFrameRangeArg(argValue('frames'));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }

  // Output path, frame count and encode mode follow from the props, so they are known
  // before the bundle. The preflight needs them: a render that cannot fit on the disk
  // must stop in one second, not after the bundle.
  const compositionId = horizontal ? 'TalkingHeadEditHorizontal' : 'TalkingHeadEdit';
  const width = horizontal ? 1920 : 1080;
  const height = horizontal ? 1080 : 1920;

  const outputArg = argValue('output');
  const defaultName = brollOnly ? `${slug}-broll.mov` : horizontal ? `${slug}-horizontal.mp4` : `${slug}.mp4`;
  const outPath = outputArg ? path.resolve(rootDir, outputArg) : path.join(rootDir, 'renders', 'talking-head', defaultName);
  await mkdir(path.dirname(outPath), { recursive: true });

  // Same count as calculateMetadata() in src/Root.tsx.
  const totalFrames = Math.max(1, Math.round(durationSeconds * FPS));
  // Quality mode. Constant quality (CRF) is the default: the encoder spends bits
  // where the picture needs them, so a 19-minute master does not become 6 GB just to
  // be re-encoded at 14 Mbps by the social export. --video-bitrate is opt-in for a
  // deliverable that must hit a fixed rate.
  const bitrateRaw = argValue('video-bitrate');
  const crfRaw = argValue('crf');
  let crf = null;
  let videoBitrate = null;
  if (bitrateRaw !== null && crfRaw !== null) {
    console.error(`Scegli un modo solo: --crf=${crfRaw} oppure --video-bitrate=${bitrateRaw}.`);
    process.exit(1);
  }
  if (bitrateRaw !== null) {
    videoBitrate = bitrateRaw;
  } else {
    // Remotion (and x264) accept 1-51 for h264; 0 is refused by Remotion.
    crf = crfRaw === null ? 18 : Number(crfRaw);
    if (!Number.isInteger(crf) || crf < 1 || crf > 51) {
      console.error(`--crf deve essere un intero tra 1 e 51 (ricevuto "${crfRaw}")`);
      process.exit(1);
    }
  }

  const encodeLabel = brollOnly
    ? 'prores 4444'
    : crf !== null
      ? `h264 CRF ${crf}`
      : `h264 ${videoBitrate}`;

  const chunksRequested = Math.max(1, Math.floor(Number(argValue('chunks', '1')) || 1));
  const resume = hasFlag('resume');
  const keepChunks = hasFlag('keep-chunks');

  // Frame ranges to render, in order. --chunks splits whatever range is selected
  // (the whole video, or the --frames window), so a spot check can exercise the
  // chunk + concat path too.
  if (frameRange && frameRange[0] >= totalFrames) {
    console.error(`--frames=${frameRange[0]}-${frameRange[1]} fuori dal video (${totalFrames} frame)`);
    process.exit(1);
  }
  const rangeFrom = frameRange ? frameRange[0] : 0;
  const rangeTo = frameRange ? Math.min(frameRange[1], totalFrames - 1) : totalFrames - 1;
  const rangeFrames = rangeTo - rangeFrom + 1;
  const chunkCount = Math.min(chunksRequested, rangeFrames);
  const ranges = [];
  let cursor = rangeFrom;
  for (let i = 0; i < chunkCount; i += 1) {
    const remaining = rangeTo - cursor + 1;
    const size = Math.ceil(remaining / (chunkCount - i));
    ranges.push([cursor, cursor + size - 1]);
    cursor += size;
  }

  const multiPart = ranges.length > 1;
  // With parts, the audio is rendered once for the whole range and added after the
  // concat. Per-part AAC tracks cannot be joined without a shift: every part carries
  // encoder priming (about 0.1 s), so each join moves the picture and the sound drifts.
  const audioOnly = multiPart && !brollOnly;
  const chunkDir = path.join(path.dirname(outPath), `.chunks-${slug}-${path.basename(outPath, path.extname(outPath))}`);

  const inputFiles = [
    { what: 'footage', file: publicCompositedPath },
    ...(musicSrc ? [{ what: 'musica', file: path.join(publicDir, musicSrc) }] : []),
  ];
  const concurrency = await preflight({
    inputs: inputFiles,
    outDir: path.dirname(outPath),
    partsCount: ranges.length,
    audioOnly,
    brollOnly,
    seconds: rangeFrames / FPS,
    width,
    height,
    crf,
    videoBitrate,
    concurrency: Math.max(1, Math.min(16, Number(argValue('concurrency', '8')) || 8)),
  });
  if (multiPart) await mkdir(chunkDir, { recursive: true });

  console.log(`Render ${compositionId} → ${outPath}`);
  console.log(`  ${totalFrames} frame (${fmtDuration(totalFrames / FPS)}) · ${ranges.length} parte(i) · concurrency ${concurrency} · ${encodeLabel}`);

  console.log(`Bundle + composizioni (${compositionId})…`);
  const serveUrl = await bundle({ entryPoint: path.join(rootDir, 'src', 'index.ts') });
  const compositions = await getCompositions(serveUrl, { inputProps });
  const composition = compositions.find((item) => item.id === compositionId);
  if (!composition) {
    console.error(`Composition ${compositionId} non trovata`);
    process.exit(1);
  }
  if (composition.durationInFrames !== totalFrames || composition.width !== width || composition.height !== height) {
    console.error(
      `La composizione non corrisponde: ${composition.width}×${composition.height} e ${composition.durationInFrames} frame, ` +
        `attesi ${width}×${height} e ${totalFrames} frame.`,
    );
    process.exit(1);
  }

  // Each good part writes a sidecar with its input hash and content hash; --resume
  // reads it and checks the file with ffprobe before reusing it. Parts from an older
  // run (or from other settings) have no matching sidecar, so they are rendered again.

  const encodeSettings = brollOnly
    ? { codec: 'prores', proResProfile: '4444', imageFormat: 'png', pixelFormat: 'yuva444p10le' }
    : crf !== null
      ? { codec: 'h264', crf }
      : { codec: 'h264', videoBitrate, encodingMaxRate: videoBitrate, encodingBufferSize: '90M' };

  // Digests of the inputs that apply to every part (the face track is read at any
  // time). Caption lines, b-roll segments and zoom beats are sliced per part instead,
  // so editing one b-roll clip or one zoom beat re-renders only the parts that show it.
  // Each zoom beat sets the scale from its own start/end/targetScale only, so a beat
  // that does not touch the part cannot change its pixels.
  const faceDigest = multiPart ? hashData(faceTrack) : null;
  // B-roll assets and the music are hashed by content per part; the footage is hashed
  // once above and shared, because a part anywhere in the video can show any frame of it.
  const hashAssetFiles = createAssetHasher(publicDir);
  const footageFingerprint = { sha256: footageHash };
  const musicFingerprint = musicSrc
    ? { src: musicSrc, volume: musicVolume, file: await hashFileOrMissing(path.join(publicDir, musicSrc)) }
    : null;

  // Same container as the final file: ProRes (.mov) does not survive in an .mp4.
  const extension = path.extname(outPath) || '.mp4';
  const rendered = [];
  const startedAll = Date.now();
  for (let i = 0; i < ranges.length; i += 1) {
    const [from, to] = ranges[i];
    const partPath = multiPart ? path.join(chunkDir, `part-${String(i + 1).padStart(2, '0')}${extension}`) : outPath;
    const partFrames = to - from + 1;

    // Everything that decides the content of this part, hashed.
    const partStart = from / FPS;
    const partEnd = (to + 1) / FPS;
    // Beats that cover these frames. If none does, zoomScaleAt() falls back to the
    // last beat, so that one is kept in the hash as well.
    const zoomBeatsInPart = (zoomPlan?.beats || []).filter((beat) => overlaps(beat, partStart, partEnd));
    if (!zoomBeatsInPart.length && zoomPlan?.beats?.length) zoomBeatsInPart.push(zoomPlan.beats[zoomPlan.beats.length - 1]);
    const brollInPart = [];
    if (multiPart) {
      for (const segment of brollPlan?.segments || []) {
        if (!overlaps(segment, partStart, partEnd)) continue;
        brollInPart.push({ ...segment, files: await hashAssetFiles(segment.asset) });
      }
    }
    const inputHash = multiPart
      ? partInputHash({
          range: [from, to],
          format,
          fps: FPS,
          encode: encodeLabel,
          muted: audioOnly,
          footage: footageFingerprint,
          music: musicFingerprint,
          zoomBeats: zoomBeatsInPart,
          faceTrack: faceDigest,
          captions: (captionsData.chunks || []).filter((chunk) => overlaps(chunk, partStart, partEnd)),
          broll: brollInPart,
        })
      : null;

    if (multiPart && resume && existsSync(partPath)) {
      const check = await verifyPartFile(partPath, {
        inputHash,
        frames: partFrames,
        durationSeconds: partFrames / FPS,
        width: composition.width,
        height: composition.height,
      });
      if (check.ok) {
        console.log(`\n[parte ${i + 1}/${ranges.length}] già presente e verificata (${check.info.frames} frame, ${check.info.durationSeconds?.toFixed(2)} s): salto`);
        rendered.push(partPath);
        continue;
      }
      console.log(`\n[parte ${i + 1}/${ranges.length}] non riutilizzabile: ${check.reason}. La rifaccio.`);
      await rm(partPath, { force: true });
      await rm(sidecarPath(partPath), { force: true });
    }

    console.log(`\n[parte ${i + 1}/${ranges.length}] frame ${from}-${to} (${fmtDuration(partFrames / FPS)})`);
    const started = Date.now();
    let lastReported = -1;
    // A part that dies while the browser streams the footage is retried after a wait
    // instead of ending the whole run.
    const renderPart = () => {
      lastReported = -1; // progress starts again from zero on a retry
      return renderMedia({
        composition,
        serveUrl,
        ...encodeSettings,
        // Parts carry picture only: an audio track per part is what breaks the joins.
        ...(audioOnly ? { muted: true } : {}),
        outputLocation: partPath,
        inputProps,
        frameRange: [from, to],
        concurrency,
        // The multi-GB composited footage can take >60s to start streaming on a cold proxy.
        timeoutInMilliseconds: 120000,
        onProgress: ({ progress }) => {
          const pct = Math.floor((progress ?? 0) * 100);
          if (pct <= lastReported || pct % 5 !== 0) return;
          lastReported = pct;
          const elapsed = (Date.now() - started) / 1000;
          const eta = pct > 0 ? (elapsed / pct) * (100 - pct) : 0;
          console.log(`  ${String(pct).padStart(3)}%  ${fmtDuration(elapsed)} trascorsi, ~${fmtDuration(eta)} rimasti`);
        },
      });
    };
    await withRenderRetry(`parte ${i + 1}`, renderPart, { outputLocation: partPath });

    // Check the part before signing it: a sidecar is only written for a file that
    // ffprobe agrees with, so --resume can never reuse a broken part.
    if (multiPart) {
      let info;
      try {
        info = readVideoInfo(partPath);
      } catch (error) {
        throw new Error(`La parte ${i + 1} non è leggibile: ${error.message}`);
      }
      const problems = checkPartInfo(info, {
        frames: partFrames,
        durationSeconds: partFrames / FPS,
        width: composition.width,
        height: composition.height,
      });
      if (problems.length) {
        throw new Error(`La parte ${i + 1} non è valida: ${problems.join('; ')}. Mi fermo prima di unire file sbagliati.`);
      }
      writePartSidecar(partPath, {
        version: SIDECAR_VERSION,
        range: [from, to],
        frames: partFrames,
        durationSeconds: Number((partFrames / FPS).toFixed(3)),
        width: composition.width,
        height: composition.height,
        size: statSync(partPath).size,
        inputHash,
        contentHash: await sha256File(partPath),
        renderedAt: new Date().toISOString(),
      });
      console.log(`  parte ${i + 1} verificata con ffprobe e firmata (sha256)`);
    }
    rendered.push(partPath);
  }

  if (multiPart) {
    console.log(`\nConcatenazione di ${rendered.length} parti (video) → ${outPath}`);
    concatChunks(rendered, outPath, chunkDir);

    // One continuous audio track from the first to the last frame: no join, so no
    // hole and no drift, whatever the number of parts.
    if (audioOnly) {
      const audioPath = path.join(chunkDir, 'audio-full.wav');
      console.log('\nRender dell\'audio continuo su tutta la durata…');
      await withRenderRetry(
        'audio',
        () =>
          renderMedia({
            composition,
            serveUrl,
            codec: 'wav',
            outputLocation: audioPath,
            inputProps,
            frameRange: [rangeFrom, rangeTo],
            concurrency,
            timeoutInMilliseconds: 120000,
          }),
        { outputLocation: audioPath },
      );
      const muxedPath = path.join(chunkDir, `muxed${path.extname(outPath) || '.mp4'}`);
      muxContinuousAudio(outPath, audioPath, muxedPath, rangeFrames / FPS);
      await rm(outPath, { force: true });
      await rename(muxedPath, outPath);
      console.log('  audio unito al video con una sola traccia AAC');
    }

    if (!keepChunks) {
      await rm(chunkDir, { recursive: true, force: true });
    }
    // An interrupted earlier concatenation may have left a partial file behind.
    if (!existsSync(outPath)) throw new Error(`Concat non ha prodotto ${outPath}`);

    // Check the joins themselves: a hole in the audio at a join is not visible in
    // the total duration, and over 19 minutes it turns into lip-sync drift.
    if (!hasFlag('skip-seam-check')) {
      const boundaries = [];
      let framesBefore = 0;
      for (let i = 0; i < ranges.length - 1; i += 1) {
        framesBefore += ranges[i][1] - ranges[i][0] + 1;
        boundaries.push(framesBefore / FPS);
      }
      console.log(`\nVerifica di ${boundaries.length} giunture audio…`);
      const seams = verifyAudioSeams(outPath, boundaries);
      for (const seam of seams.seams) {
        const state = seam.maxGapMs > 15 ? 'problema' : seam.maxGapMs > 5 ? 'attenzione' : 'ok';
        console.log(`  giuntura a ${seam.time.toFixed(2)} s: buco ${seam.maxGapMs} ms (${state})`);
      }
      for (const warning of seams.warnings) console.warn(`  warning: ${warning}`);
      if (!seams.ok) {
        throw new Error(`Le giunture audio non sono continue:\n  - ${seams.errors.join('\n  - ')}`);
      }
    }
  } else if (!existsSync(outPath)) {
    throw new Error(`Render non ha prodotto ${outPath}`);
  }

  const size = statSync(outPath).size;
  const elapsedTotal = (Date.now() - startedAll) / 1000;

  // A finished file is not a good file: verify what ffprobe and ebur128 read from
  // it against what the composition promised. This runs before "Fatto".
  if (!hasFlag('skip-qc')) {
    const { lufsTarget, lufsTolerance } = lufsOptions();
    console.log('\nControllo qualità del file finale (ffprobe + loudness)…');
    const qc = qcRender({
      file: outPath,
      expected: {
        frames: rangeFrames,
        durationSeconds: rangeFrames / FPS,
        width: composition.width,
        height: composition.height,
      },
      requireAudio: !brollOnly,
      lufsTarget,
      lufsTolerance,
      skipLoudness: hasFlag('skip-loudness'),
      strict: hasFlag('strict-qc'),
    });
    console.log(formatQcReport(qc));
    if (!qc.ok) {
      throw new Error(
        `QC non superato (${qc.errors.length} problemi). Il file è in ${outPath} ma non è da consegnare.`,
      );
    }
  }

  console.log(`\nFatto: ${outPath}`);
  console.log(`  ${formatBytes(size)} · ${fmtDuration(elapsedTotal)} impiegati`);
}

// Small helper so a broken wrapper fails cleanly instead of with a stack trace.
export async function runCli(options) {
  try {
    await runTalkingHeadRender(options);
  } catch (error) {
    console.error(`\nErrore: ${error?.message ?? error}`);
    process.exit(1);
  }
}
