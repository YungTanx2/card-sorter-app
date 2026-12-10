/**
 * End-to-end check of the template recognizer on a labelled corpus of real rig captures, through
 * the PRODUCTION scan path (goals.ts scanGoalCard): recognizer choice, template prewarm, the
 * per-game settings merge, the OCR peer and the confidence gate, exactly as a live run does it.
 *
 * Corpus: a directory of capture JPEGs named <sampleId>.jpg (the cropped upload, as the server
 * receives it) plus truth.json: { "<sampleId>": { "name": "<base name>", "productId": <id|null> } }
 * — productId null means "name known, printing not judged", scored on the name only.
 *
 * Run against a SCRATCH database, never the real one (it creates a goal and a dry run):
 *   DATABASE_PATH=<copy.db> npx ts-node scripts/template-corpus-check.ts <corpusDir> [groupId]
 *
 * Reference result (2026-12-09, Zeta dry run 21fedaeb, 114 frames): see the PR / project memory.
 */
import fs from 'fs';
import path from 'path';
import { createGoal, createGoalSession, prepareGoalRun, scanGoalCard } from '../src/goals';
import { getSettings } from '../src/settings';

const base = (s: string) => s.replace(/\s*\([^)]*\)\s*$/, '').trim();

async function main() {
  const [dir, group] = process.argv.slice(2);
  if (!dir) throw new Error('usage: template-corpus-check.ts <corpusDir> [groupId]');
  const groupId = Number(group ?? 24836);
  const truth: Record<string, { name: string; productId: number | null }> = JSON.parse(fs.readFileSync(path.join(dir, 'truth.json'), 'utf8'));

  const s = getSettings(1);
  console.log(`Magic settings: recognizer=${s.recognizer} templateMinScore=${s.templateMinScore} templateMinGap=${s.templateMinGap}`);

  const goal = await createGoal({
    name: 'template corpus check', gameId: 1, gameName: 'Magic: The Gathering', setIds: [groupId], variant: 'Normal',
    targetCopies: 99, excludedRarities: [], binderRows: 3, binderCols: 3,
  });
  await prepareGoalRun(goal.id);
  const run = createGoalSession(goal.id, true);

  let n = 0, accepted = 0, acceptedWrong = 0, top1 = 0, ms = 0;
  const wrong: string[] = [];
  for (const id of Object.keys(truth).sort((a, b) => Number(a) - Number(b))) {
    const f = path.join(dir, `${id}.jpg`);
    if (!fs.existsSync(f)) continue;
    const t = truth[id];
    const t0 = Date.now();
    const r = await scanGoalCard(run.id, fs.readFileSync(f));
    ms += Date.now() - t0;
    n++;
    const c = r.card;
    const right = t.productId != null ? c.productId === t.productId : (c.name != null && base(c.name) === t.name);
    if (right) top1++;
    if (r.outcome === 'needed') {
      accepted++;
      if (!right) { acceptedWrong++; wrong.push(`${id}: accepted ${c.name}, truth ${t.name} ${t.productId ?? ''}`); }
    }
  }
  console.log(`frames ${n}  top-1 right ${top1}  accepted ${accepted}  WRONG accepts ${acceptedWrong}  mean ${(ms / n).toFixed(0)} ms/scan`);
  for (const w of wrong) console.log('  ' + w);
  process.exit(acceptedWrong > 0 ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(2); });
