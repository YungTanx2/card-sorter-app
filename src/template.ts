import sharp from 'sharp';
import { db } from './db';
import { CandidateCard, EmbeddingMatch } from './types';

/**
 * Template-matching recognizer: identifies a card by correlating tiny, high-passed copies of the
 * TCGCSV reference images against every placement and size of the card inside the capture.
 *
 * WHY IT EXISTS — the Zeta Secret Lair (Magic, 2026-12). Every Zeta card is monochrome etched art
 * on cream or black stock, printed three times (white / black / CMYK misprint), and the printing is
 * the price. Measured on a labelled 114-frame rig run (Set Builder dry run 21fedaeb):
 *
 *                               exact top-1   accepted   wrong accepts
 *     CLIP (production gate)      55 / 114        34          9
 *     this, gap >= 0.035         110 / 114       106          0      (~460 ms/scan locally)
 *     same 29 frames turned 180°  26 / 29         26          0
 *
 * Reproduce with scripts/template-corpus-check.ts (it drives the real goals.ts scan path).
 *
 * CLIP reduces the whole set to "an etching" at 224px and confuses a card with its own other
 * printings; a correlation of pixel layout cannot, because a white printing and its black twin are
 * near-perfect NEGATIVES of each other (r ≈ -0.98). Whenever the name was right, so was the printing.
 *
 * WHY THERE IS NO CARD DETECTOR — under the rig's light a cream card and the white platform differ
 * by ~5% (143 vs 155 on the shaded side, 195 vs 200 on the lit side), so colour-based detection is
 * hopeless; ocr.ts's detectCard() fails on every Zeta frame for exactly this reason. Searching
 * position and scale per reference replaces detection: the ink is what the correlation locks on to.
 *
 * WHY THE HIGH-PASS — the platform is lit from one side (a ~40-level left→right ramp), and that ramp
 * correlates with whatever reference happens to be darker on the same side. Subtracting a local box
 * mean from both images removed it: exact top-1 went 90 → 108 on the same frames.
 *
 * Scores are Pearson correlations in [-1, 1], NOT cosine similarities: they share nothing with
 * CLIP's minScore/minGap scale. recognize.ts pairs each recognizer with its own thresholds so the
 * two can never be mixed up.
 */

/** Template size: the reference is squashed to TW x TH (a card's 63:88 aspect). */
const TW = 24;
const TH = Math.round(TW * 88 / 63); // 34
/** Box radius of the high-pass, in template pixels. 3 beat 0 (82-90) and 6 (106) on the corpus. */
const HP_RADIUS = 3;
/**
 * Card width as a fraction of capture width, searched. At the rig's calibrated crops the card
 * spans ~70-85% of the capture width; the range is padded both ways for recalibration drift.
 */
const CARD_FRACS = [0.66, 0.70, 0.74, 0.78, 0.82, 0.86];
/** Candidates the grayscale pass hands to the colour pass. 20 and 40 scored the same. */
const SHORTLIST = 20;
/**
 * Position step of the grayscale pass, in template pixels. That pass only shortlists, so it can
 * sample every other placement (a quarter of the work); the colour pass that decides searches
 * every placement. Measured: stride 1 → 966 ms/scan, stride 2 → 460 ms with identical results,
 * stride 3 → lost 4 correct accepts.
 */
const COARSE_STRIDE = 2;
/**
 * The flipped capture replaces the upright one only when its best score is higher by this much.
 * Measured flipped-minus-upright on real captures: upright cards median -0.31 (max +0.054),
 * cards turned 180° median +0.27. The overlap is a handful of frames either way, and every one of
 * them ended low-confidence rather than wrong.
 */
const FLIP_MARGIN = 0.05;

/** Bump when anything above that shapes a template changes: cached rows from an older recipe are
 *  then ignored (and rebuilt by the next prewarm) instead of silently correlating against new ones. */
export const TEMPLATE_RECIPE = `v1-${TW}x${TH}-hp${HP_RADIUS}`;

type Vec = Float32Array;

