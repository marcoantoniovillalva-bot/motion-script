// Quality control for a finished render. A 19-minute master cannot be approved
// because the file "exists and is big": this checks what the file really is.
//
// Checks:
//   - video stream: codec, width/height, frame count, duration (against the composition)
//   - audio stream: exists, codec, sample rate, channel count
//   - loudness: integrated LUFS, loudness range, true peak (ffmpeg ebur128)
//
// runTalkingHeadRender() runs this before it reports success, and the same code
// is available as a CLI to audit the master already on disk:
//   node scripts/qc-render-cli.mjs --file=renders/talking-head/myvideo.mp4 --strict

import { existsSync, statSync } from 'fs';
import { spawnSync } from 'child_process';
import ffmpegStatic from 'ffmpeg-static';
import { argValue, formatBytes, fmtDuration } from './cli-utils.mjs';

const FPS = 30;

let ffmpegCache;
export function resolveFfmpeg() {
  if (!ffmpegCache) ffmpegCache = ffmpegStatic && existsSync(ffmpegStatic) ? ffmpegStatic : 'ffmpeg';
  return ffmpegCache;
}

// ffprobe is the right tool for this. It ships with ffmpeg, but `ffmpeg-static`
// does not include it, so try an explicit path, then PATH, then next to ffmpeg.
let ffprobeCache;
export function resolveFfprobe() {
  if (ffprobeCache !== undefined) return ffprobeCache;
  ffprobeCache = null;
  const candidates = [];
  if (process.env.FFPROBE_PATH) candidates.push(process.env.FFPROBE_PATH);
  candidates.push('ffprobe');
  if (ffmpegStatic) {
    const sibling = ffmpegStatic.replace(/ffmpeg(\.exe)?$/i, (_, ext = '') => `ffprobe${ext}`);
    if (sibling !== ffmpegStatic) candidates.push(sibling);
  }
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['-version'], { encoding: 'utf-8', timeout: 20000 });
    if (probe.status === 0 && /ffprobe version/i.test(probe.stdout || '')) {
      ffprobeCache = candidate;
      break;
    }
  }
  return ffprobeCache;
}

function probe(file, extraArgs = []) {
  const ffprobe = resolveFfprobe();
  if (!ffprobe) return null;
  const result = spawnSync(
    ffprobe,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', ...extraArgs, file],
    { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60 * 1000 },
  );
  if (result.status !== 0) {
    throw new Error(`ffprobe non riesce a leggere il file: ${(result.stderr || '').trim() || `exit ${result.status}`}`);
  }
  return JSON.parse(result.stdout || '{}');
}

/** Fallback for a machine without ffprobe: read what `ffmpeg -i` prints. */
function probeWithFfmpeg(file) {
  const result = spawnSync(resolveFfmpeg(), ['-hide_banner', '-i', file], {
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30 * 60 * 1000,
  });
  const text = `${result.stderr || ''}${result.stdout || ''}`;
  const durationMatch = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const duration = durationMatch
    ? Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3])
    : undefined;
  const lines = text.split(/\r?\n/);
  const videoLine = lines.find((line) => line.includes('Stream #') && line.includes('Video:')) || '';
  const audioLine = lines.find((line) => line.includes('Stream #') && line.includes('Audio:')) || '';
  const size = videoLine.match(/(\d{2,5})x(\d{2,5})/) || [];
  const fps = videoLine.match(/([\d.]+)\s+fps/);
  return {
    format: { duration, size: existsSync(file) ? statSync(file).size : undefined },
    streams: [
      videoLine && {
        codec_type: 'video',
        codec_name: (videoLine.match(/Video:\s*([a-z0-9_]+)/i) || [])[1],
        width: Number(size[1]) || undefined,
        height: Number(size[2]) || undefined,
        avg_frame_rate: fps ? `${fps[1]}/1` : undefined,
      },
      audioLine && {
        codec_type: 'audio',
        codec_name: (audioLine.match(/Audio:\s*([a-z0-9_]+)/i) || [])[1],
        sample_rate: (audioLine.match(/(\d{4,6})\s*Hz/) || [])[1],
        channels: /stereo/.test(audioLine) ? 2 : /mono/.test(audioLine) ? 1 : undefined,
      },
    ].filter(Boolean),
    _noFfprobe: true,
  };
}

