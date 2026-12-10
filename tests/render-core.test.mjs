// The retry rule and the readable-file check of the preflight. No render, no browser:
// the step that fails is a stub and the files are a few bytes in a temp folder.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isTransientRenderError, readBlockedReason, withRenderRetry } from '../scripts/render-core.mjs';

/** The error Remotion reports when the browser loses the footage stream. */
const transient = () => new Error('Downloading http://localhost/composited.mp4 failed: server sent no data for 20 seconds');

/** Runs `fn` with console.error silenced, so a retried stub does not look like a failure. */
const silently = async (fn) => {
  const original = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = original;
  }
};

describe('isTransientRenderError', () => {
  test('la lettura del footage interrotta è passeggera', () => {
    assert.equal(isTransientRenderError(transient()), true);
    assert.equal(isTransientRenderError(new Error('delayRender() was called but not cleared after 30000ms')), true);
  });

  test('gli errori di rete sono passeggeri', () => {
    for (const text of ['socket hang up', 'read ECONNRESET', 'connect ECONNREFUSED 127.0.0.1:3000', 'connect ETIMEDOUT', 'getaddrinfo EAI_AGAIN example.invalid']) {
      assert.equal(isTransientRenderError(new Error(text)), true, text);
    }
  });

  test('un errore dei contenuti non è passeggero', () => {
    assert.equal(isTransientRenderError(new Error('La parte 1 non è valida: 12 frame invece di 10')), false);
    assert.equal(isTransientRenderError(new Error('File mancante: public/audio/musica.mp3')), false);
    assert.equal(isTransientRenderError('il piano b-roll non ha segmenti'), false);
  });
});

describe('withRenderRetry', () => {
  let dir;
  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'retry-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test('riprova un errore passeggero e restituisce il risultato', async () => {
    let calls = 0;
    const result = await silently(() =>
      withRenderRetry(
        'parte 1',
        () => {
          calls += 1;
          if (calls === 1) throw transient();
          return 'ok';
        },
        { retries: 1, delayMs: 0 },
      ),
    );
    assert.equal(result, 'ok');
    assert.equal(calls, 2);
  });

  test('cancella il file parziale prima di riprovare', async () => {
    const partial = path.join(dir, 'part-01.mp4');
    let calls = 0;
    const result = await silently(() =>
      withRenderRetry(
        'parte 1',
        () => {
          calls += 1;
          if (calls === 1) {
            writeFileSync(partial, 'parziale');
            throw transient();
          }
          return 'ok';
        },
        { outputLocation: partial, retries: 1, delayMs: 0 },
      ),
    );
    assert.equal(result, 'ok');
    assert.equal(existsSync(partial), false);
  });

  test('si ferma dopo i tentativi concessi', async () => {
    let calls = 0;
    await assert.rejects(
      () =>
        silently(() =>
          withRenderRetry(
            'parte 1',
            () => {
              calls += 1;
              throw transient();
            },
            { retries: 2, delayMs: 0 },
          ),
        ),
      /server sent no data/,
    );
    assert.equal(calls, 3);
  });

  test('senza opzioni usa i due tentativi del flag di default', async () => {
    let calls = 0;
    await assert.rejects(
      () =>
        silently(() =>
          withRenderRetry(
            'audio',
            () => {
              calls += 1;
              throw transient();
            },
            { delayMs: 0 },
          ),
        ),
      /server sent no data/,
    );
    assert.equal(calls, 3);
  });

  test('--render-retries=0 fa un tentativo solo', async () => {
    let calls = 0;
    await assert.rejects(
      () =>
        silently(() =>
          withRenderRetry(
            'audio',
            () => {
              calls += 1;
              throw transient();
            },
            { retries: 0 },
          ),
        ),
      /server sent no data/,
    );
    assert.equal(calls, 1);
  });

  test('un errore permanente non viene riprovato', async () => {
    let calls = 0;
    await assert.rejects(
      () =>
        silently(() =>
          withRenderRetry(
            'parte 1',
            () => {
              calls += 1;
              throw new Error('La parte 1 non è valida: 12 frame invece di 10');
            },
            { retries: 2, delayMs: 0 },
          ),
        ),
      /non è valida/,
    );
    assert.equal(calls, 1);
  });
});

describe('readBlockedReason', () => {
  let dir;
  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'preflight-'));
    await writeFile(path.join(dir, 'footage.mp4'), 'x');
    await writeFile(path.join(dir, 'musica.mp3'), '');
    await mkdir(path.join(dir, 'cartella'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test('un file leggibile non ha problemi', () => {
    assert.equal(readBlockedReason(path.join(dir, 'footage.mp4')), null);
  });

  test('un file vuoto si segnala', () => {
    assert.equal(readBlockedReason(path.join(dir, 'musica.mp3')), 'file vuoto (0 byte)');
  });

  test('una cartella non è un file', () => {
    assert.equal(readBlockedReason(path.join(dir, 'cartella')), 'non è un file');
  });

  test('un file che non esiste si segnala', () => {
    assert.equal(readBlockedReason(path.join(dir, 'manca.mp4')), 'file non trovato');
  });

  test('un percorso che il sistema rifiuta si segnala come non leggibile', () => {
    assert.match(readBlockedReason(path.join(dir, 'bad\0name.mp4')), /^non leggibile \(/);
  });

  test('un file senza permesso di lettura si segnala', async (t) => {
    const file = path.join(dir, 'bloccato.mp4');
    await writeFile(file, 'x');
    await chmod(file, 0o000);
    const reason = readBlockedReason(file);
    await chmod(file, 0o644);
    if (reason === null) {
      t.skip('chmod non toglie la lettura su Windows');
      return;
    }
    assert.match(reason, /^non leggibile \(/);
  });
});
