// Standalone quality check for a rendered master, using the same code the
// renderer runs at the end of every render. Use it to audit a file that was
// rendered before this check existed, or to re-check a delivered master.
//
// Usage:
//   node scripts/qc-render-cli.mjs --file=renders/talking-head/myvideo.mp4
//   node scripts/qc-render-cli.mjs --file=x.mp4 --expect-frames=34274 \
//     --expect-width=1920 --expect-height=1080 --strict
//   node scripts/qc-render-cli.mjs --file=x.mp4 --json --skip-loudness
//
// Exit code 0 = pass, 1 = failed check (or warnings with --strict).

import path from 'path';
import { fileURLToPath } from 'url';
import { argValue, hasFlag } from './cli-utils.mjs';
import { qcRender, formatQcReport, verifyAudioSeams } from './qc-render.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const file = argValue('file');
if (!file) {
  console.error('Uso: node scripts/qc-render-cli.mjs --file=<video.mp4> [--expect-frames=N]');
  console.error('      [--expect-width=1920] [--expect-height=1080] [--expect-duration=1142.6]');
  console.error('      [--lufs-target=-14] [--lufs-tolerance=1.5] [--skip-loudness] [--strict] [--json]');
  console.error('      [--seams=60,120]   # secondi delle giunture di un render a pezzi');
  process.exit(1);
}

const number = (name) => {
  const raw = argValue(name);
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    console.error(`--${name} deve essere un numero (ricevuto "${raw}")`);
    process.exit(1);
  }
  return value;
};

const expected = {
  frames: number('expect-frames'),
  width: number('expect-width'),
  height: number('expect-height'),
  durationSeconds: number('expect-duration'),
};

const strict = hasFlag('strict');
const result = qcRender({
  file: path.resolve(rootDir, file),
  expected,
  requireAudio: !hasFlag('no-audio-required'),
  lufsTarget: number('lufs-target') ?? -14,
  lufsTolerance: number('lufs-tolerance') ?? 1.5,
  skipLoudness: hasFlag('skip-loudness'),
  strict,
});

// Optional: check audio holes at the joins of a chunked render.
const seamsArg = argValue('seams');
let seamResult = null;
if (seamsArg) {
  const boundaries = seamsArg
    .split(',')
    .map((item) => Number(item.trim()))
    .filter((item) => Number.isFinite(item) && item >= 0);
  if (!boundaries.length) {
    console.error(`--seams deve contenere secondi separati da virgola (ricevuto "${seamsArg}")`);
    process.exit(1);
  }
  seamResult = verifyAudioSeams(result.info.file, boundaries);
}

const ok = result.ok && (!seamResult || seamResult.ok) && !(strict && result.warnings.length);

if (hasFlag('json')) {
  console.log(JSON.stringify({ ...result, ok, seams: seamResult, errors: [...result.errors, ...(seamResult?.errors ?? [])] }, null, 2));
} else {
  console.log(formatQcReport(result));
  if (seamResult) {
    console.log(`\nGiunture audio (${seamResult.seams.length}):`);
    for (const seam of seamResult.seams) {
      console.log(`  giuntura a ${seam.time.toFixed(2)} s: buco massimo ${seam.maxGapMs} ms (${seam.packets} pacchetti)`);
    }
    for (const error of seamResult.errors) console.log(`  ${error}`);
  }
  if (result.warnings.length) console.log(`\n${result.warnings.length} avvisi.`);
  console.log(ok ? '\nControllo superato.' : `\nControllo NON superato (${result.errors.length + (seamResult?.errors.length ?? 0)} problemi).`);
}

process.exit(ok ? 0 : 1);