/** Resize to w x h, optionally greyscale, subtract a separable (2r+1)^2 box mean per channel. */
async function highPassed(input: Buffer, w: number, h: number, gray: boolean): Promise<{ v: Float32Array; ch: number }> {
  let p = sharp(input).removeAlpha().resize(w, h, { fit: 'fill' });
  if (gray) p = p.greyscale();
  const { data, info } = await p.raw().toBuffer({ resolveWithObject: true });
  const ch = info.channels;
  const tmp = new Float32Array(data.length);
  const out = new Float32Array(data.length);
  for (let c = 0; c < ch; c++) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0, n = 0;
      for (let xx = Math.max(0, x - HP_RADIUS); xx <= Math.min(w - 1, x + HP_RADIUS); xx++) { s += data[(y * w + xx) * ch + c]; n++; }
      tmp[(y * w + x) * ch + c] = s / n;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0, n = 0;
      for (let yy = Math.max(0, y - HP_RADIUS); yy <= Math.min(h - 1, y + HP_RADIUS); yy++) { s += tmp[(yy * w + x) * ch + c]; n++; }
      out[(y * w + x) * ch + c] = data[(y * w + x) * ch + c] - s / n;
    }
  }
  return { v: out, ch };
}

/** Zero-mean, unit-norm in place, so a dot product IS the Pearson correlation. */
function normalise(v: Vec): Vec {
  let m = 0;
  for (let i = 0; i < v.length; i++) m += v[i];
  m /= v.length;
  let s = 0;
  for (let i = 0; i < v.length; i++) { v[i] -= m; s += v[i] * v[i]; }
  const k = 1 / (Math.sqrt(s) || 1);
  for (let i = 0; i < v.length; i++) v[i] *= k;
  return v;
}

export interface ReferenceTemplate { gray: Vec; color: Vec }

/** Both templates for one reference image. Exported for the tests. */
export async function referenceTemplate(image: Buffer): Promise<ReferenceTemplate> {
  return {
    gray: normalise((await highPassed(image, TW, TH, true)).v),
    color: normalise((await highPassed(image, TW, TH, false)).v),
  };
}

/**
 * Every TW x TH window of the capture, at every searched card size, each normalised once.
 * Normalising per window rather than per (window, reference) pair is what makes the search
 * affordable: the window's mean and norm do not depend on the reference.
 */
async function captureWindows(capture: Buffer, gray: boolean, stride: number): Promise<Vec[]> {
  const meta = await sharp(capture).metadata();
  const cw = meta.width ?? 0, chh = meta.height ?? 0;
  if (!cw || !chh) return [];
  const wins: Vec[] = [];
  for (const frac of CARD_FRACS) {
    const iw = Math.round(TW / frac);
    const ih = Math.round(iw * chh / cw);
    if (ih < TH) continue;
    const { v: img, ch } = await highPassed(capture, iw, ih, gray);
    const rowLen = TW * ch;
    for (let y = 0; y + TH <= ih; y += stride) for (let x = 0; x + TW <= iw; x += stride) {
      const p = new Float32Array(TW * TH * ch);
      let k = 0;
      for (let yy = 0; yy < TH; yy++) {
        const row = ((y + yy) * iw + x) * ch;
        for (let j = 0; j < rowLen; j++) p[k++] = img[row + j];
      }
      wins.push(normalise(p));
    }
  }
  return wins;
}

function bestCorrelation(wins: Vec[], ref: Vec): number {
  let best = -1;
  for (const w of wins) {
    let d = 0;
    for (let i = 0; i < ref.length; i++) d += w[i] * ref[i];
    if (d > best) best = d;
  }
  return best;
}

/**
 * Ranks candidates by template correlation, best first. Two passes: grayscale over the whole
 * pool, then colour over the top SHORTLIST — colour is what separates a CMYK misprint from its
 * white twin, and on the corpus the shortlist never dropped the right card (K=20 and K=40 gave
 * identical results). Candidates with no cached template are skipped, never guessed at.
 */
