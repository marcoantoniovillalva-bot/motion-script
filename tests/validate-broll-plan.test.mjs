// Static checks of a b-roll plan against a public/ folder. No render, no browser: the
// asset files are one byte each, created in a temp folder.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validateBrollPlan } from '../scripts/render-core.mjs';

const FIXTURES = path.join(import.meta.dirname, 'fixtures');
const ASSETS = ['fixtures/team.jpg', 'fixtures/logo-a.svg', 'fixtures/logo-b.svg'];

describe('validateBrollPlan', () => {
  let publicDir;
  let plan;

  before(async () => {
    publicDir = await mkdtemp(path.join(os.tmpdir(), 'broll-plan-'));
    await mkdir(path.join(publicDir, 'fixtures'), { recursive: true });
    for (const file of ASSETS) await writeFile(path.join(publicDir, file), 'x');
    plan = JSON.parse(await readFile(path.join(FIXTURES, 'broll-plan.json'), 'utf-8'));
  });

  after(async () => {
    await rm(publicDir, { recursive: true, force: true });
  });

  /** A copy of the valid fixture, changed by `change`. */
  const variant = (change) => {
    const copy = structuredClone(plan);
    change(copy);
    return copy;
  };
  const check = (value) => validateBrollPlan(value, publicDir);

  test('il piano di esempio è valido e non ha né errori né warning', () => {
    assert.deepEqual(check(plan), { errors: [], warnings: [] });
  });

  test('un piano che non è un oggetto è un errore', () => {
    assert.deepEqual(check(null).errors, ['plan is not an object']);
  });

  test('segments deve essere un array', () => {
    assert.deepEqual(check({ segments: 'nope' }).errors, ['plan.segments is not an array']);
  });

  test('un piano vuoto renderizza pulito, con un warning', () => {
    const result = check({ segments: [] });
    assert.deepEqual(result.errors, []);
    assert.match(result.warnings[0], /no segments/);
  });

  test('un segmento che non è un oggetto è un errore', () => {
    assert.deepEqual(check({ segments: [null] }).errors, ['segments[0]: not an object']);
  });

  test('start e end devono essere numeri', () => {
    const result = check(variant((p) => { p.segments[0].start = 'zero'; }));
    assert.match(result.errors[0], /start\/end must be numbers/);
  });

  test('end deve venire dopo start', () => {
    const result = check(variant((p) => { p.segments[0].end = 0.5; }));
    assert.match(result.errors[0], /end \(0.5\) must be greater than start \(0.5\)/);
  });

  test('start negativo è un errore', () => {
    const result = check(variant((p) => { p.segments[0].start = -1; }));
    assert.match(result.errors[0], /start \(-1\) is negative/);
  });

  test('due segmenti sovrapposti danno un warning, non un errore', () => {
    const result = check(variant((p) => { p.segments[1].start = 2; }));
    assert.deepEqual(result.errors, []);
    assert.match(result.warnings[0], /starts at 2.00s while the previous segment still runs to 2.50s/);
  });

  test('un template sconosciuto è un errore', () => {
    const result = check(variant((p) => { p.segments[0].template = 'fullscreen'; }));
    assert.match(result.errors[0], /unknown template "fullscreen"/);
  });

  test('senza template vale card', () => {
    const result = check(variant((p) => { delete p.segments[0].template; }));
    assert.deepEqual(result.errors, []);
  });

  test('un segmento senza asset è un errore', () => {
    const result = check(variant((p) => { delete p.segments[0].asset; }));
    assert.deepEqual(result.errors, ['segments[0]: missing asset']);
  });

  test('un asset.kind sconosciuto è un errore', () => {
    const result = check(variant((p) => { p.segments[0].asset.kind = 'gif'; }));
    assert.match(result.errors[0], /unknown asset.kind "gif"/);
  });

  test('una mockui con variant sconosciuta è un errore', () => {
    const result = check(variant((p) => { p.segments[2].asset.variant = 'kanban'; }));
    assert.match(result.errors[0], /unknown mockui variant "kanban"/);
  });

  test('una mockui senza items dà un warning', () => {
    const result = check(variant((p) => { delete p.segments[2].asset.items; }));
    assert.deepEqual(result.errors, []);
    assert.match(result.warnings[0], /has no items/);
  });

  test('un file che manca in public/ è un errore, elencato una volta sola', () => {
    const result = check(variant((p) => {
      p.segments[1].asset.src = 'fixtures/missing.jpg';
      p.segments[3].asset.srcs = ['fixtures/missing.jpg'];
    }));
    const missing = result.errors.filter((error) => error.includes('fixtures/missing.jpg'));
    assert.equal(missing.length, 1);
    // The message names the first segment that asked for it.
    assert.equal(missing[0], 'segments[1]: file not found in public/: fixtures/missing.jpg');
  });

  test('un file da 0 byte è un errore', async () => {
    await writeFile(path.join(publicDir, 'fixtures/empty.jpg'), '');
    const result = check(variant((p) => { p.segments[1].asset.src = 'fixtures/empty.jpg'; }));
    assert.match(result.errors[0], /"fixtures\/empty.jpg" is empty \(0 bytes\)/);
  });

  test('logos ha bisogno di una lista srcs non vuota', () => {
    const result = check(variant((p) => { p.segments[3].asset.srcs = []; }));
    assert.match(result.errors[0], /logos needs a non-empty "srcs" array/);
  });

  test('stat senza value è un errore, senza label è un warning', () => {
    const noValue = check(variant((p) => { delete p.segments[0].asset.value; }));
    assert.deepEqual(noValue.errors, ['segments[0]: stat needs a "value"']);
    const noLabel = check(variant((p) => { delete p.segments[0].asset.label; }));
    assert.deepEqual(noLabel.errors, []);
    assert.match(noLabel.warnings[0], /stat has no "label"/);
  });

  test('list con items vuoti è un errore', () => {
    const result = check(variant((p) => {
      p.segments[2].asset = { kind: 'list', items: [] };
    }));
    assert.deepEqual(result.errors, ['segments[2]: list needs a non-empty "items" array']);
  });

  test('text senza testo è un errore', () => {
    const result = check(variant((p) => {
      p.segments[2].asset = { kind: 'text' };
    }));
    assert.deepEqual(result.errors, ['segments[2]: text needs a "text"']);
  });
});
