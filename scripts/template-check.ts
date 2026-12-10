/**
 * Offline assertions for the template recognizer (src/template.ts) and the recognizer/gate pairing
 * (src/recognize.ts). No camera, no network, no CLIP: synthetic "cards" are generated with sharp.
 * Imports open the database, so point it at a throwaway file:
 *
 *   DATABASE_PATH=<scratch.db> npx ts-node scripts/template-check.ts
 */
import sharp from 'sharp';
import { rankByTemplate, referenceTemplate } from '../src/template';
import { gateFor } from '../src/recognize';
import { getSettings } from '../src/settings';
import { AppSettings } from '../src/types';

let passed = 0, failed = 0;
function ok(cond: boolean, msg: string) {
  if (cond) { passed++; console.log(`  ok    ${msg}`); } else { failed++; console.log(`  FAIL  ${msg}`); }
}

/** A 252x352 cream card with a few dark blocks placed by `seed` — enough structure to tell apart. */
async function card(seed: number, inverted = false): Promise<Buffer> {
  const blocks: sharp.OverlayOptions[] = [];
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  for (let i = 0; i < 7; i++) {
    const w = 30 + Math.floor(rnd() * 90), h = 20 + Math.floor(rnd() * 90);
    blocks.push({
      input: await sharp({ create: { width: w, height: h, channels: 3, background: { r: 20, g: 20, b: 20 } } }).png().toBuffer(),
      left: Math.floor(rnd() * (252 - w)), top: Math.floor(rnd() * (352 - h)),
    });
  }
  let img = sharp({ create: { width: 252, height: 352, channels: 3, background: { r: 235, g: 228, b: 210 } } }).composite(blocks);
  if (inverted) img = sharp(await img.png().toBuffer()).negate({ alpha: false });
  return img.png().toBuffer();
}

/** The card placed on a light platform, off-centre, inside a portrait capture like the rig's. */
async function capture(cardImg: Buffer, dx: number, scale: number): Promise<Buffer> {
  const w = Math.round(330 * scale), h = Math.round(w * 352 / 252);
  const c = await sharp(cardImg).resize(w, h, { fit: 'fill' }).toBuffer();
  return sharp({ create: { width: 444, height: 640, channels: 3, background: { r: 200, g: 196, b: 190 } } })
    .composite([{ input: c, left: Math.round((444 - w) / 2 + dx), top: 40 }]).jpeg({ quality: 80 }).toBuffer();
}

async function main() {
  console.log('template matching');
  const seeds = [3, 17, 29, 41, 58, 77, 91, 123];
  const refs = [];
  for (const sd of seeds) refs.push({ productId: sd, t: await referenceTemplate(await card(sd)) });
  // A black printing of seed 3: the same layout, inverted. Must be its own candidate, not seed 3.
  refs.push({ productId: 1003, t: await referenceTemplate(await card(3, true)) });

  let right = 0;
  for (const sd of seeds) {
    for (const [dx, scale] of [[-30, 1.0], [0, 0.92], [25, 1.05]] as const) {
      const ranked = await rankByTemplate(await capture(await card(sd), dx, scale), refs);
      if (ranked[0].productId === sd) right++;
    }
  }
  ok(right === seeds.length * 3, `finds the right card at every offset and size (${right}/${seeds.length * 3})`);

  const white = await rankByTemplate(await capture(await card(3), 0, 1), refs);
  const black = await rankByTemplate(await capture(await card(3, true), 0, 1), refs);
  ok(white[0].productId === 3, 'a white printing matches the white reference');
  ok(black[0].productId === 1003, 'a black printing matches the black reference, not its white twin');
  // Not "anti-correlates": the score is the BEST over every placement and size, and some shifted
  // window of an inverted layout always fits a little. What routing needs is a clear lead.
  const whiteVsBlack = white.find((m) => m.productId === 1003)?.score ?? -1;
  ok(white[0].score - whiteVsBlack >= 0.2,
    `the right printing leads its inverted twin by a wide margin (${white[0].score.toFixed(3)} vs ${whiteVsBlack.toFixed(3)})`);
  ok(white[0].score > 0.5 && white[0].score <= 1.0001, `a clean match scores high on the correlation scale (${white[0].score.toFixed(3)})`);

  const ranked = await rankByTemplate(await capture(await card(17), 0, 1), refs);
  ok(ranked.every((m, i) => i === 0 || ranked[i - 1].score >= m.score), 'ranking is sorted best first');
  ok((await rankByTemplate(await capture(await card(17), 0, 1), [])).length === 0, 'no references → empty ranking, never a guess');

  console.log('recognizer / gate pairing');
  const base = getSettings();
  const clip: AppSettings = { ...base, recognizer: 'clip', minScore: 0.65, minGap: 0.02, minCardScore: 0.6, templateMinScore: 0.3, templateMinGap: 0.035 };
  const tmpl: AppSettings = { ...clip, recognizer: 'template' };
  ok(gateFor(clip).minScore === 0.65 && gateFor(clip).minGap === 0.02, 'CLIP uses its own thresholds');
  ok(gateFor(clip, { minScore: 0.7, minGap: 0.03 }).minGap === 0.03, "CLIP honours a price run's own gate");
  ok(gateFor(clip).minCardScore === 0.6, 'CLIP keeps the shared not-a-card floor');
  const g = gateFor(tmpl, { minScore: 0.65, minGap: 0.02 });
  ok(g.minScore === 0.3 && g.minGap === 0.035, "template ignores a run's CLIP-scale gate");
  ok(g.minCardScore === 0.3, 'template uses its own not-a-card floor');
  ok(getSettings(1).recognizer === 'template', 'Magic defaults to the template recognizer');
  ok(getSettings(71).recognizer === 'clip', 'Lorcana stays on CLIP');

  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((err) => { console.error(err); process.exit(1); });