export async function rankByTemplate(capture: Buffer, refs: Array<{ productId: number; t: ReferenceTemplate }>): Promise<EmbeddingMatch[]> {
  if (refs.length === 0) return [];
  const grayWins = await captureWindows(capture, true, COARSE_STRIDE);
  const coarse = refs.map((r) => ({ r, s: bestCorrelation(grayWins, r.t.gray) }))
    .sort((a, b) => b.s - a.s).slice(0, SHORTLIST);
  const colorWins = await captureWindows(capture, false, 1);
  return coarse.map(({ r }) => ({ productId: r.productId, score: bestCorrelation(colorWins, r.t.color) }))
    .sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------------------------------------
// Reference cache. Persisted (one row per product per recipe) so a set is downloaded once, and
// held in memory after first use, since a scan reads every candidate's template.
// ---------------------------------------------------------------------------------------------

const selectTemplate = db.prepare('SELECT gray, color FROM template_cache WHERE product_id = ? AND recipe = ?');
const upsertTemplate = db.prepare(`
  INSERT INTO template_cache (product_id, recipe, gray, color, fetched_at)
  VALUES (@productId, @recipe, @gray, @color, @fetchedAt)
  ON CONFLICT(product_id, recipe) DO UPDATE SET gray = excluded.gray, color = excluded.color, fetched_at = excluded.fetched_at
`);

const memo = new Map<number, ReferenceTemplate>();

const toBlob = (v: Vec): Buffer => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const fromBlob = (b: Buffer): Vec => {
  // Copy: a Buffer from SQLite may not be 4-byte aligned for a Float32Array view.
  const copy = new Uint8Array(b.byteLength);
  copy.set(b);
  return new Float32Array(copy.buffer);
};

function cachedTemplate(productId: number): ReferenceTemplate | null {
  const hit = memo.get(productId);
  if (hit) return hit;
  const row = selectTemplate.get(productId, TEMPLATE_RECIPE) as { gray: Buffer; color: Buffer } | undefined;
  if (!row) return null;
  const t = { gray: fromBlob(row.gray), color: fromBlob(row.color) };
  memo.set(productId, t);
  return t;
}

/**
 * Builds and stores the template for every candidate that has none under the current recipe.
 * Cache-aside like prewarmEmbeddings, and like it, one dead image URL is skipped with a warning
 * rather than failing the whole set. Already-cached candidates cost one indexed read each.
 */
export async function prewarmTemplates(candidates: CandidateCard[]): Promise<void> {
  let built = 0;
  for (const c of candidates) {
    if (cachedTemplate(c.productId) || !c.imageUrl) continue;
    try {
      const res = await fetch(c.imageUrl, { headers: { 'User-Agent': 'card-sorter-app/1.0' } });
      if (!res.ok) throw new Error(`image fetch failed: ${res.status}`);
      const t = await referenceTemplate(Buffer.from(await res.arrayBuffer()));
      upsertTemplate.run({ productId: c.productId, recipe: TEMPLATE_RECIPE, gray: toBlob(t.gray), color: toBlob(t.color), fetchedAt: Date.now() });
      memo.set(c.productId, t);
      built++;
    } catch (err) {
      console.warn(`[template] skipping candidate ${c.productId} (${c.name}):`, err instanceof Error ? err.message : err);
    }
  }
  if (built) console.log(`[template] built ${built} reference template(s) (${TEMPLATE_RECIPE})`);
}

/**
 * Ranks a capture against the candidates' cached templates, upright AND turned 180° (the feeder
 * occasionally inverts a card), and uses the flipped ranking only if its best wins by FLIP_MARGIN.
 *
 * Both are ALWAYS scored. An earlier version tried the flip only when the upright ranking was not
 * confident, and that let through 6 wrong accepts on 29 inverted captures: searching 380
 * references across every placement and size will find SOME confident-looking fit for an inverted
 * card. The dangerous case is precisely a confident upright match — same lesson as CLIP's
 * scoreEitherWayUp. Never touches the network.
 */
export async function scoreTemplates(
  capture: Buffer, candidates: CandidateCard[],
): Promise<{ scored: EmbeddingMatch[]; flipped: boolean }> {
  const refs: Array<{ productId: number; t: ReferenceTemplate }> = [];
  for (const c of candidates) {
    const t = cachedTemplate(c.productId);
    if (t) refs.push({ productId: c.productId, t });
  }
  const upright = await rankByTemplate(capture, refs);
  const flipped = await rankByTemplate(await sharp(capture).rotate(180).toBuffer(), refs);
  const margin = (flipped[0]?.score ?? -1) - (upright[0]?.score ?? -1);
  return margin >= FLIP_MARGIN
    ? { scored: flipped, flipped: true }
    : { scored: upright, flipped: false };
}

/** For tests: forget the in-memory copies (the database rows stay). */
export function clearTemplateMemo(): void { memo.clear(); }
