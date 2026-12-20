import express from 'express';
import multer from 'multer';
import path from 'path';
import { db } from './db';
import { shutdownOcr } from './ocr';
import { fetchCategories, fetchSets, fetchVariants, fetchRarities, getCandidatesForSets } from './tcgcsv';
import { rankCapture } from './recognize';
import sharp from 'sharp';
import { getSettings, getPublicSettings, updateSettings, validateSettingsPatch } from './settings';
import { StallError } from './errors';
import {
  createScanSession, getScanSession, setScanSessionStatus, addScanPhoto, getScanPhotos, getScanPhotoImage,
  saveScanResults, buildScanCsv, listScanSessionSummaries, getScanDeletionImpact, deleteScanSession,
} from './scan';
import {
  createSession, getSession, resumeSession, completeSession,
  openBulkBox, getBulkBoxesForSession, getCardsForSession,
  scanCard, searchBulkCards, getCardThumb,
  listSessionSummaries, deleteSession, getSessionDeletionImpact,
} from './session';
import {
  createGoal, getGoal, listGoals, completeGoal, deleteGoal, resetGoal, getGoalProgress, getMissingList, adjustGoal,
  createGoalSession, prepareGoalRun, getGoalSession, listGoalSessions, resumeGoalSession, completeGoalSession,
  saveCaptureSample, getCaptureSamples, getCaptureSampleFrame, fetchRaritySlotCounts,
  scanGoalCard, getGoalCardsForSession, getGoalCardThumb, setGoalCardVoid,
  getReviewStrip, getFilingList,
  listAllGoalSessionSummaries, deleteGoalSession, getGoalSessionDeletionImpact,
  getLowConfidenceReview,
  getCaptureSampleContext, saveCaptureLabel, CaptureLabelVerdict,
} from './goals';
import { buildKeeperCsv, buildManifestCsv } from './export';
import { GoalConfig, SessionConfig } from './types';
import {
  createTuneSession, getTuneSession, validateTuneJob, addTuneJob, getTuneJob, pollTune, finishTuneJob,
  cancelTuneJob, putTunePhoto, getTunePhoto, tuneState, TuneJobType,
} from './tune';

const app = express();
const PORT = process.env.PORT ?? 3010;
// Captures are downscaled client-side to stay under TCGTracking's 100KB decoded image cap
// (see plan) — 2MB is generous headroom, not a real expected size.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });

app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

function requireSession(req: express.Request, res: express.Response) {
  const session = getSession(req.params.id);
  if (!session) {
    res.status(404).json({ error: `Session ${req.params.id} not found` });
    return null;
  }
  return session;
}

// ---- catalog browsing (game/set/variant pickers on the setup screen) ----

// The physical sort only ever covers these 5 TCGs — TCGCSV's /categories returns ~90
// (sleeves, playmats, storage albums, etc. included), which would swamp a one-handed mobile
// picker. IDs (not name matching) so a display-name change on TCGCSV's side can't silently
// drop or add a game; confirmed live via `scripts/calibrate.ts --list-sets` (2026-08-04) —
// TCGCSV and TCGTracking use the same TCGPlayer categoryId numbering. Order here is the
// dropdown order.
const ALLOWED_GAME_IDS = [71, 63, 3, 1, 68]; // Disney Lorcana, Digimon Card Game, Pokemon, Magic: The Gathering, One Piece Card Game

// TCGCSV's free API has no per-card condition data (its prices are a blended market rate per
// printing, not split by condition — see types.ts's TCGCSVPrice doc). Condition is now purely
// a label stamped onto the CSV export, not something the API can discover — standard
// TCGPlayer condition set, in the order sellers usually see them.
const STANDARD_CONDITIONS = ['Near Mint', 'Lightly Played', 'Moderately Played', 'Heavily Played', 'Damaged'];

app.get('/api/games', async (_req, res) => {
  try {
    const categories = await fetchCategories();
    const allowed = ALLOWED_GAME_IDS.map((id) => categories.find((c) => c.id === id)).filter((c): c is NonNullable<typeof c> => !!c);
    if (allowed.length < ALLOWED_GAME_IDS.length) {
      console.warn(`[games] only resolved ${allowed.length}/${ALLOWED_GAME_IDS.length} allowed game ids — TCGCSV may have renumbered a category`);
    }
    res.json(allowed);
  } catch (err) {
    console.error('[games]', err);
    res.status(502).json({ error: 'Failed to reach TCGCSV.' });
  }
});

app.get('/api/sets', async (req, res) => {
  const gameId = Number(req.query.game_id);
  if (!Number.isFinite(gameId)) {
    res.status(400).json({ error: 'Missing/invalid game_id query parameter.' });
    return;
  }
  try {
    res.json(await fetchSets(gameId));
  } catch (err) {
    console.error('[sets]', err);
    res.status(502).json({ error: 'Failed to reach TCGCSV.' });
  }
});

