// Verified, hashed render parts.
//
// A part is only reused by --resume when it has a sidecar written after a good
// render, ffprobe still agrees with it (frames, duration, resolution) and the
// inputs that produced it are unchanged. Each part therefore stores:
//   - inputHash:  digest of everything that affects its own frames (caption lines,
//                 b-roll segments and their asset files, zoom beats, footage, music,
//                 encode settings). Change one b-roll clip and only the parts that
//                 show it are rendered again. B-roll images and clips and the music
//                 are hashed by content (sha256), so a swapped file with the same size
//                 and date is still detected. The composited footage is hashed once per
//                 run and that digest is shared by every part.
//   - contentHash: sha256 of the finished file, so a swapped or truncated part is
//                 not mistaken for the one the sidecar describes.

import { createHash } from 'crypto';
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from 'fs';
import path from 'path';
import { readVideoInfo } from './qc-render.mjs';

export const SIDECAR_VERSION = 2;

export async function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** JSON with sorted keys, so the same data always hashes the same way. */
export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function hashData(value) {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

export const overlaps = (item, start, end) => Number(item?.end) > start && Number(item?.start) < end;

/** sha256 of a file, or { missing: true } when it cannot be read. */
export async function hashFileOrMissing(file) {
  try {
    if (!statSync(file).isFile()) return { missing: true };
    return { sha256: await sha256File(file) };
  } catch {
    return { missing: true };
  }
}

/**
 * Content hasher for b-roll assets. Every image, clip and logo is read once per run
 * and hashed by content, so replacing a clip without touching its size or date still
 * changes the hash of the parts that show it. A part reuses the same digest for a file
 * that appears in several segments.
 */
export function createAssetHasher(publicDir) {
  const cache = new Map();
  const hashOne = (rel) => {
    const file = path.resolve(publicDir, rel);
    if (!cache.has(file)) {
      cache.set(
        file,
        (async () => {
          try {
            const size = statSync(file).size;
            return { rel, size, sha256: await sha256File(file) };
          } catch {
            return { rel, missing: true };
          }
        })(),
      );
    }
    return cache.get(file);
  };
  return async function hashAssetFiles(asset) {
    if (!asset || typeof asset !== 'object') return [];
    const relatives = [];
    if (typeof asset.src === 'string') relatives.push(asset.src);
    if (Array.isArray(asset.srcs)) relatives.push(...asset.srcs.filter((item) => typeof item === 'string'));
    if (typeof asset.logoSrc === 'string') relatives.push(asset.logoSrc);
    return Promise.all(relatives.map(hashOne));
  };
}

/** Hash of everything that can change the pixels or the sound of one part. */
export function partInputHash(input) {
  return hashData({ version: SIDECAR_VERSION, ...input });
}

export const sidecarPath = (partPath) => `${partPath}.json`;

export function readPartSidecar(partPath) {
  const file = sidecarPath(partPath);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf-8'));
  } catch {
    return null;
  }
}

export function writePartSidecar(partPath, sidecar) {
  writeFileSync(sidecarPath(partPath), `${JSON.stringify(sidecar, null, 2)}\n`, 'utf-8');
}

/**
 * Decide if an existing part can be reused. It must have a sidecar from a finished
 * render, still match the inputs of this run, and still read as the same video.
 * Returns { ok, reason, info }.
 */
export async function verifyPartFile(partPath, { inputHash, frames, durationSeconds, width, height }) {
  if (!existsSync(partPath)) return { ok: false, reason: 'file non trovato' };
  const size = statSync(partPath).size;
  if (size === 0) return { ok: false, reason: 'file vuoto' };

  const sidecar = readPartSidecar(partPath);
  if (!sidecar) return { ok: false, reason: 'nessun sidecar: la parte non è mai stata verificata' };
  if (sidecar.version !== SIDECAR_VERSION) return { ok: false, reason: 'sidecar di una versione precedente' };
  if (sidecar.inputHash !== inputHash) return { ok: false, reason: 'gli input di questa parte sono cambiati' };
  if (sidecar.size !== size) return { ok: false, reason: `dimensione ${size} byte, il sidecar dice ${sidecar.size}` };
  if (sidecar.contentHash) {
    const digest = await sha256File(partPath);
    if (digest !== sidecar.contentHash) return { ok: false, reason: 'il contenuto del file non è quello descritto dal sidecar' };
  }

  let info;
  try {
    info = readVideoInfo(partPath);
  } catch (error) {
    return { ok: false, reason: `ffprobe non riesce a leggerla (${error.message})` };
  }
  const tolerance = Math.max(0.05, 1 / 30);
  if (!info.video) return { ok: false, reason: 'nessuna traccia video' };
  if (width && info.width !== width) return { ok: false, reason: `larghezza ${info.width}, attesa ${width}` };
  if (height && info.height !== height) return { ok: false, reason: `altezza ${info.height}, attesa ${height}` };
  if (frames && (info.frames === null || Math.abs(info.frames - frames) > 1)) {
    return { ok: false, reason: `${info.frames ?? '?'} frame, attesi ${frames}` };
  }
  if (Math.abs((info.durationSeconds ?? 0) - durationSeconds) > tolerance) {
    return { ok: false, reason: `durata ${info.durationSeconds ?? '?'} s, attesa ${durationSeconds.toFixed(3)} s` };
  }
  return { ok: true, info };
}
