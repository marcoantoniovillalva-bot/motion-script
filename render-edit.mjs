// Vertical (9:16 reel) render CLI for the TalkingHeadEdit composition.
// All the work lives in scripts/render-core.mjs, shared with
// render-edit-horizontal.mjs so both formats validate and render identically.
//
// Usage:
//   node render-edit.mjs --slug=myvideo
//   node render-edit.mjs --slug=myvideo --chunks=4 --resume
//   node render-edit.mjs --slug=myvideo --frames=0-400 --output=raw-edits/myvideo/hook.mp4
//   node render-edit.mjs --slug=myvideo --no-broll --output=renders/talking-head/myvideo-clean.mp4
//   node render-edit.mjs --slug=myvideo --broll-only        # transparent ProRes 4444 layer
//
// Flags: --slug --output --broll --no-broll --broll-only --captions --music
//        --music-volume --frames --chunks --resume --keep-chunks --concurrency
//        --video-bitrate --crf --skip-plan-check --skip-qc --strict-qc --skip-loudness
//        --skip-seam-check --lufs-target --lufs-tolerance

import path from 'path';
import { fileURLToPath } from 'url';
import { runCli } from './scripts/render-core.mjs';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

await runCli({ rootDir, defaultFormat: 'vertical' });