function parseRate(rate) {
  if (!rate) return 0;
  const [num, den] = String(rate).split('/').map(Number);
  if (!den) return num || 0;
  return num / den;
}

function frameCountFromProbe(data, file) {
  const video = (data.streams || []).find((stream) => stream.codec_type === 'video');
  if (!video) return null;
  const declared = Number(video.nb_frames);
  if (Number.isFinite(declared) && declared > 0) return Math.round(declared);
  // Some containers do not store a frame count; count packets (fast, no decode).
  try {
    const counted = probe(file, ['-count_packets', '-select_streams', 'v:0']);
    const packets = Number(counted?.streams?.[0]?.nb_read_packets);
    if (Number.isFinite(packets) && packets > 0) return Math.round(packets);
  } catch {}
  const duration = Number(data.format?.duration ?? video.duration);
  const rate = parseRate(video.avg_frame_rate) || FPS;
  return Number.isFinite(duration) ? Math.round(duration * rate) : null;
}

/**
 * Basic facts about a video file: video and audio tracks, size in pixels, frame rate,
 * frame count and duration. Used by the post-render check and the part verification.
 */
export function readVideoInfo(file) {
  const data = probe(file) ?? probeWithFfmpeg(file);
  const streams = data.streams || [];
  const video = streams.find((stream) => stream.codec_type === 'video');
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  const fps = video ? parseRate(video.avg_frame_rate) || FPS : FPS;
  const duration = Number(data.format?.duration ?? video?.duration);
  return {
    noFfprobe: Boolean(data._noFfprobe),
    video,
    audio,
    width: video?.width ?? null,
    height: video?.height ?? null,
    fps: Number(fps.toFixed(3)),
    frames: video ? frameCountFromProbe(data, file) : null,
    durationSeconds: Number.isFinite(duration) ? Number(duration.toFixed(3)) : null,
    size: Number(data.format?.size) || null,
    bitrate: Number(data.format?.bit_rate) || null,
  };
}

/** Integrated loudness with ffmpeg's ebur128 (what platforms measure). */
function measureLoudness(file) {
  const ffmpeg = resolveFfmpeg();
  const result = spawnSync(
    ffmpeg,
    ['-hide_banner', '-nostats', '-i', file, '-map', '0:a:0', '-af', 'ebur128=peak=true', '-f', 'null', '-'],
    { encoding: 'utf-8', maxBuffer: 128 * 1024 * 1024, timeout: 60 * 60 * 1000 },
  );
  const text = result.stderr || '';
  // Only the block after the last "Summary:" holds the final numbers.
  const summaryAt = text.lastIndexOf('Summary:');
  const summary = summaryAt >= 0 ? text.slice(summaryAt) : '';
  const read = (regex) => {
    const match = summary.match(regex);
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isFinite(value) ? value : null;
  };
  const integrated = read(/I:\s*(-?[\d.]+|-inf)\s*LUFS/);
  if (integrated === null && result.status !== 0) {
    const tail = text.trim().split(/\r?\n/).slice(-2).join(' ');
    return { error: tail || `ffmpeg exit ${result.status}` };
  }
  return {
    integratedLufs: integrated,
    loudnessRange: read(/LRA:\s*(-?[\d.]+)\s*LU/),
    truePeakDbfs: read(/Peak:\s*(-?[\d.]+|-inf)\s*dBFS/),
  };
}

/**
 * Check a rendered file against what the composition promised.
 *
 * Options:
 *   file            path to the MP4/MOV
 *   expected        { frames, durationSeconds, width, height }
 *   requireAudio    true: a missing audio track fails the render
 *   lufsTarget      loudness target (default -14 LUFS, the social standard)
 *   lufsTolerance   +/- LU deviation accepted (default 1.5)
 *   skipLoudness    skip the ebur128 pass (slow on a long master)
 *   strict          loudness outside the target is an error, not a warning
 *
 * Returns { ok, errors, warnings, checks, info }.
 */
