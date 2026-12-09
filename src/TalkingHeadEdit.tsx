import React from 'react';
import { AbsoluteFill, Audio, OffthreadVideo, interpolate, staticFile, useCurrentFrame, useVideoConfig } from 'remotion';
import { ReelCaptions } from './ReelCaptions';
import { captionAnchorY, smoothedFaceAt, zoomScaleAt } from './talking-head-motion';
import { BrollAudio, BrollLayer, pipProgressAt, splitProgressAt } from './BrollLayer';
import { FONT_FACE_CSS } from './talking-head-fonts';
import type { TalkingHeadEditProps } from './talking-head-types';

export const TalkingHeadEdit: React.FC<TalkingHeadEditProps> = ({
  footageSrc,
  captions,
  zoomPlan,
  faceTrack,
  brollPlan,
  music,
  format = 'vertical',
  transparentBase,
}) => {
  const frame = useCurrentFrame();
  const { fps, height, width, durationInFrames } = useVideoConfig();
  const second = frame / fps;
  const horizontal = format === 'horizontal';

  // Smoothed (not raw) face: keeps both the zoom origin and the chin-anchored captions
  // calm against per-sample tracker jitter.
  const face = smoothedFaceAt(faceTrack, second);
  const scale = zoomScaleAt(zoomPlan?.beats, second);

  // SPLIT b-roll: the footage slides down and shrinks into the bottom half while the
  // mock window (drawn by BrollLayer) occupies the top. split=0 → normal layout.
  // In horizontal the b-roll lives in a right-side panel; the vertical split/pip
  // footage transforms would shrink and offset the speaker for no reason.
  const split = horizontal ? 0 : splitProgressAt(brollPlan, frame, fps);
  // PIP b-roll: the footage shrinks into a small rounded card bottom-right, raised
  // above the dark canvas that BrollLayer draws behind it.
  const pip = horizontal ? 0 : pipProgressAt(brollPlan, frame, fps);

  const chinCaptionY = captionAnchorY(face, scale);
  // During split/pip the chin moves with the footage transform, so the anchor formula no
  // longer matches the screen: pin captions to the seam (split, reference template) or
  // just above the mini-card (pip), blending smoothly with each ramp.
  const trackedCaptionY = chinCaptionY * (1 - split - pip) + 0.475 * split + 0.56 * pip;
  // Horizontal: keep captions in the lower third even if a tracker sample spikes near
  // the bottom edge (chinY can reach 0.99 on a bad frame). The b-roll panel lives in the
  // upper right, so a stable lower-third baseline is all we need.
  const captionY = horizontal ? Math.min(Math.max(trackedCaptionY, 0.68), 0.88) : trackedCaptionY;
  // Music bed: gentle 2.5s fade-in and 5s fade-out so it never cuts abruptly.
  const musicVolume = music
    ? interpolate(
        frame,
        [0, 75, durationInFrames - 150, durationInFrames],
        [0, music.volume ?? 0.28, music.volume ?? 0.28, 0],
        { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' },
      )
    : 0;

  return (
    <AbsoluteFill style={{ background: transparentBase ? 'transparent' : '#000000', overflow: 'hidden' }}>
      <style>{FONT_FACE_CSS}</style>
      {transparentBase ? null : (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: pip > 0 ? 10 : undefined,
            scale: String(1 - split * 0.32 - pip * 0.62),
            translate: `${pip * 0.30 * width}px ${split * 0.26 * height + pip * 0.30 * height}px`,
            borderRadius: pip * 44,
            overflow: 'hidden',
            boxShadow: pip > 0 ? `0 ${18 * pip}px ${54 * pip}px rgba(0,0,0,0.55)` : undefined,
          }}
        >
          <OffthreadVideo
            src={staticFile(footageSrc)}
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              transform: `scale(${scale})`,
              transformOrigin: `${face.cx * 100}% ${face.cy * 100}%`,
            }}
          />
        </div>
      )}
      <BrollLayer plan={brollPlan} captionY={captionY} horizontal={horizontal} />
      {music && !transparentBase ? <Audio src={staticFile(music.src)} volume={musicVolume} /> : null}
      <BrollAudio plan={brollPlan} />
      {transparentBase ? null : (
        <div style={{ position: 'absolute', inset: 0, zIndex: 30 }}>
          <ReelCaptions captions={captions} vertical={!horizontal} chinY={captionY} simpleStyle />
        </div>
      )}
    </AbsoluteFill>
  );
};

export type { TalkingHeadEditProps } from './talking-head-types';