/** Discovers valid variant names (Normal / Holofoil / Cold Foil / ...) for a set — TCGCSV's
 *  /prices already returns every product's prices for the whole group in one call, so unlike
 *  the old TCGTracking approach (sample one real card via a separate endpoint), this just
 *  reads distinct subTypeName values directly. See plan: no per-game variant table. */
app.get('/api/variants', async (req, res) => {
  const gameId = Number(req.query.game_id);
  const setId = Number(req.query.set_id);
  if (!Number.isFinite(gameId) || !Number.isFinite(setId)) {
    res.status(400).json({ error: 'Missing/invalid game_id or set_id query parameter.' });
    return;
  }
  try {
    const variants = await fetchVariants(gameId, setId);
    if (variants.length === 0) {
      res.status(404).json({ error: 'No priced cards found in that set.' });
      return;
    }
    res.json({ variants, conditions: STANDARD_CONDITIONS });
  } catch (err) {
    console.error('[variants]', err);
    res.status(502).json({ error: 'Failed to determine variants for that set.' });
  }
});

// ---- sessions ----

app.post('/api/session', async (req, res) => {
  const b = req.body ?? {};
  // The game's own thresholds and defaults, not Lorcana's, when the body leaves them out.
  const settings = getSettings(Number(b.gameId) || null);
  const setIds = Array.isArray(b.setIds) ? b.setIds.map(Number) : [];
  if (!b.gameId || !b.gameName || !b.variant || !b.location) {
    res.status(400).json({ error: 'Body requires gameId, gameName, variant, location.' });
    return;
  }
  if (setIds.length === 0) {
    // Set selection is required now, not optional — the embedding matcher scores a capture
    // against every candidate in scope, so an unbounded (whole-game) session would mean
    // matching against the entire catalog, the same unscoped search that made TCGTracking's
    // (broken-scoping) /scan unreliable in the first place. See plan.
    res.status(400).json({ error: 'At least one set must be selected.' });
    return;
  }
  const config: SessionConfig = {
    gameId: Number(b.gameId),
    gameName: String(b.gameName),
    setIds,
    variant: String(b.variant),
    condition: b.condition ? String(b.condition) : settings.defaultCondition,
    thresholdCents: Number.isFinite(b.thresholdCents) ? Number(b.thresholdCents) : settings.defaultThresholdCents,
    minScore: Number.isFinite(b.minScore) ? Number(b.minScore) : settings.minScore,
    minGap: Number.isFinite(b.minGap) ? Number(b.minGap) : settings.minGap,
    location: String(b.location),
  };
  try {
    // Pre-warms the catalog + embeddings for every selected set (see session.ts) — can take
    // real time the first time a set is used (fetching + embedding every candidate), which is
    // why this is a real try/catch here rather than a fire-and-forget: a slow-but-working first
    // run on a new set is fine, a silently-hung request is not.
    res.json(await createSession(config));
  } catch (err) {
    console.error('[session/create]', err);
    res.status(502).json({ error: err instanceof Error ? err.message : 'Failed to prepare the selected set(s) — check the connection and try again.' });
  }
});

app.get('/api/session/:id', (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  res.json({
    session,
    cards: getCardsForSession(session.id),
    bulkBoxes: getBulkBoxesForSession(session.id),
  });
});

app.post('/api/session/:id/resume', (req, res) => {
  if (!requireSession(req, res)) return;
  res.json(resumeSession(req.params.id));
});

app.post('/api/session/:id/complete', (req, res) => {
  if (!requireSession(req, res)) return;
  res.json(completeSession(req.params.id));
});

app.post('/api/session/:id/bulk-box', (req, res) => {
  if (!requireSession(req, res)) return;
  res.json(openBulkBox(req.params.id, req.body?.label));
});

app.post('/api/session/:id/scan', upload.single('image'), async (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  if (!req.file) {
    res.status(400).json({ error: 'No image uploaded (multipart field "image").' });
    return;
  }
  try {
    const result = await scanCard(session.id, req.file.buffer);
    res.json(result);
  } catch (err) {
    if (err instanceof StallError) {
      // 503 signals the frontend to stop arming for the next card and show a retry banner —
      // the X1PRO is holding the card, waiting for a tone we're deliberately not sending
      // (plan Decision #12: never guess-route on a hard scan failure).
      res.status(503).json({ error: err.message, stalled: true });
      return;
    }
    console.error('[scan]', err);
    res.status(500).json({ error: 'Scan failed.' });
  }
});

app.get('/api/session/:id/export.csv', (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  // Rows excluded from the CSV (see export.ts) aren't surfaced here — HTTP header values
  // reject non-Latin1 characters (an em-dash in the reason string triggered ERR_INVALID_CHAR
  // in testing), and a file-download response is the wrong place to smuggle JSON regardless.
  // The frontend instead re-derives the same list from GET /api/session/:id's cards[].
  const { csv } = buildKeeperCsv(session);
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="keepers-${session.id}.csv"`);
  res.send(csv);
});

app.get('/api/session/:id/manifest.csv', (req, res) => {
  const session = requireSession(req, res);
  if (!session) return;
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="manifest-${session.id}.csv"`);
  res.send(buildManifestCsv(session));
});