export function qcRender({
  file,
  expected = {},
  requireAudio = true,
  lufsTarget = -14,
  lufsTolerance = 1.5,
  skipLoudness = false,
  strict = false,
} = {}) {
  const checks = [];
  const errors = [];
  const warnings = [];
  const info = { file };
  const add = (name, status, detail) => {
    checks.push({ name, status, detail });
    if (status === 'fail') errors.push(`${name}: ${detail}`);
    else if (status === 'warn') warnings.push(`${name}: ${detail}`);
  };
  const done = () => ({ ok: errors.length === 0, errors, warnings, checks, info });

  if (!file || !existsSync(file)) {
    add('file', 'fail', `file non trovato: ${file}`);
    return done();
  }
  const size = statSync(file).size;
  info.size = size;
  if (size === 0) {
    add('file', 'fail', 'file vuoto (0 byte)');
    return done();
  }

  let probed;
  try {
    probed = readVideoInfo(file);
  } catch (error) {
    add('file', 'fail', error.message);
    return done();
  }
  if (probed.noFfprobe) warnings.push('ffprobe non trovato: controlli ridotti (durata e risoluzione da ffmpeg)');

  const { video, audio, fps, frames } = probed;
  const duration = probed.durationSeconds;
  Object.assign(info, {
    width: probed.width,
    height: probed.height,
    fps: probed.fps,
    frames: probed.frames,
    durationSeconds: probed.durationSeconds,
    videoCodec: video?.codec_name,
    audioCodec: audio?.codec_name,
    sampleRate: audio?.sample_rate ? Number(audio.sample_rate) : null,
    channels: audio?.channels ?? null,
    bitrate: probed.bitrate,
  });

  // --- video track ---------------------------------------------------------
  if (!video) {
    add('video', 'fail', 'nessuna traccia video');
  } else {
    add('video', 'pass', `${video.codec_name ?? '?'} ${info.width ?? '?'}×${info.height ?? '?'} · ${fps.toFixed(3)} fps`);
    if (expected.width && info.width !== expected.width) {
      add('risoluzione', 'fail', `larghezza ${info.width ?? '?'} px, attesa ${expected.width} px`);
    } else if (expected.height && info.height !== expected.height) {
      add('risoluzione', 'fail', `altezza ${info.height ?? '?'} px, attesa ${expected.height} px`);
    } else {
      add('risoluzione', 'pass', `${info.width ?? '?'}×${info.height ?? '?'}`);
    }

    if (frames === null) {
      add('frame', 'warn', 'numero di frame non leggibile dal container');
    } else if (expected.frames) {
      const delta = frames - expected.frames;
      if (Math.abs(delta) <= 2) {
        add('frame', 'pass', `${frames} (attesi ${expected.frames}, scarto ${delta})`);
      } else {
        add('frame', 'fail', `${frames} frame, attesi ${expected.frames} (scarto ${delta})`);
      }
    } else {
      add('frame', 'pass', `${frames}`);
    }
  }

  // --- duration ------------------------------------------------------------
  const expectedDuration = Number(expected.durationSeconds) || (expected.frames ? expected.frames / FPS : 0);
  if (!Number.isFinite(duration) || duration <= 0) {
    add('durata', 'fail', 'durata illeggibile');
  } else if (expectedDuration > 0) {
    // A frame or two of slack: AAC padding and the container rounding.
    const tolerance = Math.max(0.25, 2 / FPS);
    const delta = duration - expectedDuration;
    if (Math.abs(delta) <= tolerance) {
      add('durata', 'pass', `${fmtDuration(duration)} (${duration.toFixed(2)} s, attesa ${expectedDuration.toFixed(2)} s)`);
    } else {
      add('durata', 'fail', `${fmtDuration(duration)} (${duration.toFixed(2)} s), attesa ${fmtDuration(expectedDuration)} (${expectedDuration.toFixed(2)} s)`);
    }
  } else {
    add('durata', 'pass', fmtDuration(duration));
  }

  // --- audio track ---------------------------------------------------------
  if (!audio) {
    add('audio', requireAudio ? 'fail' : 'warn', 'nessuna traccia audio');
  } else {
    const rate = Number(audio.sample_rate) || null;
    const channels = audio.channels ?? null;
    add(
      'audio',
      'pass',
      `${audio.codec_name ?? '?'} ${rate ? `${rate} Hz` : 'frequenza ?'} · ${channels ? `${channels} canali` : 'canali ?'}`,
    );
    if (rate && rate !== 48000) add('audio', 'warn', `frequenza ${rate} Hz, attesi 48000 Hz`);
    if (channels === 1) add('audio', 'warn', 'traccia mono: i sottotitoli e la musica sono pensati per lo stereo');
  }

  // --- audio and video must cover the same time -------------------------------
  const videoDuration = Number(video?.duration) || duration || null;
  const audioDuration = Number(audio?.duration) || null;
  info.audioDurationSeconds = audioDuration ? Number(audioDuration.toFixed(3)) : null;
  if (audio && videoDuration && audioDuration) {
    const drift = audioDuration - videoDuration;
    const tolerance = Math.max(1 / fps, 0.03);
    const detail = `audio ${audioDuration.toFixed(2)} s · video ${videoDuration.toFixed(2)} s (${drift > 0 ? '+' : ''}${drift.toFixed(3)} s)`;
    if (Math.abs(drift) <= tolerance) add('audio/video', 'pass', detail);
    else if (Math.abs(drift) <= 0.25) add('audio/video', 'warn', detail);
    else add('audio/video', 'fail', `${detail}: traccia audio disallineata`);
  }

  // --- loudness ------------------------------------------------------------
  if (skipLoudness) {
    add('loudness', 'warn', 'misura saltata (--skip-loudness)');
  } else if (!audio || frames === 0) {
    add('loudness', 'warn', 'nessuna traccia audio da misurare');
  } else if (Number.isFinite(duration) && duration < 5) {
    // Integrated loudness needs a few seconds of audio: on a 6-frame spot check
    // the number is meaningless, so do not warn about the target.
    add('loudness', 'warn', `clip di ${duration.toFixed(1)} s: misura LUFS non significativa (servono almeno 5 s)`);
  } else {
    const loudness = measureLoudness(file);
    if (loudness.error) {
      add('loudness', 'warn', `misura non riuscita: ${loudness.error}`);
    } else {
      const { integratedLufs, loudnessRange, truePeakDbfs } = loudness;
      info.integratedLufs = integratedLufs;
      info.loudnessRange = loudnessRange;
      info.truePeakDbfs = truePeakDbfs;
      if (integratedLufs === null) {
        add('loudness', 'warn', 'LUFS integrato non rilevato');
      } else {
        const off = integratedLufs - lufsTarget;
        const detail = `${integratedLufs.toFixed(1)} LUFS${Number.isFinite(loudnessRange) ? ` (LRA ${loudnessRange.toFixed(1)} LU)` : ''} · target ${lufsTarget}±${lufsTolerance}`;
        const acceptable = Math.abs(off) <= lufsTolerance;
        add('loudness', acceptable ? 'pass' : strict ? 'fail' : 'warn', acceptable ? detail : `${detail} — scarto ${off > 0 ? '+' : ''}${off.toFixed(1)} LU`);
      }
      if (truePeakDbfs !== null) {
        if (truePeakDbfs > -0.1) add('true peak', 'fail', `${truePeakDbfs.toFixed(1)} dBFS: il file clippa`);
        else if (truePeakDbfs > -1) add('true peak', 'warn', `${truePeakDbfs.toFixed(1)} dBFS: vicino al clipping (consigliato ≤ -1 dBFS)`);
        else add('true peak', 'pass', `${truePeakDbfs.toFixed(1)} dBFS`);
      }
    }
  }

  return done();
}

