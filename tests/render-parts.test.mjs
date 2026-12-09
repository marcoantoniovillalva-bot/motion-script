// Rules for reusing a rendered part. No render, no browser: the file is a few bytes of
// text and ffprobe is replaced by a stub, so the tests only exercise the decisions.
//
//   node --test tests/

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SIDECAR_VERSION,
  checkPartInfo,
  readPartSidecar,
  sha256File,
  sidecarPath,
  verifyPartFile,
  writePartSidecar,
} from '../scripts/render-parts.mjs';

const FPS = 30;

/** What ffprobe reports for a good part. */
const fakeInfo = (overrides = {}) => ({
  video: { codec_type: 'video', codec_name: 'h264' },
  audio: null,
  width: 1080,
  height: 1920,
  frames: 10,
  durationSeconds: 0.333,
  ...overrides,
});

describe('checkPartInfo', () => {
  test('una parte che corrisponde non ha problemi', () => {
    assert.deepEqual(checkPartInfo(fakeInfo(), { frames: 10, durationSeconds: 10 / FPS, width: 1080, height: 1920 }), []);
  });

  test('un file senza traccia video non è una parte', () => {
    assert.deepEqual(checkPartInfo(fakeInfo({ video: null }), { frames: 10, durationSeconds: 0.333 }), ['nessuna traccia video']);
  });

  test('segnala larghezza e altezza sbagliate', () => {
    const problems = checkPartInfo(fakeInfo({ width: 1920, height: 1080 }), { width: 1080, height: 1920 });
    assert.equal(problems.length, 2);
    assert.match(problems[0], /larghezza 1920 invece di 1080/);
    assert.match(problems[1], /altezza 1080 invece di 1920/);
  });

  test('accetta un frame di scarto e rifiuta due', () => {
    const one = checkPartInfo(fakeInfo({ frames: 11 }), { frames: 10 });
    assert.deepEqual(one, []);
    const two = checkPartInfo(fakeInfo({ frames: 12 }), { frames: 10 });
    assert.match(two[0], /12 frame invece di 10/);
  });

  test('un numero di frame illeggibile è un problema quando i frame sono attesi', () => {
    assert.match(checkPartInfo(fakeInfo({ frames: null }), { frames: 10 })[0], /\? frame invece di 10/);
    assert.deepEqual(checkPartInfo(fakeInfo({ frames: null }), {}), []);
  });

  test('la durata ha 250 ms di tolleranza', () => {
    assert.deepEqual(checkPartInfo(fakeInfo({ durationSeconds: 0.55 }), { durationSeconds: 0.333 }), []);
    assert.match(checkPartInfo(fakeInfo({ durationSeconds: 0.6 }), { durationSeconds: 0.333 })[0], /durata 0.6 s invece di 0.33 s/);
  });
});

describe('verifyPartFile', () => {
  let dir;
  let counter = 0;

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'render-parts-'));
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const expected = { inputHash: 'hash-1', frames: 10, durationSeconds: 10 / FPS, width: 1080, height: 1920 };

  /** A part file plus the sidecar a finished render would write next to it. */
  async function makePart({ bytes = 'some video bytes', sidecar = {} } = {}) {
    counter += 1;
    const part = path.join(dir, `part-${counter}.mp4`);
    await writeFile(part, bytes);
    const size = statSync(part).size;
    const written = {
      version: SIDECAR_VERSION,
      range: [0, 9],
      frames: 10,
      durationSeconds: 0.333,
      width: 1080,
      height: 1920,
      size,
      inputHash: expected.inputHash,
      contentHash: await sha256File(part),
      renderedAt: '2026-12-09T00:00:00.000Z',
      ...sidecar,
    };
    writePartSidecar(part, written);
    return { part, size, sidecar: written };
  }

  const verify = (part, info = fakeInfo()) => verifyPartFile(part, { ...expected, readInfo: () => info });

  test('accetta una parte firmata con gli stessi input', async () => {
    const { part } = await makePart();
    const info = fakeInfo();
    const result = await verifyPartFile(part, { ...expected, readInfo: () => info });
    assert.equal(result.ok, true);
    assert.equal(result.info, info);
  });

  test('rifiuta un file che non esiste', async () => {
    const result = await verify(path.join(dir, 'manca.mp4'));
    assert.deepEqual(result, { ok: false, reason: 'file non trovato' });
  });

  test('rifiuta un file vuoto', async () => {
    const { part } = await makePart({ bytes: '' });
    assert.equal((await verify(part)).reason, 'file vuoto');
  });

  test('rifiuta una parte senza sidecar', async () => {
    const { part } = await makePart();
    await rm(sidecarPath(part));
    assert.match((await verify(part)).reason, /nessun sidecar/);
  });

  test('rifiuta un sidecar di una versione precedente', async () => {
    const { part } = await makePart({ sidecar: { version: SIDECAR_VERSION - 1 } });
    assert.match((await verify(part)).reason, /versione precedente/);
  });

  test('rifiuta un sidecar illeggibile come se non ci fosse', async () => {
    const { part } = await makePart();
    await writeFile(sidecarPath(part), '{ non json');
    assert.equal(readPartSidecar(part), null);
    assert.match((await verify(part)).reason, /nessun sidecar/);
  });

  test('rifiuta quando gli input sono cambiati', async () => {
    const { part } = await makePart({ sidecar: { inputHash: 'other-hash' } });
    assert.match((await verify(part)).reason, /gli input di questa parte sono cambiati/);
  });

  test('rifiuta una dimensione diversa da quella del sidecar', async () => {
    const { part, size } = await makePart({ sidecar: { size: 1 } });
    assert.match((await verify(part)).reason, new RegExp(`${size} byte, il sidecar dice 1`));
  });

  test('rifiuta un file con gli stessi byte di dimensione ma contenuto diverso', async () => {
    const { part } = await makePart({ bytes: 'aaaaaaaaaaaaaaaa' });
    await writeFile(part, 'bbbbbbbbbbbbbbbb');
    assert.equal(statSync(part).size, 16);
    assert.match((await verify(part)).reason, /il contenuto del file non è quello descritto dal sidecar/);
  });

  test('rifiuta un frame count sbagliato', async () => {
    const { part } = await makePart();
    assert.match((await verify(part, fakeInfo({ frames: 7 }))).reason, /7 frame invece di 10/);
  });

  test('rifiuta una risoluzione sbagliata', async () => {
    const { part } = await makePart();
    assert.match((await verify(part, fakeInfo({ width: 1920 }))).reason, /larghezza 1920 invece di 1080/);
  });

  test('rifiuta una durata fuori tolleranza', async () => {
    const { part } = await makePart();
    assert.match((await verify(part, fakeInfo({ durationSeconds: 0.9 }))).reason, /durata 0.9 s invece di 0.33 s/);
  });

  test('rifiuta un file che ffprobe non riesce a leggere', async () => {
    const { part } = await makePart();
    const result = await verifyPartFile(part, {
      ...expected,
      readInfo: () => {
        throw new Error('moov atom not found');
      },
    });
    assert.match(result.reason, /ffprobe non riesce a leggerla \(moov atom not found\)/);
  });

  test("l'esempio in tests/fixtures descrive tutti i campi che --resume legge", async () => {
    const example = JSON.parse(await readFile(path.join(import.meta.dirname, 'fixtures', 'part-sidecar.example.json'), 'utf-8'));
    assert.equal(example.version, SIDECAR_VERSION);
    for (const key of ['version', 'range', 'frames', 'durationSeconds', 'width', 'height', 'size', 'inputHash', 'contentHash']) {
      assert.ok(key in example, `manca ${key}`);
    }
  });
});
