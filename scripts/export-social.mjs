// Social delivery export — takes the archive-quality master (CRF 18) and produces the
// file to actually UPLOAD to Instagram/TikTok. Rationale: platforms always re-encode;
// uploading an oversized file makes the app/server transcode more aggressively (and the
// mobile app may pre-compress before upload). The sweet spot that survives best:
// H.264 High profile, ~10-14 Mbps for 1080x1920@30, faststart, AAC 256k.
// Audio is loudness-normalized to -14 LUFS (the IG/TikTok playback target) in the same
// pass — quieter voices get penalized by both the algorithm and the viewer's thumb.
//
// The result goes through the same checks as a render (ffprobe + ebur128): this is the
// file that gets published, so a broken or quiet file must not be reported as done.
//
// Uso: node scripts/export-social.mjs --input=renders/talking-head/esempio.mp4 [--output=...]
//        [--skip-qc] [--strict-qc] [--lufs-target=-14] [--lufs-tolerance=1.5]

import { existsSync } from 'fs';
import { execFileSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { argValue, hasFlag } from './cli-utils.mjs';
import { formatQcReport, qcRender, resolveFfmpeg } from './qc-render.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const input = argValue('input');
const inputPath = input ? path.resolve(rootDir, input) : null;
if (!inputPath || !existsSync(inputPath)) {
  console.error('Uso: node scripts/export-social.mjs --input=renders/talking-head/<slug>.mp4 [--output=...]');
  process.exit(1);
}
const outputPath = path.resolve(rootDir, argValue('output', input.replace(/\.mp4$/, '-social.mp4')));

const args = [
  '-y', '-v', 'warning',
  '-i', inputPath,
  '-c:v', 'libx264',
  '-preset', 'slow',
  '-crf', '18',
  '-maxrate', '14M',
  '-bufsize', '28M',
  '-profile:v', 'high',
  '-level', '4.2',
  '-pix_fmt', 'yuv420p',
  '-movflags', '+faststart',
  '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11',
  '-c:a', 'aac',
  '-b:a', '256k',
  '-ar', '48000',
  outputPath,
];

console.log(`Export social: ${input} -> ${path.relative(rootDir, outputPath)}`);
execFileSync(resolveFfmpeg(), args, { stdio: 'inherit' });

if (!hasFlag('skip-qc')) {
  const lufsTargetRaw = argValue('lufs-target', '-14');
  const lufsToleranceRaw = argValue('lufs-tolerance', '1.5');
  const lufsTarget = Number(lufsTargetRaw);
  const lufsTolerance = Number(lufsToleranceRaw);
  if (!Number.isFinite(lufsTarget) || !Number.isFinite(lufsTolerance) || lufsTolerance < 0) {
    console.error(`--lufs-target e --lufs-tolerance devono essere numeri (ricevuto "${lufsTargetRaw}"/"${lufsToleranceRaw}")`);
    process.exit(1);
  }
  console.log('\nControllo qualità del file social (ffprobe + loudness)…');
  const qc = qcRender({
    file: outputPath,
    requireAudio: true,
    lufsTarget,
    lufsTolerance,
    strict: hasFlag('strict-qc'),
  });
  console.log(formatQcReport(qc));
  if (!qc.ok) {
    console.error(`\nIl file social non è da caricare (${qc.errors.length} problemi): ${outputPath}`);
    process.exit(1);
  }
}

console.log('\nFatto. Carica QUESTO file sui social (il master resta come archivio).');
