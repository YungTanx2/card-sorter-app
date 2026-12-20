import crypto from 'crypto';
import { db } from './db';
import { StallError } from './errors';
import { getProductCached } from './tcgtracking';
import { gateFor, prewarmRecognition, rankCapture } from './recognize';
import { readCardTitle, fuseSignals, OcrTitleMatch, titleBandsFor } from './ocr';
import { getSettings } from './settings';
import { makeThumb } from './thumb';
import { fetchSets, getCandidatesForSets, getPricesForProduct, prewarmSet } from './tcgcsv';
import { BulkBox, CardRecord, Decision, DecisionReason, EmbeddingMatch, MatchSource, Session, SessionConfig, SessionStatus, TCGCSVPrice } from './types';

/** Re-exported from errors.ts, where it moved so Set Builder's scan pipeline can throw the same
 *  type. In THIS pipeline it covers a narrow surface: matching is local (embeddings.ts, no
 *  network), so it only fires for genuinely unexpected failures upstream of the keeper/bulk
 *  decision (a corrupt cached embedding, the model failing to load, etc.). It deliberately does
 *  NOT cover the post-decision SKU lookup below — see resolveSkuForKeeper. */
export { StallError } from './errors';

// ---- sessions ----

const insertSession = db.prepare(`
  INSERT INTO sessions (id, game_id, game_name, set_ids_json, variant, condition, threshold_cents,
    min_score, min_gap, location, status, current_bulk_box_id, created_at, updated_at)
  VALUES (@id, @gameId, @gameName, @setIdsJson, @variant, @condition, @thresholdCents,
    @minScore, @minGap, @location, @status, NULL, @createdAt, @updatedAt)
`);
const selectSession = db.prepare('SELECT * FROM sessions WHERE id = ?');
const updateSessionStatus = db.prepare('UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?');
const updateSessionBulkBox = db.prepare('UPDATE sessions SET current_bulk_box_id = ?, updated_at = ? WHERE id = ?');

interface SessionRow {
  id: string; game_id: number; game_name: string; set_ids_json: string; variant: string; condition: string;
  threshold_cents: number; min_score: number; min_gap: number; location: string; status: SessionStatus;
  current_bulk_box_id: number | null; created_at: number; updated_at: number;
}

