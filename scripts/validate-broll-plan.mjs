// Standalone b-roll plan checker — the same validation render-edit.mjs runs before
// bundling, exposed so a plan can be verified (or repaired) without a render.
//
// Usage:
//   node scripts/validate-broll-plan.mjs --plan=raw-edits/<slug>/broll-plan.json [--json] [--strict]
//
// Exit code 0 = usable, 1 = errors (or warnings with --strict).

import { readFile } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { argValue, hasFlag } from './cli-utils.mjs';
import { validateBrollPlan } from './render-core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const planPath = argValue('plan');
if (!planPath) {
  console.error('Uso: node scripts/validate-broll-plan.mjs --plan=raw-edits/<slug>/broll-plan.json [--json] [--strict]');
  process.exit(1);
}

const absolutePlan = path.resolve(rootDir, planPath);
const plan = JSON.parse(await readFile(absolutePlan, 'utf-8'));
const { errors, warnings } = validateBrollPlan(plan, path.join(rootDir, 'public'));

const segments = Array.isArray(plan.segments) ? plan.segments : [];
const covered = segments.reduce((total, seg) => total + Math.max(0, Number(seg.end) - Number(seg.start) || 0), 0);

if (hasFlag('json')) {
  console.log(JSON.stringify({ plan: absolutePlan, segments: segments.length, errors, warnings }, null, 2));
} else {
  console.log(`Piano: ${absolutePlan}`);
  console.log(`  ${segments.length} segmenti · ${covered.toFixed(1)}s di b-roll`);
  if (warnings.length) {
    console.log(`\n${warnings.length} warning:`);
    for (const warning of warnings) console.log(`  - ${warning}`);
  }
  if (errors.length) {
    console.log(`\n${errors.length} errori:`);
    for (const error of errors) console.log(`  - ${error}`);
  }
  if (!errors.length && !warnings.length) console.log('\nNessun problema trovato.');
}

process.exit(errors.length || (hasFlag('strict') && warnings.length) ? 1 : 0);
