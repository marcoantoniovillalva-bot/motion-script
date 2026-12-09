// Horizontal (16:9, 1920×1080) render CLI — same pipeline as render-edit.mjs,
// only the default format differs (--format=vertical switches back).
//
// Usage:
//   node render-edit-horizontal.mjs --slug=myvideo
//   node render-edit-horizontal.mjs --slug=myvideo --captions=raw-edits/myvideo/captions-es.json \
//     --music=audio/bed.m4a --music-volume=0.1 --chunks=4 --resume
//
// Flags: --slug --output --broll --no-broll --broll-only --captions --music
//        --music-volume --frames --chunks --resume --keep-chunks --concurrency
//        --video-bitrate --crf --skip-plan-check --skip-qc --strict-qc --skip-loudness
//        --skip-seam-check --lufs-target --lufs-tolerance

import path from 'path';
import { fileURLToPath } from 'url';
import { runCli } from './scripts/render-core.mjs';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

await runCli({ rootDir, defaultFormat: 'horizontal' });