function toSession(row: SessionRow): Session {
  return {
    id: row.id, gameId: row.game_id, gameName: row.game_name, setIds: JSON.parse(row.set_ids_json),
    variant: row.variant, condition: row.condition, thresholdCents: row.threshold_cents,
    minScore: row.min_score, minGap: row.min_gap, location: row.location, status: row.status,
    currentBulkBoxId: row.current_bulk_box_id, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

/**
 * Creates the session row, then pre-warms the catalog + embeddings for every scoped set
 * before returning. This is why scanCard() below needs zero network calls during an actual
 * run: TCGCSV gives a bulk per-set catalog+price source (unlike TCGTracking, which had none,
 * hence the old lazy per-scan product_cache design) and every candidate's reference image is
 * embedded once here rather than on first scan. For a brand-new set this can take real time
 * (fetching + embedding every candidate, ~150-250 typical) — acceptable for a one-time cost
 * per set, since tcgcsv_cache/embedding_cache persist across every future session on it.
 */
export async function createSession(config: SessionConfig): Promise<Session> {
  if (config.setIds.length === 0) {
    throw new Error('At least one set must be selected — unscoped runs are no longer supported (see plan).');
  }

  const now = Date.now();
  const id = crypto.randomUUID();
  insertSession.run({
    id, gameId: config.gameId, gameName: config.gameName, setIdsJson: JSON.stringify(config.setIds),
    variant: config.variant, condition: config.condition, thresholdCents: config.thresholdCents,
    minScore: config.minScore, minGap: config.minGap, location: config.location,
    status: 'active' as SessionStatus, createdAt: now, updatedAt: now,
  });

  const sets = await fetchSets(config.gameId);
  const setNameById = new Map(sets.map((s) => [s.id, s.name]));
  for (const groupId of config.setIds) {
    const groupName = setNameById.get(groupId) ?? String(groupId);
    const candidates = await prewarmSet(config.gameId, groupId, groupName);
    await prewarmRecognition(candidates, config.gameId);
  }

  return getSession(id)!;
}

export function getSession(id: string): Session | undefined {
  const row = selectSession.get(id) as SessionRow | undefined;
  return row ? toSession(row) : undefined;
}

/** Every price-sorter run, newest first — the run history page's left half. */
export function listSessions(): Session[] {
  return (db.prepare('SELECT * FROM sessions ORDER BY created_at DESC').all() as SessionRow[])
    .map(toSession);
}

export interface SessionSummary {
  session: Session;
  total: number;
  keepers: number;
  bulked: number;
  bulkBoxes: number;
  /** Cards recognition gave up on — see UNRECOGNIZED_REASONS. */
  lowConfidence: number;
}

/** Every price-sorter run with the counts the run list shows — see the note in
 *  listAllGoalSessionSummaries() on why these are grouped queries rather than per-run ones. */
export function listSessionSummaries(): SessionSummary[] {
  const tally = (sql: string) => {
    const m = new Map<string, number>();
    for (const r of db.prepare(sql).all() as { k: string; n: number }[]) m.set(r.k, r.n);
    return m;
  };
  const total = tally('SELECT session_id AS k, COUNT(*) AS n FROM cards GROUP BY k');
  const keepers = tally("SELECT session_id AS k, COUNT(*) AS n FROM cards WHERE decision = 'keeper' GROUP BY k");
  const bulked = tally("SELECT session_id AS k, COUNT(*) AS n FROM cards WHERE decision = 'bulk' GROUP BY k");
  const boxes = tally('SELECT session_id AS k, COUNT(*) AS n FROM bulk_boxes GROUP BY k');
  const unrecognized = tally(`SELECT session_id AS k, COUNT(*) AS n FROM cards
    WHERE reason IN (${UNRECOGNIZED_REASONS.map((r) => `'${r}'`).join(', ')}) GROUP BY k`);
  return listSessions().map((session) => ({
    session,
    total: total.get(session.id) ?? 0,
    keepers: keepers.get(session.id) ?? 0,
    bulked: bulked.get(session.id) ?? 0,
    bulkBoxes: boxes.get(session.id) ?? 0,
    lowConfidence: unrecognized.get(session.id) ?? 0,
  }));
}

/**
 * What deleting a price-sorter run would cost.
 *
 * Unlike Set Builder, nothing here is derived from the rows — a price run's output is the CSV you
 * already exported, and the bulk-box search index. So the honest warning is about SEARCHABILITY:
 * deleting the run is what makes its bulked cards unfindable by name, which is the one thing the
 * bulk pile is for (see searchBulkCards).
 */
export function getSessionDeletionImpact(id: string): {
  totalCards: number; keepers: number; bulked: number; bulkBoxes: number;
} {
  const one = (sql: string) => (db.prepare(sql).get(id) as { n: number }).n;
  return {
    totalCards: one('SELECT COUNT(*) AS n FROM cards WHERE session_id = ?'),
    keepers: one("SELECT COUNT(*) AS n FROM cards WHERE session_id = ? AND decision = 'keeper'"),
    bulked: one("SELECT COUNT(*) AS n FROM cards WHERE session_id = ? AND decision = 'bulk'"),
    bulkBoxes: one('SELECT COUNT(*) AS n FROM bulk_boxes WHERE session_id = ?'),
  };
}

/**
 * Hard-deletes a price-sorter run: its cards, its bulk boxes, and the session row.
 *
 * cards before bulk_boxes because cards reference boxes; the session row last. Explicit rather
 * than relying on REFERENCES, because this database does not enable PRAGMA foreign_keys — see
 * db.ts and deleteGoal() in goals.ts, which this deliberately mirrors.
 *
 * Transactional so a failure part-way cannot leave bulk boxes claiming a card count for cards
 * that no longer exist — the count is a stored column here, not a derived one.
 */
export const deleteSession = db.transaction((id: string) => {
  db.prepare('DELETE FROM cards WHERE session_id = ?').run(id);
  db.prepare('DELETE FROM bulk_boxes WHERE session_id = ?').run(id);
  db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
});

export function resumeSession(id: string): Session {
  updateSessionStatus.run('active', Date.now(), id);
  const s = getSession(id);
  if (!s) throw new Error(`Session ${id} not found`);
  return s;
}

export function completeSession(id: string): Session {
  updateSessionStatus.run('complete', Date.now(), id);
  const s = getSession(id);
  if (!s) throw new Error(`Session ${id} not found`);
  return s;
}

// ---- bulk boxes ----

const insertBulkBox = db.prepare('INSERT INTO bulk_boxes (session_id, label, opened_at, card_count) VALUES (?, ?, ?, 0)');
const selectBulkBox = db.prepare('SELECT * FROM bulk_boxes WHERE id = ?');
const countBulkBoxesForSession = db.prepare('SELECT COUNT(*) as n FROM bulk_boxes WHERE session_id = ?');
const incrementBulkBoxCount = db.prepare('UPDATE bulk_boxes SET card_count = card_count + 1 WHERE id = ?');

interface BulkBoxRow { id: number; session_id: string; label: string; opened_at: number; card_count: number }

function toBulkBox(row: BulkBoxRow): BulkBox {
  return { id: row.id, sessionId: row.session_id, label: row.label, openedAt: row.opened_at, cardCount: row.card_count };
}

/** Opens a new bulk box and makes it the session's active box. Label defaults to a running
 *  "Box N" count (per-session) — box-only granularity per plan Decision #3, deliberately no
 *  ordinal position tracking since that desyncs on a single jam or double-feed. */
export function openBulkBox(sessionId: string, label?: string): BulkBox {
  const n = (countBulkBoxesForSession.get(sessionId) as { n: number }).n + 1;
  const finalLabel = label && label.trim() ? label.trim() : `Box ${n}`;
  const info = insertBulkBox.run(sessionId, finalLabel, Date.now());
  updateSessionBulkBox.run(info.lastInsertRowid, Date.now(), sessionId);
  return toBulkBox(selectBulkBox.get(info.lastInsertRowid) as BulkBoxRow);
}

function currentOrNewBulkBox(session: Session): BulkBox {
  if (session.currentBulkBoxId != null) {
    const row = selectBulkBox.get(session.currentBulkBoxId) as BulkBoxRow | undefined;
    if (row) return toBulkBox(row);
  }
  return openBulkBox(session.id);
}

// ---- cards ----

const insertCard = db.prepare(`
  INSERT INTO cards (session_id, seq, product_id, sku_id, name, score, runner_up_score,
    runner_up_product_id, runner_up_name, price_cents, decision, reason, bulk_box_id, scanned_at,
    match_source, ocr_sim, ocr_raw, thumb_jpeg)
  VALUES (@sessionId, @seq, @productId, @skuId, @name, @score, @runnerUpScore,
    @runnerUpProductId, @runnerUpName, @priceCents, @decision, @reason, @bulkBoxId, @scannedAt,
    @matchSource, @ocrSim, @ocrRaw, @thumbJpeg)
`);

/**
 * The reasons that mean recognition gave up on the card, as opposed to identifying it and finding
 * it cheap. These are the rows that get a thumbnail (see the cards DDL in db.ts), the rows the run
 * page counts as "low conf", and the rows its burst pause watches. not-a-card is included: a
 * stretch of them means the camera is seeing something wrong just as surely as a stretch of
 * near-ties does.
 */
export const UNRECOGNIZED_REASONS: readonly DecisionReason[] = ['low-confidence', 'signal-conflict', 'not-a-card'];

/** Wider than Set Builder's 200px review thumbs: the question asked of these is what was wrong
 *  with the PHOTO, and glare or blur on a name bar is invisible at 200px. ~15-25 KB each. */
const EVIDENCE_THUMB_WIDTH = 320;
const nextSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 as n FROM cards WHERE session_id = ?');

/** Picks a price for the session's declared variant from TCGCSV's per-printing price list.
 *  Exact subTypeName match first; falls back to the cheapest available printing (conservative)
 *  if the declared variant genuinely isn't valid for this card. Unlike the old TCGTracking SKU
 *  matrix, TCGCSV doesn't split price by condition — condition is stamped onto the export as
 *  metadata (session.condition) but no longer affects the price lookup itself. Returns null
 *  only if the product has no price data at all, in which case the caller treats it as
 *  low-confidence. */
export function resolvePriceCents(prices: TCGCSVPrice[], variant: string): number | null {
  const exact = prices.find((p) => p.subTypeName === variant);
  if (exact?.marketPrice != null && Number.isFinite(exact.marketPrice)) {
    return Math.round(exact.marketPrice * 100);
  }
  // Listed but never sold: TCGPlayer has no market price yet, only the lowest asking price. Common
  // on a new set (162 of Zeta's 373 cards). The lowest ask is the conservative stand-in — it is
  // what the card would actually have to compete with — and the alternative, null, sends a $28
  // card to bulk as unpriceable. Ahead of the any-printing fallback below, because the run's own
  // printing is the better evidence.
  if (exact?.lowPrice != null && Number.isFinite(exact.lowPrice)) {
    return Math.round(exact.lowPrice * 100);
  }

  const anyPrice = prices
    .map((p) => p.marketPrice)
    .filter((n): n is number => n !== null && Number.isFinite(n));
  if (anyPrice.length > 0) return Math.round(Math.min(...anyPrice) * 100);

  return null;
}

/**
 * TCGCSV has no real TCGPlayer SKU id (only productId) — see types.ts's ProductSku doc. The
 * CSV export's "TCGplayer Id" column needs one for TCGTracking's bulk import to work, and
 * TCGTracking's own /products/{id} still has it. So this one narrow call stays alive, but only
 * for CONFIRMED KEEPERS (not per scan, not per candidate) — a much smaller footprint than the
 * old system's per-scan dependency. Deliberately does NOT stall the session on failure: the
 * keeper/bulk routing decision is already made and correct by the time this runs, so a network
 * hiccup here shouldn't block the physical machine. It soft-fails to skuId=null, which
 * export.ts's existing ExcludedKeeper path already handles (same as "no SKU for this variant").
 */
async function resolveSkuForKeeper(productId: number, variant: string, condition: string): Promise<number | null> {
  try {
    const { skus } = await getProductCached(productId);
    return skus.find((s) => s.variant_name === variant && s.condition_name === condition)?.sku_id ?? null;
  } catch (err) {
    console.warn(`[session] SKU lookup failed for keeper product ${productId} — will export without a TCGplayer Id:`, err instanceof Error ? err.message : err);
    return null;
  }
}

export interface ScanCardResult {
  decision: Decision;
  reason: DecisionReason;
  card: CardRecord;
}

/**
 * The core per-card decision. Recognition (embeddings.ts) and pricing (tcgcsv.ts) are both
 * fully local — no network calls during a run, since everything was pre-warmed at session
 * creation. Throws StallError only for a genuinely unexpected failure upstream of the
 * decision; everything else (unrecognized card, ambiguous match, unpriceable card) resolves
 * to a logged 'bulk' decision per the project's fail-safe-to-bulk policy, never a guess
 * toward 'keeper'.
 */
export async function scanCard(sessionId: string, imageBuffer: Buffer): Promise<ScanCardResult> {
  const session = getSession(sessionId);
  if (!session) throw new Error(`Session ${sessionId} not found`);

  const settings = getSettings(session.gameId);
  // The run's own minScore/minGap apply to CLIP only; see recognize.ts gateFor().
  const gate = gateFor(settings, { minScore: session.minScore, minGap: session.minGap });
  let top, runnerUp, candidates;
  let scored: EmbeddingMatch[] = [];
  let ocr: OcrTitleMatch | null = null;
  try {
    // Scoped to the session's printing — a product with no price in this variant is not a
    // possible answer for this run, and leaving it in only manufactures ties (see tcgcsv.ts).
    // The same scoped list feeds OCR; see ocr.ts on why scoping is what makes a title read
    // sufficient rather than merely suggestive.
    const scoped = getCandidatesForSets(session.setIds, session.variant);
    candidates = scoped;
    const [match, ocrResult] = await Promise.all([
      // OCR keeps the original capture: its own detectCard() finds the title band in it.
      rankCapture(imageBuffer, scoped, session.gameId, { minScore: session.minScore, minGap: session.minGap })
        .then((r) => { if (r.flipped) console.log('[scan] matched upside-down'); return r.scored; }),
      settings.ocrEnabled
        ? readCardTitle(imageBuffer, candidates, { minTitleChars: settings.ocrMinTitleChars, bands: titleBandsFor(session.gameId) })
        : Promise.resolve(null),
    ]);
    scored = match;
    top = match[0] ?? null;
    runnerUp = match[1] ?? null;
    ocr = ocrResult;
  } catch (err) {
    updateSessionStatus.run('stalled', Date.now(), sessionId);
    throw new StallError(err instanceof Error ? err.message : 'recognition failed');
  }
  // A successful match clears any prior stall — see plan Decision #12 ("runs are resumable").
  if (session.status === 'stalled') updateSessionStatus.run('active', Date.now(), sessionId);

  const seq = (nextSeq.get(sessionId) as { n: number }).n;
  const scannedAt = Date.now();

  // Resolved once and stamped on every row, including confident ones. A confident scan's
  // runner-up is what makes the gap interpretable — "beat its own foil twin by 0.004" and
  // "beat an unrelated card by 0.004" are different problems, and only the identity says which.
  const runnerUpProductId = runnerUp?.productId ?? null;
  const runnerUpName = runnerUp ? candidates.find((c) => c.productId === runnerUp!.productId)?.name ?? null : null;

  const recordBulk = async (reason: DecisionReason, productId: number | null, name: string | null, score: number | null, skuId: number | null, priceCents: number | null, matchSource: MatchSource | null = null): Promise<ScanCardResult> => {
    // Made BEFORE the box is touched: the only await in this path, so the box increment and the
    // row insert below still run back to back.
    const thumbJpeg = UNRECOGNIZED_REASONS.includes(reason) ? await makeThumb(imageBuffer, EVIDENCE_THUMB_WIDTH) : null;
    const box = currentOrNewBulkBox(session);
    incrementBulkBoxCount.run(box.id);
    const info = insertCard.run({
      sessionId, seq, productId, skuId, name, score, runnerUpScore: runnerUp?.score ?? null,
      runnerUpProductId, runnerUpName,
      priceCents, decision: 'bulk', reason, bulkBoxId: box.id, scannedAt,
      matchSource, ocrSim: ocr?.sim ?? null, ocrRaw: ocr?.raw ?? null, thumbJpeg,
    });
    return { decision: 'bulk', reason, card: getCard(info.lastInsertRowid as number) };
  };

  // The peer decision — see ocr.ts. The gate is the recognizer's (recognize.ts gateFor): under
  // CLIP that is still the SESSION's minScore/minGap (a price run tunes its own gate), under the
  // template recognizer the game's template thresholds. ocrMinSim stays global — it is a property
  // of the reader, not the run.
  const fused = fuseSignals({
    top, runnerUp, ocr,
    minScore: gate.minScore, minGap: gate.minGap, ocrMinSim: settings.ocrMinSim, scored,
  });

  if (!top && !fused.ocrConfident) {
    return recordBulk('low-confidence', null, null, null, null, null);
  }

  const clipName = top ? candidates.find((c) => c.productId === top!.productId)?.name ?? null : null;

  // Server-side backstop for phantom captures — see AppSettings.minCardScore's doc. Checked
  // BEFORE the confidence gate, not folded into it: this is "did anything here resemble a card
  // at all", a different question from "which card, confidently". Never changes routing (both
  // reasons hit the same recordBulk path) — it only makes the manifest tell the two apart.
  // A confident OCR read vetoes it, for the reason spelled out in goals.ts.
  if (top && top.score < gate.minCardScore && !fused.ocrConfident) {
    return recordBulk('not-a-card', top.productId, clipName, top.score, null, null);
  }

  // Both signals confident and disagreeing. Fails safe to bulk with its own reason rather than
  // picking a winner — see FusedMatch.conflict.
  if (fused.conflict) {
    console.warn(
      `[session] signal conflict on seq ${seq}: embedding says ${top!.productId} (${clipName ?? '?'}) `
      + `@ ${top!.score.toFixed(4)}, OCR says ${ocr!.productId} @ sim ${ocr!.sim.toFixed(3)} from "${ocr!.raw}"`,
    );
    return recordBulk('signal-conflict', top!.productId, clipName, top!.score, null, null);
  }

  if (fused.productId == null) {
    // Log the best guess anyway — this is what makes the bulk pile searchable per plan
    // Decision #2, even though we don't trust it enough to act on it.
    return recordBulk('low-confidence', top?.productId ?? null, clipName, top?.score ?? null, null, null);
  }

  const identifiedId = fused.productId;
  const name = candidates.find((c) => c.productId === identifiedId)?.name ?? null;
  const matchScore = top?.score ?? null;

  const priceCents = resolvePriceCents(getPricesForProduct(identifiedId), session.variant);

  if (priceCents === null) {
    return recordBulk('low-confidence', identifiedId, name, matchScore, null, null, fused.source);
  }

  const decision: Decision = priceCents >= session.thresholdCents ? 'keeper' : 'bulk';
  const reason: DecisionReason = decision === 'keeper' ? 'above-threshold' : 'below-threshold';

  if (decision === 'bulk') {
    return recordBulk(reason, identifiedId, name, matchScore, null, priceCents, fused.source);
  }

  const skuId = await resolveSkuForKeeper(identifiedId, session.variant, session.condition);
  const info = insertCard.run({
    sessionId, seq, productId: identifiedId, skuId, name,
    score: matchScore, runnerUpScore: runnerUp?.score ?? null, runnerUpProductId, runnerUpName,
    priceCents, decision: 'keeper', reason, bulkBoxId: null, scannedAt,
    matchSource: fused.source, ocrSim: ocr?.sim ?? null, ocrRaw: ocr?.raw ?? null, thumbJpeg: null,
  });
  return { decision: 'keeper', reason, card: getCard(info.lastInsertRowid as number) };
}

/** Every column but the thumbnail itself, which is served on its own (getCardThumb) so listing a
 *  400-card run does not drag a few MB of JPEG through JSON. */
const cardColumns = (p = '') => [
  'id', 'session_id', 'seq', 'product_id', 'sku_id', 'name', 'score', 'runner_up_score',
  'runner_up_product_id', 'runner_up_name', 'price_cents', 'decision', 'reason', 'bulk_box_id',
  'scanned_at', 'match_source', 'ocr_sim', 'ocr_raw',
].map((c) => p + c).join(', ') + `, (${p}thumb_jpeg IS NOT NULL) AS has_thumb`;
const CARD_COLUMNS = cardColumns();
const selectCard = db.prepare(`SELECT ${CARD_COLUMNS} FROM cards WHERE id = ?`);
const selectCardThumb = db.prepare('SELECT thumb_jpeg FROM cards WHERE id = ?');

export function getCardThumb(id: number): Buffer | null {
  const row = selectCardThumb.get(id) as { thumb_jpeg: Buffer | null } | undefined;
  return row?.thumb_jpeg ?? null;
}

interface CardRow {
  id: number; session_id: string; seq: number; product_id: number | null; sku_id: number | null;
  name: string | null; score: number | null; runner_up_score: number | null;
  runner_up_product_id: number | null; runner_up_name: string | null; price_cents: number | null;
  decision: Decision; reason: DecisionReason; bulk_box_id: number | null; scanned_at: number;
  match_source: MatchSource | null; ocr_sim: number | null; ocr_raw: string | null;
  has_thumb: number;
}

function toCard(row: CardRow): CardRecord {
  return {
    id: row.id, sessionId: row.session_id, seq: row.seq, productId: row.product_id, skuId: row.sku_id,
    name: row.name, score: row.score, runnerUpScore: row.runner_up_score,
    runnerUpProductId: row.runner_up_product_id, runnerUpName: row.runner_up_name,
    priceCents: row.price_cents,
    decision: row.decision, reason: row.reason, bulkBoxId: row.bulk_box_id, scannedAt: row.scanned_at,
    matchSource: row.match_source, ocrSim: row.ocr_sim, ocrRaw: row.ocr_raw,
    hasThumb: !!row.has_thumb,
  };
}

function getCard(id: number): CardRecord {
  return toCard(selectCard.get(id) as CardRow);
}

export function getCardsForSession(sessionId: string): CardRecord[] {
  const rows = db.prepare(`SELECT ${CARD_COLUMNS} FROM cards WHERE session_id = ? ORDER BY seq`).all(sessionId) as CardRow[];
  return rows.map(toCard);
}

export function getBulkBoxesForSession(sessionId: string): BulkBox[] {
  const rows = db.prepare('SELECT * FROM bulk_boxes WHERE session_id = ? ORDER BY id').all(sessionId) as BulkBoxRow[];
  return rows.map(toBulkBox);
}

/** Cross-session search — "which box did I put card X in?" per plan's GET /api/search route.
 *  Only searches bulk cards (keepers already left the system via CSV export + TCGTracking
 *  import, so they're not something you'd need to physically dig for). */
export interface SearchResult {
  card: CardRecord;
  sessionId: string;
  gameName: string;
  bulkBoxLabel: string | null;
}

export function searchBulkCards(query: string): SearchResult[] {
  const rows = db.prepare(`
    SELECT ${cardColumns('c.')}, s.game_name as session_game_name, b.label as bulk_box_label
    FROM cards c
    JOIN sessions s ON s.id = c.session_id
    LEFT JOIN bulk_boxes b ON b.id = c.bulk_box_id
    WHERE c.decision = 'bulk' AND c.name LIKE ?
    ORDER BY c.scanned_at DESC
    LIMIT 100
  `).all(`%${query}%`) as (CardRow & { session_game_name: string; bulk_box_label: string | null })[];

  return rows.map((row) => ({
    card: toCard(row),
    sessionId: row.session_id,
    gameName: row.session_game_name,
    bulkBoxLabel: row.bulk_box_label,
  }));
}