/**
 * Look for holes in the audio timeline at the joins of a chunked render.
 *
 * The audio is now one track for the whole timeline, so a join must not show a gap.
 * This reads the audio packets around each join and reports the largest gap compared
 * with the normal packet spacing (about 21 ms for AAC 48 kHz).
 *
 * Returns { ok, seams: [{ time, maxGapMs, packets }], errors, warnings }.
 */
export function verifyAudioSeams(file, boundaries) {
  // A gap over 5 ms is worth a warning; over 15 ms is a hole that drifts the lipsync.
  const warnMs = 5;
  const failMs = 15;
  const seams = [];
  const errors = [];
  const warnings = [];
  const done = () => ({ ok: errors.length === 0, seams, errors, warnings });

  const ffprobe = resolveFfprobe();
  if (!ffprobe) {
    warnings.push('ffprobe non trovato: giunture audio non verificate');
    return done();
  }
  if (!Array.isArray(boundaries) || !boundaries.length) return done();

  for (const boundary of boundaries) {
    const from = Math.max(0, boundary - 0.5).toFixed(3);
    const to = (boundary + 0.5).toFixed(3);
    const result = spawnSync(
      ffprobe,
      [
        '-v', 'error',
        '-select_streams', 'a:0',
        '-show_entries', 'packet=pts_time,duration_time',
        '-read_intervals', `${from}%${to}`,
        '-print_format', 'json',
        file,
      ],
      { encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024, timeout: 5 * 60 * 1000 },
    );
    if (result.status !== 0) {
      warnings.push(`giuntura ${boundary.toFixed(2)} s: lettura non riuscita (${(result.stderr || '').trim() || `exit ${result.status}`})`);
      continue;
    }
    let packets = [];
    try {
      packets = JSON.parse(result.stdout || '{}').packets || [];
    } catch {
      packets = [];
    }
    const starts = packets
      .map((packet) => ({ start: Number(packet.pts_time), duration: Number(packet.duration_time) }))
      .filter((packet) => Number.isFinite(packet.start))
      .sort((a, b) => a.start - b.start);
    if (starts.length < 3) {
      warnings.push(`giuntura ${boundary.toFixed(2)} s: pacchetti audio insufficienti per il controllo`);
      continue;
    }
    // A hole = a step longer than the previous packet's duration. Contiguous AAC
    // gives ~0 ms; one missing frame gives ~21 ms (1024 samples at 48 kHz).
    let gapMs = 0;
    for (let i = 1; i < starts.length; i += 1) {
      const previous = starts[i - 1];
      const step = starts[i].start - previous.start;
      const duration = Number.isFinite(previous.duration) && previous.duration > 0 ? previous.duration : step;
      gapMs = Math.max(gapMs, (step - duration) * 1000);
    }
    const rounded = Number(Math.max(0, gapMs).toFixed(1));
    seams.push({ time: Number(boundary.toFixed(3)), maxGapMs: rounded, packets: starts.length });
    const where = `giuntura ${boundary.toFixed(2)} s`;
    if (rounded > failMs) errors.push(`${where}: buco audio di ${rounded} ms`);
    else if (rounded > warnMs) warnings.push(`${where}: buco audio di ${rounded} ms`);
  }

  return done();
}