// ══════════════════════ SET BUILDER MODE ══════════════════════
// Parallel to the session routes above, sharing only the catalog pickers (/api/games, /api/sets,
// /api/variants) and the upload middleware. See PRDs/card-sorter-set-builder.md.

/** Rarity vocabulary for a set — feeds the "exclude these rarities" picker at goal setup. */
/**
 * Rarity -> how many binder slots it would contribute, summed across every selected set.
 *
 * Distinct from /api/rarities, which returns bare names from the raw product list. This counts
 * through the same printed-number filter slot assignment uses, so the goal-creation preview can
 * state the real consequence of a selection — the trap being that "Exclude rarities" reads as
 * "collect these" and silently builds the exact inverse goal.
 */
app.get('/api/rarity-counts', async (req, res) => {
  const gameId = Number(req.query.game_id);
  const raw = String(req.query.set_ids ?? req.query.set_id ?? '');
  const setIds = raw.split(',').map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (!Number.isFinite(gameId) || setIds.length === 0) {
    res.status(400).json({ error: 'Missing/invalid game_id or set_ids query parameter.' });
    return;
  }
  try {
    res.json(await fetchRaritySlotCounts(gameId, setIds));
  } catch (err) {
    console.error('[rarity-counts]', err);
    res.status(502).json({ error: 'Failed to count rarities for those sets.' });
  }
});

app.get('/api/rarities', async (req, res) => {
  const gameId = Number(req.query.game_id);
  const setId = Number(req.query.set_id);
  if (!Number.isFinite(gameId) || !Number.isFinite(setId)) {
    res.status(400).json({ error: 'Missing/invalid game_id or set_id query parameter.' });
    return;
  }
  try {
    res.json(await fetchRarities(gameId, setId));
  } catch (err) {
    console.error('[rarities]', err);
    res.status(502).json({ error: 'Failed to determine rarities for that set.' });
  }
});

function requireGoal(req: express.Request, res: express.Response) {
  const goal = getGoal(req.params.id);
  if (!goal) {
    res.status(404).json({ error: `Goal ${req.params.id} not found` });
    return null;
  }
  return goal;
}

function requireScanSession(req: express.Request, res: express.Response) {
  const session = getScanSession(req.params.id);
  if (!session) {
    res.status(404).json({ error: `Scan ${req.params.id} not found` });
    return null;
  }
  return session;
}

// ══════════════════════ SCAN MODE ══════════════════════
// Photos now, identification later (by Claude, from the photos). See src/scan.ts.

/** Photos are full-resolution card crops, bigger than a recognition upload. */
const scanUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

app.post('/api/scan-session', (req, res) => {
  const location = typeof req.body?.location === 'string' ? req.body.location : '';
  if (!location.trim()) { res.status(400).json({ error: 'Location is required — it is stamped on every CSV row.' }); return; }
  res.json(createScanSession({ label: req.body?.label, location, condition: req.body?.condition }));
});

/** Everything about a scan: the session, every photo in stack order, and any identification. */
app.get('/api/scan-session/:id', (req, res) => {
  const session = requireScanSession(req, res);
  if (!session) return;
  res.json({ session, photos: getScanPhotos(session.id) });
});

app.post('/api/scan-session/:id/photo', scanUpload.single('image'), async (req, res) => {
  const session = requireScanSession(req, res);
  if (!session) return;
  if (!req.file) { res.status(400).json({ error: 'No image uploaded (multipart field "image").' }); return; }
  try {
    res.json(await addScanPhoto(session.id, req.file.buffer, typeof req.body?.clientRef === 'string' ? req.body.clientRef : null));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Could not store photo.' });
  }
});

app.post('/api/scan-session/:id/complete', (req, res) => {
  if (!requireScanSession(req, res)) return;
  res.json(setScanSessionStatus(req.params.id, 'complete'));
});

app.post('/api/scan-session/:id/resume', (req, res) => {
  if (!requireScanSession(req, res)) return;
  res.json(setScanSessionStatus(req.params.id, 'active'));
});

/** Body: { results: ScanResultInput[] } — see scan.ts. Resubmitting a seq replaces it. */
app.post('/api/scan-session/:id/results', async (req, res) => {
  const session = requireScanSession(req, res);
  if (!session) return;
  const results = req.body?.results;
  if (!Array.isArray(results) || results.some((r) => !r || !Number.isInteger(r.seq))) {
    res.status(400).json({ error: 'Body must be { results: [{ seq, categoryId, groupId, productId, printing?, condition?, note? }] }.' });
    return;
  }
  try {
    res.json(await saveScanResults(session.id, results));
  } catch (err) {
    console.error('[scan-results]', err);
    res.status(502).json({ error: err instanceof Error ? err.message : 'Could not save results.' });
  }
});

