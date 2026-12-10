# Marketizzati Video Renderer

**AI-automated vertical video factory built on [Remotion](https://remotion.dev): turn a raw talking-head recording into a fully edited, captioned, b-roll-enriched reel — and generate motion-graphics videos from a plain text script.**

Two production pipelines in one repo:

1. **Talking-head editor** (`edit_pipeline.py` + `render-edit.mjs`) — from raw camera footage to a finished reel: speech-to-text, AI caption correction, real background segmentation with depth blur, cinematic color grade, AI-directed editorial zooms, chin-anchored two-tone captions, an AI-directed **b-roll layer** (glass cards, macOS-style windows, animated product mockups, stock photos/videos, 3D emoji), synthesized UI sound effects, and a social-ready export.
2. **Motion script videos** (`parse-script.mjs` + `render-motion.mjs`) — standalone motion-graphics videos generated from a written script: real photos (Wikipedia/Pexels/Pixabay), animated browser screenshots, Lottie animations, animated chats, counters, lists and flows, with a brand logo intro.

Everything is orchestrated by LLM "directors" (zoom plan, b-roll plan, caption correction, scene parsing) via [OpenRouter](https://openrouter.ai), and the repo ships with **[Claude Code](https://claude.com/product/claude-code) skills** (`.claude/skills/`) so an AI agent can drive the whole workflow conversationally.

## Features

- 🎬 **End-to-end talking-head pipeline**: transcribe (faster-whisper large-v3 with domain glossary) → trim → AI contextual caption fixing (phonetic-similarity constrained) → subject matting (RobustVideoMatting, hi-res per-frame alpha with eroded/feathered masks — no edge halo) → masked background blur (no blur-bleed) → deband + film-grain dither → AI zoom plan → face-tracked captions → Remotion render
- 🧩 **B-roll director**: an LLM reads the timestamped captions and plans 12–18 visual segments (what, when, which template) synced to the spoken words; assets are fetched free (Microsoft Fluent 3D emoji, SVGL brand logos, Pexels photos/videos, Vecteezy vectors) with automatic transparency & watermark checks
- 🪟 **Template catalog** (all vector-rendered, single brand palette): glass cards with floating 3D icons, macOS-window splits (optional progressive 3D tilt), visual compare cards, iPhone notification mock, animated checklists & agent chats, count-up stats, logo orbit, typed product consoles, doc/lead-magnet previews
- 🔊 **Synthesized SFX** (pop/whoosh/tick/reveal — zero licensing) wired to template entrances
- 📤 **Triple output + social export**: full video, clean (no b-roll), transparent ProRes 4444 b-roll layer for manual editing, and an upload-optimized MP4 (~12 Mbps, `loudnorm` −14 LUFS)
- 🤖 **Claude Code skills**: `talking-head-editor` and `broll-director` encode the full workflow, quality rules, and the approved template guidelines

## Requirements

- **Windows** with [Node.js](https://nodejs.org) ≥ 22, [Python](https://python.org) 3.11+, [FFmpeg](https://ffmpeg.org) ≥ 6 on PATH (the pipelines also run from WSL by calling the Windows binaries: `node.exe`, `ffmpeg.exe`, `.venv/Scripts/python.exe` — on Linux/macOS adapt the executable names)
- An [OpenRouter](https://openrouter.ai) API key (required — powers the AI directors; ~$0.05/video)
- Optional free API keys: [Pexels](https://www.pexels.com/api/) (stock photos/videos), [Vecteezy Partner API](https://www.vecteezy.com/api) (vector icons), [Pixabay](https://pixabay.com/api/docs/), [Apify](https://apify.com) (browser screenshots)

## Installation

```bash
git clone https://github.com/marcoantoniovillalva-bot/motion-script.git
cd motion-script

# JS dependencies
npm install

# Python environment (transcription, matting, face tracking)
python -m venv .venv
.venv/Scripts/pip install faster-whisper onnxruntime opencv-python pillow numpy

# API keys
cp .env.example .env.local   # then edit .env.local with your keys
```

**Fonts note:** captions use *Montra* (Surplus Type Co, free for personal use — **not redistributable**, so it is not included in this repo). Download it yourself (or substitute any bold sans) into `public/fonts/Montra.otf`, then regenerate the embedded font module:

```bash
node scripts/generate-font-data.mjs
```

The other caption fonts (Lobster, Lobster Two, Pacifico, Freehand) are OFL-licensed and included.

## Usage

### 1. Edit a raw talking-head video

```bash
python edit_pipeline.py --input "path/to/raw.mp4" --slug myvideo
```

Produces `renders/talking-head/myvideo.mp4` plus per-stage intermediates in `raw-edits/myvideo/` (each stage is mtime-cached, so an interrupted run resumes where it stopped). Pass `--script copione.txt` if you have the exact spoken script (ground-truth caption correction); without it, an LLM pass fixes ASR errors contextually.

### 2. Add the AI-directed b-roll layer

```bash
node scripts/broll-plan.mjs   --captions=raw-edits/myvideo/captions-trimmed.json --output=raw-edits/myvideo/broll-plan.json --slug=myvideo
node scripts/broll-assets.mjs --plan=raw-edits/myvideo/broll-plan.json
node scripts/validate-broll-plan.mjs --plan=raw-edits/myvideo/broll-plan.json  # optional pre-flight
node render-edit.mjs --slug=myvideo                     # full video (auto-picks broll-plan.json)
node render-edit.mjs --slug=myvideo --no-broll --output=renders/talking-head/myvideo-clean.mp4
node render-edit.mjs --slug=myvideo --broll-only        # transparent ProRes 4444 b-roll layer
```

`render-edit.mjs` (9:16) and `render-edit-horizontal.mjs` (16:9) are thin wrappers over
`scripts/render-core.mjs`: the b-roll plan is validated (missing files, unknown templates,
broken segments) before anything is bundled, and long renders can be split and resumed:

```bash
node render-edit-horizontal.mjs --slug=myvideo --chunks=4 --resume   # 4 parts, auto-concatenated
node scripts/validate-broll-plan.mjs --plan=raw-edits/myvideo/broll-plan.json
```

Other flags: `--captions=<other-language.json>`, `--music=<file in public/>`,
`--music-volume=0.1`, `--concurrency=8`, `--video-bitrate=45M`, `--frames=0-400`,
`--keep-chunks`, `--skip-plan-check`, `--skip-preflight`.

**Preflight.** Before bundling, the render checks that the footage and the music can be read (not empty, not locked by another program), the tools it calls (`ffmpeg`, `ffprobe`), the free memory and the free disk space. Peak space with `--chunks` is the parts, the joined
picture and the muxed copy at the same time, plus the whole audio track as wav; the size of
the picture is estimated from the measured CRF curve. If the total does not fit, the render
stops in one second and says how much it needs and where. Tight memory lowers `--concurrency`
instead of failing. `--skip-preflight` prints the problems and goes on.

**Retry.** A part that fails while the browser downloads the footage (`server sent no data`,
`delayRender`) is rendered again after a wait: 15 s, then 30 s. The partial file is removed
before each retry. Two retries by default; `--render-retries=0` turns this off and
`--retry-delay=<s>` sets the first wait.

**Tests.** `npm test` runs `node --test` over `tests/`: the rules that decide whether a
part is reused (`checkPartInfo`, `verifyPartFile`), the b-roll plan check
(`validateBrollPlan`), the retry rule and the readable-file check of the preflight. No
render and no browser: the "video" is a few bytes of text, and ffprobe, the failing
step and the files are stubs or temp files.

**Quality by default.** The video is encoded at constant quality, `--crf=18`: the encoder
spends bits only where the picture needs them. The old fixed 45 Mbps made a 6.2 GB master
for a 19-minute 16:9 edit, and the social export re-encodes it at 14 Mbps anyway.
`--video-bitrate=<rate>` switches to a fixed rate for a deliverable that must hit one;
`--crf=<1-51>` picks another quality. Pass only one of the two.

```bash
node render-edit-horizontal.mjs --slug=myvideo --crf=18 --chunks=4 --resume
```

Measured on this project (300 frames, 10 s, 1920×1080, 30 fps, with b-roll and captions;
SSIM and PSNR of each file against the 45 Mbps file, so 1.000 / infinite would be identical):

| Mode | Size | Video rate | SSIM vs 45M | PSNR vs 45M |
| --- | --- | --- | --- | --- |
| `--video-bitrate=45M` | 49 MB | 40.5 Mbps | — | — |
| `--crf=18` (default) | 11 MB | 8.8 Mbps | 0.990 | 47.4 dB (min 43.4) |
| `--crf=20` | 7.8 MB | 6.5 Mbps | 0.986 | 46.4 dB (min 42.0) |

At the measured rates the same 19-minute master would be about 1.25 GB at CRF 18 (or
0.9 GB at CRF 20) instead of 6.2 GB. The 14 Mbps social export is below the CRF 18 rate,
so it adds nothing the CRF 18 file does not already carry.

Every finished part gets a sidecar (`part-01.mp4.json`) with its frame range, frame count,
duration, size, an `inputHash` and a sha256 of the file. `--resume` reuses a part only when
all of these still hold: the sidecar exists, its `inputHash` matches this run, the size and
sha256 match the file, and ffprobe still reads the expected frame count, duration and
resolution. Anything else re-renders that part, and only that part. The `inputHash` covers
the caption lines and b-roll segments that overlap the part, the sha256 of every b-roll image,
clip and logo those segments use, the sha256 of the music, the zoom beats that cover the part,
the face track, the sha256 of the composited footage and the format and encode settings.
Replace one b-roll clip or one zoom beat and only the parts that show it are rendered again,
even if the new file keeps the same size and date. The footage is hashed once per run (a read
of the whole file, about 20 s here) and that digest is shared by every part.

`staticFile()` and `OffthreadVideo` only read from `public/`, so the composited footage must
live there too. The render creates a hardlink when both paths are on the same disk, so the
7.5 GB file is stored once; a plain copy is the fallback when the disks differ or the file
system refuses the link. Before reusing the file in `public/` it compares the content (size,
then sha256), so a copy with the same size but other bytes is replaced. A hardlink and the
source share the same bytes: rewriting `composited.mp4` in place changes both.

With `--chunks`, the parts hold picture only. The audio is rendered once for the whole
frame range (Remotion `codec: 'wav'`), concatenated parts are joined with `-c copy`, and
the single audio track is added after the join. Per-part AAC tracks cannot be joined:
each part carries encoder priming (about 0.1 s here), so every join moved the picture
0.1 s later and the sound fell behind. After the join the script measures the audio
packets at every join and fails the render if it finds a hole (about 21 ms is one
missing AAC frame). Parts from a run with other settings are dropped automatically, so
`--resume` never joins a new part with an old one. Use `--skip-seam-check` only if you
know what you are skipping. Old part folders from before this fix are discarded by the
`parts.json` marker inside them.

**Quality check.** When the render ends, the file is verified before it is reported as done:
ffprobe checks resolution, frame count, duration and the audio track against the composition,
and ffmpeg `ebur128` measures integrated loudness, loudness range and true peak. A failed check
makes the render exit with code 1, so a broken file is never mistaken for a good one.

```bash
node scripts/qc-render-cli.mjs --file=renders/talking-head/myvideo.mp4   # audit any file
node scripts/qc-render-cli.mjs --file=x.mp4 --expect-frames=34274 --expect-width=1920 \
  --expect-height=1080 --strict --json
```

Flags: `--skip-qc` (no check), `--strict-qc` (loudness outside the target is an error),
`--skip-loudness` (skip the loudness pass), `--lufs-target=-14`, `--lufs-tolerance=1.5`.
For a chunked render, add `--seams=60.00,120.00` (seconds of each join) to check that the
audio has no hole at the joins.
Sound outside the target is a warning by default; a file that clips (true peak > -0.1 dBFS)
always fails. The check needs `ffprobe` on PATH (it comes with FFmpeg); without it the script
falls back to `ffmpeg -i` and reports that the checks are reduced.

Tip: render a quick hook preview before committing to the full render — retention is decided in the first seconds:

```bash
node render-edit.mjs --slug=myvideo --frames=0-400 --output=raw-edits/myvideo/preview-hook.mp4
```

### 3. Export for Instagram/TikTok

```bash
node scripts/export-social.mjs --input=renders/talking-head/myvideo.mp4
```

Upload the resulting `*-social.mp4` (bitrate tuned to survive platform re-encoding, loudness normalized to −14 LUFS). The export runs the same QC as a render and exits 1 if the file is not fit to publish (`--skip-qc` to pass, `--strict-qc` to fail on a loudness warning). Keep the master (CRF 18 by default) as archive.

### 4. Motion-graphics video from a text script

```bash
node parse-script.mjs --script=copione.txt --title="My video"   # LLM → scene JSON + assets
node render-motion.mjs --props=props/my-video.json              # render
```

### With Claude Code

Open this folder in [Claude Code](https://claude.com/product/claude-code) and invoke:

- `/talking-head-editor` — drives the raw-footage pipeline
- `/broll-director` — plans b-roll, fetches assets, renders approval previews (always the first-10-seconds hook first), then runs the final triple render + social export

## Project structure

```
edit_pipeline.py          # orchestrator: raw video → edited video (resumable stages)
render-edit.mjs           # Remotion renderer for TalkingHeadEdit (+ broll/alpha/social flags)
parse-script.mjs          # motion-graphics: script → scenes + assets (LLM)
render-motion.mjs         # motion-graphics renderer
scripts/
  transcribe.py           # faster-whisper w/ word timestamps + domain glossary
  correct-captions.mjs    # LLM contextual ASR fixing (phonetic-similarity constrained)
  matte-footage.py        # RVM segmentation + masked blur + color grade (halo-free)
  zoom-plan.mjs           # LLM editorial zoom director
  broll-plan.mjs          # LLM b-roll director (density/variety/keyword rules)
  broll-assets.mjs        # multi-source asset fetcher w/ alpha & watermark checks
  vecteezy-client.ts      # typed Vecteezy V2 API client (verified endpoints)
  export-social.mjs       # delivery encode + loudnorm
  qc-render.mjs           # post-render QC: streams, resolution, frames, duration, loudness
  render-parts.mjs        # part sidecars: input hash, content hash, ffprobe verification
  qc-render-cli.mjs       # CLI to audit any rendered file
tests/                    # node --test: part reuse rules and b-roll plan check
src/
  TalkingHeadEdit.tsx     # main composition (footage + b-roll layer + captions + SFX)
  BrollLayer.tsx          # template catalog implementation
  ReelCaptions.tsx        # two-tone chin-anchored captions
  motion-components/      # motion-graphics scene library (glass UI, charts, chats…)
.claude/skills/           # Claude Code skills encoding the full workflow
```

## License

Code is [MIT](LICENSE). Fonts, stock assets and third-party brand logos keep their own licenses — check before redistributing.