const MARK = { pass: '[ok]  ', warn: '[warn]', fail: '[FAIL]' };

/** Human-readable QC block for the console. */
/**
 * Loudness target and tolerance from --lufs-target and --lufs-tolerance. The render and
 * the social export read them the same way, and a bad number stops both here.
 */
export function lufsOptions() {
  const targetRaw = argValue('lufs-target', '-14');
  const toleranceRaw = argValue('lufs-tolerance', '1.5');
  const lufsTarget = Number(targetRaw);
  const lufsTolerance = Number(toleranceRaw);
  if (!Number.isFinite(lufsTarget) || !Number.isFinite(lufsTolerance) || lufsTolerance < 0) {
    console.error(`--lufs-target e --lufs-tolerance devono essere numeri (ricevuto "${targetRaw}"/"${toleranceRaw}")`);
    process.exit(1);
  }
  return { lufsTarget, lufsTolerance };
}

export function formatQcReport(result) {
  const { checks, info } = result;
  const lines = [];
  const head = [`QC ${info.file}`, info.size ? formatBytes(info.size) : null, info.bitrate ? `${(info.bitrate / 1e6).toFixed(1)} Mbps` : null]
    .filter(Boolean)
    .join(' · ');
  lines.push(head);
  for (const check of checks) lines.push(`  ${MARK[check.status]} ${check.name}: ${check.detail}`);
  return lines.join('\n');
}