app.get('/api/scan-session/:id/export.csv', (req, res) => {
  const session = requireScanSession(req, res);
  if (!session) return;
  const { csv } = buildScanCsv(session.id);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="scan-${session.id.slice(0, 8)}.csv"`);
  res.send(csv);
});

/** The rows left out of export.csv (no SKU), as JSON — headers can't carry them; see export route above. */
app.get('/api/scan-session/:id/excluded', (req, res) => {
  const session = requireScanSession(req, res);
  if (!session) return;
  res.json(buildScanCsv(session.id).excluded);
});

app.get('/api/scan-photo/:id', (req, res) => {
  const img = getScanPhotoImage(Number(req.params.id));
  if (!img) { res.status(404).json({ error: 'No such photo.' }); return; }
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.send(img);
});

app.get('/api/scan-session/:id/deletion-impact', (req, res) => {
  if (!requireScanSession(req, res)) return;
  res.json(getScanDeletionImpact(req.params.id));
});

app.delete('/api/scan-session/:id', (req, res) => {
  if (!requireScanSession(req, res)) return;
  const impact = getScanDeletionImpact(req.params.id);
  deleteScanSession(req.params.id);
  res.json({ deleted: req.params.id, ...impact });
});

function requireGoalSession(req: express.Request, res: express.Response) {
  const session = getGoalSession(req.params.id);
  if (!session) {
    res.status(404).json({ error: `Goal session ${req.params.id} not found` });
    return null;
  }
  return session;
}

app.get('/api/goals', (_req, res) => {
  res.json(listGoals());
});

app.post('/api/goals', async (req, res) => {
  const body = req.body as Partial<GoalConfig>;
  if (!body?.gameId || !Array.isArray(body.setIds) || body.setIds.length === 0 || !body.variant) {
    res.status(400).json({ error: 'gameId, at least one setId, and a variant are required.' });
    return;
  }
  try {
    // Like POST /api/session, this pre-warms catalog + embeddings for every scoped set before
    // returning — near-instant on a set either mode has used before, up to ~90s on a new one.
    const goal = await createGoal({
      name: body.name?.trim() || 'Untitled goal',
      gameId: body.gameId,
      gameName: body.gameName ?? String(body.gameId),
      setIds: body.setIds,
      variant: body.variant,
      targetCopies: body.targetCopies ?? 1,
      excludedRarities: body.excludedRarities ?? [],
      binderRows: body.binderRows ?? 3,
      binderCols: body.binderCols ?? 3,
    });
    res.json(goal);
  } catch (err) {
    console.error('[goal-create]', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to create goal.' });
  }
});

app.get('/api/goals/:id', (req, res) => {
  const goal = requireGoal(req, res);
  if (!goal) return;
  res.json({ goal, sessions: listGoalSessions(goal.id) });
});

app.get('/api/goals/:id/progress', (req, res) => {
  if (!requireGoal(req, res)) return;
  res.json(getGoalProgress(req.params.id));
});

app.get('/api/goals/:id/missing', (req, res) => {
  if (!requireGoal(req, res)) return;
  res.json(getMissingList(req.params.id));
});

/**
 * The goal's full variant-scoped candidate pool, for the labelling view's search box.
 *
 * Served whole rather than as a query-filtered endpoint: a scoped pool is ~220 cards, which is a
 * single small response the client can filter instantly as you type. A search-as-you-type route
 * would mean a round trip per keystroke to do work the browser can do for free.
 *
 * Deliberately the SAME pool (getCandidatesForSets with the goal's variant) that recognition
 * scores against — labelling a frame as a card that isn't in the matcher's pool would create
 * ground truth the matcher could never possibly satisfy.
 */
app.get('/api/goals/:id/candidates', (req, res) => {
  const goal = requireGoal(req, res);
  if (!goal) return;
  const candidates = getCandidatesForSets(goal.setIds, goal.variant);
  res.json(candidates.map((c) => ({
    productId: c.productId, name: c.name, number: c.number, rarity: c.rarity, imageUrl: c.imageUrl,
  })));
});

app.post('/api/goals/:id/adjust', (req, res) => {
  if (!requireGoal(req, res)) return;
  const productId = Number(req.body?.productId);
  const delta = Number(req.body?.delta);
  if (!Number.isFinite(productId) || !Number.isInteger(delta) || delta === 0) {
    res.status(400).json({ error: 'productId and a non-zero integer delta are required.' });
    return;
  }
  try {
    res.json({ productId, owned: adjustGoal(req.params.id, productId, delta, req.body?.note) });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Adjustment failed.' });
  }
});

app.post('/api/goals/:id/complete', (req, res) => {
  if (!requireGoal(req, res)) return;
  res.json(completeGoal(req.params.id));
});

/** Clears progress and runs, keeps the goal and its configuration. POST rather than DELETE: the
 *  goal survives, and the response is the reopened goal so the client can re-render from it. */
app.post('/api/goals/:id/reset', (req, res) => {
  if (!requireGoal(req, res)) return;
  res.json(resetGoal(req.params.id));
});

app.delete('/api/goals/:id', (req, res) => {
  if (!requireGoal(req, res)) return;
  deleteGoal(req.params.id);
  res.json({ deleted: req.params.id });
});

/** dryRun defaults to TRUE — committing to goal state is opt-in. See goals.ts. */
app.post('/api/goals/:id/session', async (req, res) => {
  if (!requireGoal(req, res)) return;
  // Warm the recognizer first (see prepareGoalRun): a no-op for an already-warm goal, but a
  // goal made before its game changed recognizer needs its references built before card one.
  try {
    await prepareGoalRun(req.params.id);
  } catch (err) {
    console.error('[goal-session] prepare failed:', err);
    res.status(502).json({ error: 'Could not prepare this set for recognition. Check the connection and try again.' });
    return;
  }
  res.json(createGoalSession(req.params.id, req.body?.dryRun !== false));
});

app.get('/api/goal-session/:id', (req, res) => {
  const session = requireGoalSession(req, res);
  if (!session) return;
  res.json({ session, goal: getGoal(session.goalId), cards: getGoalCardsForSession(session.id) });
});

app.post('/api/goal-session/:id/resume', (req, res) => {
  if (!requireGoalSession(req, res)) return;
  res.json(resumeGoalSession(req.params.id));
});

app.post('/api/goal-session/:id/complete', (req, res) => {
  if (!requireGoalSession(req, res)) return;
  res.json(completeGoalSession(req.params.id));
});

app.post('/api/goal-session/:id/scan',
  // 'fullFrame' is the optional uncropped companion to 'image', sent only while sample
  // collection is on. One request rather than two so the pair can never be associated wrongly.
  upload.fields([{ name: 'image', maxCount: 1 }, { name: 'fullFrame', maxCount: 1 }]),
  async (req, res) => {
  const session = requireGoalSession(req, res);
  if (!session) return;
  const files = req.files as Record<string, Express.Multer.File[]> | undefined;
  const image = files?.image?.[0];
  const fullFrame = files?.fullFrame?.[0];
  if (!image) {
    res.status(400).json({ error: 'No image uploaded (multipart field "image").' });
    return;
  }
  try {
    const result = await scanGoalCard(session.id, image.buffer);
    // After the scan, never before: a sample is only meaningful once there's a card row to hang
    // it on, and a storage failure must not cost us the routing decision.
    if (fullFrame) {
      const w = Number(req.body?.frameW) || 0;
      const h = Number(req.body?.frameH) || 0;
      let crop: unknown = null;
      try { crop = req.body?.crop ? JSON.parse(req.body.crop) : null; } catch { /* keep null */ }
      saveCaptureSample(result.card.id, fullFrame.buffer, w, h, crop);
    }
    res.json(result);
  } catch (err) {
    if (err instanceof StallError) {
      // Same contract as the price-sorter's /scan: 503 tells the frontend to stop arming and
      // show a retry banner rather than guess-routing a card the machine is still holding.
      res.status(503).json({ error: err.message, stalled: true });
      return;
    }
    console.error('[goal-scan]', err);
    res.status(500).json({ error: 'Scan failed.' });
  }
});

/** Calibration export: the stored samples for a run, with the review strip's verdict attached.
 *  Read-only and separate from the run's own endpoints — this is A/B data, not run data. */
app.get('/api/goal-session/:id/samples', (req, res) => {
  if (!requireGoalSession(req, res)) return;
  res.json(getCaptureSamples(req.params.id));
});

/** Mirrors capture.js's cropRectPx()/_triggerCapture() in absolute pixels, clamped so a
 *  degenerate stored crop (a sample from before crop tracking, or a corrupt row) can't produce
 *  a zero-size sharp.extract() and 500 the labelling view. */
function sampleCropRectPx(frameW: number, frameH: number, crop: { left: number; top: number; width: number; height: number } | null) {
  if (!crop) return { left: 0, top: 0, width: frameW, height: frameH };
  const left = Math.max(0, Math.min(frameW - 1, Math.round(crop.left * frameW)));
  const top = Math.max(0, Math.min(frameH - 1, Math.round(crop.top * frameH)));
  const width = Math.max(1, Math.min(frameW - left, Math.round(crop.width * frameW)));
  const height = Math.max(1, Math.min(frameH - top, Math.round(crop.height * frameH)));
  return { left, top, width, height };
}

/**
 * Re-scores a stored full frame against its own goal's candidate pool — the labelling view's
 * "what did recognition actually see" panel. Deliberately re-crops and re-resizes to match
 * capture.js's _triggerCapture() (crop, then cap width at 640) rather than embedding the whole
 * stored frame, so the top-K shown is the SAME input production recognition scored, not an
 * easier full-card view that would make failures look better than they are.
 */
app.get('/api/capture-sample/:id/candidates', async (req, res) => {
  const id = Number(req.params.id);
  const k = Math.min(Math.max(Number(req.query.k) || 8, 1), 24);
  const ctx = getCaptureSampleContext(id);
  if (!ctx) {
    res.status(404).json({ error: 'No sample with that id.' });
    return;
  }
  try {
    const rect = sampleCropRectPx(ctx.frameW, ctx.frameH, ctx.crop);
    const w = Math.min(rect.width, 640);
    const h = Math.max(1, Math.round(w * (rect.height / rect.width)));
    const cropped = await sharp(ctx.frame).extract(rect).resize({ width: w, height: h }).toBuffer();

    const candidates = getCandidatesForSets(ctx.goal.setIds, ctx.goal.variant);
    // Same recognizer and orientation rule as the live scan, so the labelling view ranks what
    // routing saw.
    const { scored } = await rankCapture(cropped, candidates, ctx.goal.gameId);
    const byId = new Map(candidates.map((c) => [c.productId, c]));

    res.json({
      goalId: ctx.goal.id,
      goalName: ctx.goal.name,
      candidates: scored.slice(0, k).map((s) => {
        const c = byId.get(s.productId);
        return {
          productId: s.productId, score: s.score,
          name: c?.name ?? null, number: c?.number ?? null, imageUrl: c?.imageUrl ?? null,
        };
      }),
    });
  } catch (err) {
    console.error('[capture-sample/candidates]', err);
    res.status(500).json({ error: 'Could not score this sample.' });
  }
});

const LABEL_VERDICTS: CaptureLabelVerdict[] = ['card', 'not-a-card', 'not-in-set'];

/** Records ground truth for one stored frame — see capture_labels' doc in db.ts. Idempotent:
 *  re-labelling the same sample overwrites rather than accumulating (the labelling view's Undo
 *  is just calling this again with a different verdict). */
app.post('/api/capture-sample/:id/label', (req, res) => {
  const id = Number(req.params.id);
  const verdict = req.body?.verdict as CaptureLabelVerdict;
  if (!LABEL_VERDICTS.includes(verdict)) {
    res.status(400).json({ error: `verdict must be one of: ${LABEL_VERDICTS.join(', ')}` });
    return;
  }
  const productId = verdict === 'card' ? Number(req.body?.productId) : null;
  if (verdict === 'card' && !Number.isFinite(productId)) {
    res.status(400).json({ error: 'productId is required when verdict is "card".' });
    return;
  }
  saveCaptureLabel(id, verdict, productId);
  res.json({ ok: true });
});

app.get('/api/capture-sample/:id/frame', (req, res) => {
  const frame = getCaptureSampleFrame(Number(req.params.id));
  if (!frame) {
    res.status(404).json({ error: 'No sample frame with that id.' });
    return;
  }
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.send(frame);
});

app.get('/api/goal-session/:id/filing-list', (req, res) => {
  if (!requireGoalSession(req, res)) return;
  res.json(getFilingList(req.params.id));
});

app.get('/api/goal-session/:id/review', (req, res) => {
  if (!requireGoalSession(req, res)) return;
  res.json(getReviewStrip(req.params.id));
});

/** A price-run card's capture — stored only for cards recognition gave up on (session.ts). */
app.get('/api/card/:id/thumb', (req, res) => {
  const thumb = getCardThumb(Number(req.params.id));
  if (!thumb) {
    res.status(404).json({ error: 'No thumbnail stored for that card.' });
    return;
  }
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.send(thumb);
});

app.get('/api/goal-card/:id/thumb', (req, res) => {
  const thumb = getGoalCardThumb(Number(req.params.id));
  if (!thumb) {
    res.status(404).json({ error: 'No thumbnail stored for that card.' });
    return;
  }
  res.setHeader('Content-Type', 'image/jpeg');
  // Thumbnails are immutable once written — a card row's capture never changes.
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.send(thumb);
});

app.post('/api/goal-card/:id/void', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    res.status(400).json({ error: 'Invalid card id.' });
    return;
  }
  try {
    res.json(setGoalCardVoid(id, req.body?.voided !== false));
  } catch (err) {
    res.status(404).json({ error: 'Card not found.' });
  }
});

// ---- cross-session bulk search ----

app.get('/api/search', (req, res) => {
  const q = String(req.query.q ?? '').trim();
  if (!q) {
    res.status(400).json({ error: 'Missing required "q" query parameter.' });
    return;
  }
  res.json(searchBulkCards(q));
});

// ---- settings ----

/**
 * Unified run history across both modes.
 *
 * One endpoint rather than two because the page's job is chronological — "what did I run, and
 * when" — and interleaving two independently-sorted lists client-side would put the burden of
 * merging on every consumer. `kind` is what tells them apart.
 *
 * Artifact links are built here, not in the browser, so the page never has to encode which
 * exports exist for which mode; adding one later is a server change only.
 */
app.get('/api/runs', (_req, res) => {
  const price = listSessionSummaries().map((s) => ({
    kind: 'price' as const,
    id: s.session.id,
    gameId: s.session.gameId,
    title: s.session.gameName + ' · ' + s.session.variant + ' · ' + s.session.condition,
    status: s.session.status,
    dryRun: false,
    createdAt: s.session.createdAt,
    updatedAt: s.session.updatedAt,
    stats: [
      { label: 'scanned', value: s.total },
      { label: 'keepers', value: s.keepers },
      { label: 'bulked', value: s.bulked },
      { label: 'low-conf', value: s.lowConfidence },
      { label: 'boxes', value: s.bulkBoxes },
    ],
    artifacts: [
      { label: 'Keeper CSV', href: `/api/session/${s.session.id}/export.csv` },
      { label: 'Manifest CSV', href: `/api/session/${s.session.id}/manifest.csv` },
    ],
    // Not an artifact (those download): a page. Runs from before thumbnails existed still get the
    // timeline, which is the part that shows whether the misses came in bursts.
    evidenceHref: s.lowConfidence > 0 ? `/lowconf.html?session=${s.session.id}` : null,
    reviewable: 0,
  }));

  const builder = listAllGoalSessionSummaries().map((s) => ({
    kind: 'set-builder' as const,
    id: s.session.id,
    gameId: s.gameId,
    title: s.goalName + ' · ' + s.gameName,
    status: s.session.status,
    dryRun: s.session.dryRun,
    createdAt: s.session.createdAt,
    updatedAt: s.session.updatedAt,
    stats: [
      { label: 'scanned', value: s.total },
      { label: 'accepted', value: s.accepted },
      { label: 'low-conf', value: s.lowConfidence },
      { label: 'frames', value: s.samples },
    ],
    artifacts: [
      { label: 'Filing list', href: `/api/goal-session/${s.session.id}/filing-list` },
    ],
    evidenceHref: s.lowConfidence > 0 ? `/lowconf.html?goalSession=${s.session.id}` : null,
    // Drives the "N to review" affordance — see getLowConfidenceReview.
    reviewable: s.reviewable,
  }));

  const scans = listScanSessionSummaries().map((s) => ({
    kind: 'scan' as const,
    id: s.session.id,
    gameId: null,
    title: s.session.label + (s.session.location ? ' · ' + s.session.location : ''),
    status: s.session.status,
    dryRun: false,
    createdAt: s.session.createdAt,
    updatedAt: s.session.updatedAt,
    stats: [
      { label: 'photos', value: s.photos },
      { label: 'identified', value: s.identified },
      { label: 'unidentifiable', value: s.unidentified },
    ],
    artifacts: s.identified > 0 ? [{ label: 'Keeper CSV', href: `/api/scan-session/${s.session.id}/export.csv` }] : [],
    evidenceHref: null,
    reviewable: 0,
  }));

  res.json([...price, ...builder, ...scans].sort((a, b) => b.createdAt - a.createdAt));
});

/** Deletion cost for a run, so the confirm can state consequences rather than ask blindly. */
app.get('/api/session/:id/deletion-impact', (req, res) => {
  if (!requireSession(req, res)) return;
  res.json(getSessionDeletionImpact(req.params.id));
});

app.get('/api/goal-session/:id/deletion-impact', (req, res) => {
  if (!requireGoalSession(req, res)) return;
  res.json(getGoalSessionDeletionImpact(req.params.id));
});

/** Permanent. Both handlers cascade by hand — foreign_keys is off; see db.ts. */
app.delete('/api/session/:id', (req, res) => {
  if (!requireSession(req, res)) return;
  const impact = getSessionDeletionImpact(req.params.id);
  deleteSession(req.params.id);
  res.json({ deleted: req.params.id, ...impact });
});

app.delete('/api/goal-session/:id', (req, res) => {
  if (!requireGoalSession(req, res)) return;
  // Captured BEFORE the delete: afterwards the rows are gone and the response could not say what
  // it removed, which is the one thing worth reporting about an irreversible action.
  const impact = getGoalSessionDeletionImpact(req.params.id);
  deleteGoalSession(req.params.id);
  res.json({ deleted: req.params.id, ...impact });
});

/** End-of-run review: low-confidence captures where at least one candidate cleared minScore. */
app.get('/api/goal-session/:id/low-confidence', (req, res) => {
  if (!requireGoalSession(req, res)) return;
  res.json(getLowConfidenceReview(req.params.id));
});

/** ?game_id= picks whose recognition values and run defaults are read or written (see
 *  settings.ts GAME_SCOPED_KEYS). Without it, the shared values — which are Lorcana's. */
function settingsGameId(req: express.Request): number | null {
  const g = Number(req.query.game_id);
  return Number.isInteger(g) && g > 0 ? g : null;
}

app.get('/api/settings', (req, res) => {
  res.json(getPublicSettings(settingsGameId(req)));
});

app.put('/api/settings', (req, res) => {
  const error = validateSettingsPatch(req.body ?? {});
  if (error) { res.status(400).json({ error }); return; }
  const gameId = settingsGameId(req);
  updateSettings(req.body, gameId);
  res.json(getPublicSettings(gameId));
});

// ---- remote tuning (see tune.ts) ----
// Every route but session creation needs the session's token in X-Tune-Token. The phone page
// creates the session and shows the token; whoever is tuning gets it from the person at the rig.

function requireTune(req: express.Request, res: express.Response) {
  const s = getTuneSession(req.get('X-Tune-Token'));
  if (!s) res.status(401).json({ error: 'Unknown or expired tune token.' });
  return s;
}
function requireTuneJob(req: express.Request, res: express.Response) {
  const s = requireTune(req, res);
  if (!s) return null;
  const job = getTuneJob(s, Number(req.params.id));
  if (!job) { res.status(404).json({ error: 'No such job.' }); return null; }
  return { s, job };
}

app.post('/api/tune/session', (_req, res) => {
  res.json({ token: createTuneSession() });
});

app.get('/api/tune/state', (req, res) => {
  const s = requireTune(req, res);
  if (s) res.json(tuneState(s));
});

app.post('/api/tune/jobs', (req, res) => {
  const s = requireTune(req, res);
  if (!s) return;
  const error = validateTuneJob(req.body?.type, req.body?.params);
  if (error) { res.status(400).json({ error }); return; }
  res.json(addTuneJob(s, req.body.type as TuneJobType, req.body.params ?? {}));
});

app.post('/api/tune/jobs/:id/cancel', (req, res) => {
  const t = requireTuneJob(req, res);
  if (!t) return;
  cancelTuneJob(t.job);
  res.json(t.job);
});

/** Phone heartbeat: reports its state, receives the next job (or null). */
app.post('/api/tune/poll', (req, res) => {
  const s = requireTune(req, res);
  if (!s) return;
  res.json({ job: pollTune(s, req.body ?? {}) });
});

/** Phone, during a job. The reply carries the job's status so a cancel reaches the phone. */
app.post('/api/tune/jobs/:id/progress', (req, res) => {
  const t = requireTuneJob(req, res);
  if (!t) return;
  if (t.job.status === 'running') t.job.progress = req.body?.progress ?? null;
  res.json({ status: t.job.status, cancelRequested: t.job.cancelRequested });
});

app.post('/api/tune/jobs/:id/finish', (req, res) => {
  const t = requireTuneJob(req, res);
  if (!t) return;
  const status = req.body?.status;
  if (status !== 'done' && status !== 'failed' && status !== 'cancelled') { res.status(400).json({ error: 'bad status' }); return; }
  finishTuneJob(t.job, status, req.body?.result, typeof req.body?.error === 'string' ? req.body.error : null);
  res.json(t.job);
});

app.post('/api/tune/jobs/:id/photo/:idx', express.raw({ type: 'image/jpeg', limit: '400kb' }), (req, res) => {
  const t = requireTuneJob(req, res);
  if (!t) return;
  const error = putTunePhoto(t.s, t.job, Number(req.params.idx), Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
  if (error) { res.status(400).json({ error }); return; }
  res.json({ ok: true });
});

app.get('/api/tune/jobs/:id/photo/:idx', (req, res) => {
  const t = requireTuneJob(req, res);
  if (!t) return;
  const jpeg = getTunePhoto(t.s, t.job.id, Number(req.params.idx));
  if (!jpeg) { res.status(404).json({ error: 'No such photo.' }); return; }
  res.type('image/jpeg').send(jpeg);
});

const server = app.listen(PORT, () => {
  console.log(`card-sorter-app listening on port ${PORT}`);
});

/**
 * Graceful shutdown. Railway sends SIGTERM whenever a container is replaced, which is every
 * single deploy — without a handler, Node dies by signal and the platform reports an ordinary
 * handover as a crashed deployment. (Worse before this change: the start command wrapped the
 * app in `npm start`, and npm turns its child's SIGTERM into `npm error signal SIGTERM` plus a
 * non-zero exit, so a clean stop was indistinguishable from a real failure — see railway.json.)
 *
 * Closing the database is the part that actually matters, not just the exit code: better-sqlite3
 * runs in WAL mode (db.ts), and an abrupt kill leaves the write-ahead log un-checkpointed.
 * SQLite recovers on next open, but now that a mounted volume holds Set Builder goal progress —
 * the first state in this app that can't be refetched from an API — checkpointing on the way out
 * is worth the few lines.
 */
let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] ${signal} received — closing server and database`);
  server.close(async () => {
    // Tesseract runs in a worker thread; leaving it alive holds the event loop open and turns a
    // clean handover back into a SIGKILL-after-timeout, which is the exact failure this handler
    // exists to prevent. Awaited before the db close so a hung worker can't skip the checkpoint.
    try {
      await shutdownOcr();
    } catch (err) {
      console.warn('[shutdown] ocr worker close failed:', err instanceof Error ? err.message : err);
    }
    try {
      db.close(); // checkpoints the WAL
    } catch (err) {
      console.warn('[shutdown] db close failed:', err instanceof Error ? err.message : err);
    }
    process.exit(0);
  });
  // Don't let an in-flight scan (embedding a capture can take a second or two) hold the
  // container open past the platform's grace period — exit anyway rather than be SIGKILLed,
  // which would skip the checkpoint entirely.
  setTimeout(() => {
    console.warn('[shutdown] forced exit after grace period');
    process.exit(0);
  }, 8000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
