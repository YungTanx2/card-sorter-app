// Shared types for the card-sorter app. See the plan at
// ~/.claude/plans/familiarize-yourself-with-the-abstract-patterson.md for the recognition-layer
// rewrite (TCGTracking /scan -> self-hosted CLIP embedding matching + TCGCSV catalog), and
// ~/.claude/plans/sunny-whistling-abelson.md for the original Phase 1 architecture.

export type Decision = 'keeper' | 'bulk';

/**
 * Why a card was routed where it was. Distinguishes an intentional bulk call
 * (correctly priced below threshold) from a fail-safe bulk call (the app
 * wasn't sure) and from a hard scan failure — this is what makes the bulk
 * pile searchable/auditable rather than just a black box.
 */
/**
 * 'not-a-card' is distinct from 'low-confidence': low-confidence means "recognized something,
 * couldn't pick between candidates"; not-a-card means "didn't even clear the floor for THIS being
 * a card at all". The client-side presence check (capture.js) is the real fix for phantom
 * captures of bare platform — this is a backstop for whatever gets past it (a stray object, a
 * hand in frame, a rig whose baseline is stale). Kept as its own reason rather than folded into
 * low-confidence so the manifest can tell the two apart.
 */
export type DecisionReason = 'above-threshold' | 'below-threshold' | 'low-confidence' | 'not-a-card' | 'scan-error' | 'signal-conflict';

export type SessionStatus = 'active' | 'stalled' | 'complete';

/** One candidate card in a session's scope, resolved once from TCGCSV at session creation
 *  and cached (tcgcsv.ts) — this is the full "known cards" list the embedding matcher scores
 *  a capture against. Not a live API response shape; a local, pre-warmed record. */
export interface CandidateCard {
  productId: number;
  name: string;
  number: string | null; // e.g. "125/207" (Lorcana/Pokemon/Magic) or "OP07-001" (One Piece/Digimon)
  rarity: string | null;
  imageUrl: string | null; // TCGCSV reference photo — embedding source AND the CSV export's Photo URL
  setId: number;
  setName: string;
}

/** One (productId, printing) price row from TCGCSV's /prices — unlike TCGTracking's SKU matrix,
 *  TCGCSV does not split price by condition (it's a blended market rate per printing). */
export interface TCGCSVPrice {
  subTypeName: string; // "Normal" | "Holofoil" | "Cold Foil" | ... — equivalent of session.variant
  marketPrice: number | null;
  lowPrice: number | null;
}

/** A candidate's cosine-similarity score against a captured photo. score is in [-1, 1]
 *  (in practice ~0.4-0.95 for CLIP on card photos) — NOT the old 0-100 TCGTracking scale. */
export interface EmbeddingMatch {
  productId: number;
  score: number;
}

/**
 * TCGTracking-sourced types (ProductSku/ProductDetail/ProductCacheRow) — kept narrowly for
 * one purpose after the recognition-layer rewrite: TCGCSV's free API has no real TCGPlayer
 * SKU id (only productId), but the CSV export's "TCGplayer Id" column needs one for
 * TCGTracking's bulk import to actually work. TCGTracking's own /products/{id} still has
 * it. So this path stays alive, called once per CONFIDENT KEEPER (not per scan, not per
 * candidate) purely to resolve the real sku_id — see session.ts's resolveSkuForKeeper().
 */
export interface ProductSku {
  sku_id: number;
  product_id: number;
  condition_name: string; // "Near Mint" | "Lightly Played" | ...
  variant_name: string;   // "Normal" | "Holofoil" | "Reverse Holofoil" | "Cold Foil" | ...
  language_name: string;
  market_price: string | number | null;
  lowest_price?: string | number | null;
}

export interface ProductDetail {
  success: boolean;
  product_id: number;
  product: {
    product_id: number;
    category_id: number;
    group_id: number;
    name: string;
    ext_number: string | null;
    ext_rarity: string | null;
    set_name: string;
    set_abbr: string;
    market_price: string | number | null;
    category_name: string;
    image_url: string | null;
  };
  skus: ProductSku[];
  sku_dimensions: {
    variants: { id: number; name: string }[];
    conditions: { id: number; name: string }[];
    languages: { id: number; name: string }[];
  };
}

/** Cached product record — populated lazily from /products/{id}, persists across runs (see db.ts). */
export interface ProductCacheRow {
  product_id: number;
  name: string;
  set_id: number;
  set_name: string;
  number: string | null;
  rarity: string | null;
  market_price: number | null; // blended TCGPlayer market_price — last-resort pricing fallback
  image_url: string | null;
  skus_json: string; // JSON.stringify(ProductSku[])
  fetched_at: number;
}

export interface SessionConfig {
  gameId: number;   // TCGCSV categoryId — same numbering TCGTracking used (71=Lorcana, 3=Pokemon, ...)
  gameName: string;
  /** REQUIRED, >=1 groupId (TCGCSV's set id). Unscoped runs are no longer supported: the
   *  embedding matcher scores a capture against every candidate in scope, so an unscoped
   *  session would mean matching against the whole game's catalog — exactly the unbounded
   *  search that made TCGTracking's (broken-scoping) /scan unreliable in the first place. */
  setIds: number[];
  variant: string;        // TCGCSV subTypeName, e.g. "Normal", "Cold Foil", "Holofoil" — declared for the whole run
  condition: string;      // stamped onto the CSV export's Condition column; TCGCSV prices aren't split by condition
  thresholdCents: number; // keeper if price >= this
  minScore: number;       // confidence gate — cosine similarity in [-1, 1], NOT the old 0-100 scale
  minGap: number;         // confidence gate: top score - runner-up score, same scale as minScore
  location: string;       // TCGTracking location string for this run's keepers, e.g. "A-1-A"
}

export interface Session extends SessionConfig {
  id: string;
  status: SessionStatus;
  createdAt: number;
  updatedAt: number;
  currentBulkBoxId: number | null;
}

export interface CardRecord {
  id: number;
  sessionId: string;
  seq: number;
  productId: number | null;
  skuId: number | null; // resolved via TCGTracking /products/{id}, only for keepers — see ProductSku doc above
  name: string | null;
  score: number | null;         // cosine similarity in [-1, 1] against the top candidate
  runnerUpScore: number | null; // cosine similarity against the #2 candidate
  /** WHICH card came second, not just how close it was. A gap below minGap is the single most
   *  common failure mode, and without the runner-up's identity the manifest cannot distinguish
   *  "lost to its own separately-listed foil printing" from "lost to a genuinely similar card" —
   *  the first is a catalog problem, the second a capture problem, and they need opposite fixes. */
  runnerUpProductId: number | null;
  runnerUpName: string | null;
  priceCents: number | null;
  decision: Decision;
  reason: DecisionReason;
  /** Which signal identified this card — see MatchSource. Null when nothing did. */
  matchSource: MatchSource | null;
  ocrSim: number | null;
  ocrRaw: string | null;
  bulkBoxId: number | null;
  scannedAt: number;
  /** A capture thumbnail is stored (unrecognized cards only) — GET /api/card/:id/thumb. */
  hasThumb: boolean;
}

export interface BulkBox {
  id: number;
  sessionId: string;
  label: string;
  openedAt: number;
  cardCount: number;
}

// ══════════════════════════ SET BUILDER MODE ══════════════════════════
// A different question asked of the same capture: not "is this worth money?" but "does this
// advance a set I'm building?". Shares the recognition layer (embeddings.ts + tcgcsv.ts) and
// nothing else — no pricing, no SKUs, no TCGTracking. See PRDs/card-sorter-set-builder.md.

/** Where a scanned card physically goes. Two piles, matching the X1PRO's two bins. */
export type GoalOutcome = 'needed' | 'extra';

/**
 * Why a card went where it did. The distinction that matters most is `low-confidence` vs
 * `slot-filled`: both send the card to the extras pile, but only the latter means we actually
 * know what it was. A low-confidence card leaves the goal still reporting that slot missing,
 * which is what makes the failure self-healing — you'll re-run the pile and get another shot.
 */
/** 'not-a-card' — see DecisionReason's doc; same distinction, same reasoning, applies here too. */
export type GoalReason = 'fills-slot' | 'slot-filled' | 'excluded-rarity' | 'not-a-set-slot' | 'low-confidence' | 'not-a-card' | 'signal-conflict';

/**
 * Which signal identified the card. Recorded on every row so a run's manifest shows not just what
 * was decided but WHICH evidence decided it — the two signals fail on disjoint cards, so a shift
 * in this distribution is the earliest visible sign that one of them has degraded.
 *
 * 'both' is the healthy majority case: embedding and OCR independently agreed.
 */
export type MatchSource = 'clip' | 'ocr' | 'both';

export type GoalStatus = 'active' | 'complete';

export interface GoalConfig {
  name: string;
  gameId: number;
  gameName: string;
  /** REQUIRED, >=1 groupId — same reasoning as SessionConfig.setIds: the matcher scores against
   *  every candidate in scope, so an unscoped goal means matching the whole game's catalog. */
  setIds: number[];
  /** TCGCSV subTypeName. A goal is scoped to ONE printing because recognition structurally
   *  cannot distinguish them (same productId, same reference image) — so a true Pokemon master
   *  set is 2-3 goals and the operator pre-splits foils by eye. */
  variant: string;
  /** 1 = master set, 4 = play set. One flat number for the whole goal. */
  targetCopies: number;
  /** Rarities that don't count toward this goal at all — removed from the binder layout, not
   *  left as permanent holes. Without this, a targetCopies=4 play-set goal would demand four
   *  Enchanteds forever and route every chase card to the needed pile run after run. */
  excludedRarities: string[];
  binderRows: number;
  binderCols: number;
}

export interface Goal extends GoalConfig {
  id: string;
  status: GoalStatus;
  createdAt: number;
  updatedAt: number;
}

export interface GoalSession {
  id: string;
  goalId: string;
  /** When true, scans are logged and reviewable but do NOT count toward the goal. The gate that
   *  lets set mode ship before recognition has been validated on physical cards. */
  dryRun: boolean;
  status: SessionStatus;
  createdAt: number;
  updatedAt: number;
}

export interface GoalCard {
  id: number;
  goalSessionId: string;
  goalId: string;
  seq: number;
  productId: number | null;
  name: string | null;
  number: string | null;
  score: number | null;         // cosine similarity in [-1, 1]
  runnerUpScore: number | null;
  /** See CardRecord.runnerUpProductId — same reasoning, same diagnostic value. */
  runnerUpProductId: number | null;
  runnerUpName: string | null;
  outcome: GoalOutcome;
  reason: GoalReason;
  /** Which signal identified this card — null when nothing did (low-confidence, not-a-card). */
  matchSource: MatchSource | null;
  /** OCR's fuzzy title similarity in [0, 1], or null when OCR produced no read at all. Kept on
   *  every row, including ones the embedding decided, so a disagreement is diagnosable after
   *  the fact rather than only in the logs. */
  ocrSim: number | null;
  /** Exactly what Tesseract returned. The single most useful field when an OCR miss needs
   *  explaining — "it read MULAN as MUIAN" is actionable in a way a similarity score is not. */
  ocrRaw: string | null;
  /** Set by the review strip when a capture turns out not to match the card it filled. Voiding
   *  is the only way a slot un-fills, and the derived count follows automatically. */
  voided: boolean;
  /** Frozen at insert time from the session's dryRun flag — see db.ts. Derived state is only
   *  safe when its inputs are immutable. */
  countsTowardGoal: boolean;
  hasThumb: boolean;
  scannedAt: number;
}

/** One binder pocket: a candidate card plus how many copies of it the goal currently has. */
export interface GoalSlot {
  productId: number;
  name: string;
  number: string | null;
  rarity: string | null;
  imageUrl: string | null;
  setId: number;
  setName: string;
  page: number;
  pocket: number;
  owned: number;
  target: number;
}

export interface CsvColumnMapping {
  header: string;
  /**
   * Field name pulled from the export row (see export.ts ExportRow), or '' for a
   * blank column. Kept as plain strings (not a union) so this stays editable from
   * config/settings.json or the settings UI without a code change — the actual
   * TCGTracking import column contract is undocumented, so this must be tunable.
   */
  field: string;
}

export interface AppSettings {
  /** Cosine similarity in [-1, 1] (typically ~0.4-0.95 for CLIP on real card photos), NOT the
   *  old 0-100 TCGTracking scale. Defaults below come from the 2026-08-05 Phase A embedding
   *  harness run (scripts/embedding-harness.ts): 5/6 real photos correct, correct-match scores
   *  0.74-0.88 with gaps 0.03-0.17; the one miss scored 0.82 but with gap only 0.02 — below
   *  every genuine match's gap. minGap is the more reliable signal on this evidence. Still only
   *  n=6 from one set — a real dry run should retune these, not just trust the starting point. */
  minScore: number;
  minGap: number;
  /**
   * Server-side backstop for phantom captures — see DecisionReason's 'not-a-card' doc. The
   * client-side presence check in capture.js is the real fix (it prevents the capture, and
   * therefore the tone, entirely); this only relabels whatever slips past it — a session with no
   * baseline configured, or a baseline made stale by a crop change. Deliberately NOT
   * session/goal-scoped like minScore/minGap: it is a floor beneath "is this even a card", not a
   * per-run recognition tuning knob.
   *
   * IMPORTANT: this reason never changes ROUTING. recordBulk()/record() always send the card to
   * bulk/extras regardless of which DecisionReason is attached — 'not-a-card' vs 'low-confidence'
   * is purely a manifest label for diagnosis. That is what makes 0.60 an acceptable choice despite
   * one known false-positive case: CFSortingRun2 had 7 phantom captures scored 0.54-0.56 (cleanly
   * separated from the run's real distribution, whose p10 was 0.715), but sample 53 in that same
   * run was a genuine Location card — whose reference art is landscape while the machine feeds it
   * portrait (see [[project_tcg-card-sorter]] "Fix Location cards") — scored 0.5717, just under
   * this floor. Until that orientation bug is fixed, Location cards will be labelled
   * 'not-a-card' instead of 'low-confidence' in the manifest; they still land in the correct pile
   * either way. Revisit this value once Location scores recover.
   */
  minCardScore: number;
  /**
   * OCR peer signal (src/ocr.ts). Reads the printed title and resolves it against the same
   * variant-scoped candidate pool the embedding matcher uses.
   *
   * ocrMinSim 0.80 comes from the 57-frame labelled corpus of the 2026-08-17 dry run, where it
   * was the loosest threshold that still held 100% rescue precision:
   *
   *     sim>=0.90   4 rescued, 0 wrong      sim>=0.80  13 rescued,  0 wrong
   *     sim>=0.85   9 rescued, 0 wrong      sim>=0.75  15 rescued,  1 wrong  <- precision breaks
   *
   * Overall that moved the gate from 56% recall / 97% precision to 79% / 98%. Caveat worth
   * keeping in view: 13 rescues with zero errors cannot distinguish 100% precision from ~80% —
   * the 95% lower bound is around 75%. Tighten to 0.85 at the first sign of a wrong route.
   *
   * ocrEnabled is a kill switch, not a tuning knob. Turning it off restores exact pre-OCR
   * behaviour, which is what makes this safe to ship before the foil-glare case has been
   * measured (a Cold Foil run is still untested — see [[project_tcg-card-sorter]]).
   */
  ocrEnabled: boolean;
  ocrMinSim: number;
  /**
   * Titles shorter than this are excluded from the OCR index entirely. Fuzzy substring matching
   * will find a low-distance window for a 4-character title inside almost any noise — during the
   * feasibility run "RAHR" was confidently matched against reads that contained no letters from
   * it at all. 6 keeps every real card name while removing that whole failure class.
   */
  ocrMinTitleChars: number;
  /**
   * Rotate the card upright and crop to it before CLIP (src/straighten.ts). Off by default until a
   * full-resolution dry run confirms the offline result, which was measured on 200px thumbnails
   * (Hyper/sr run: confident 63% -> 82%, 230 of 232 checked right). OCR always reads the
   * unstraightened capture; thumbnails keep it too, so the review strip still shows what was shot.
   */
  straightenEnabled: boolean;
  /**
   * Which recognizer ranks captures for this game (src/recognize.ts). 'clip' is the original
   * embedding matcher. 'template' (src/template.ts) correlates tiny high-passed reference images
   * against the capture; it exists for the Zeta Secret Lair, where it took exact top-1 from 55 to
   * 109 of 114 labelled rig frames and wrong accepts from 9 to 0. Magic defaults to 'template';
   * Lorcana stays on 'clip' (template matching is untested on it).
   */
  recognizer: 'clip' | 'template';
  /**
   * The template recognizer's gate, on ITS scale (Pearson correlation, not cosine). From the
   * 114-frame Zeta corpus: every wrong top-1 scored <= 0.356 with a lead <= 0.023, while right ones
   * mostly lead by >= 0.045. A 0.035 lead accepted ~106/114 with no wrong accepts. templateMinScore
   * doubles as the not-a-card floor for template runs.
   */
  templateMinScore: number;
  templateMinGap: number;
  defaultThresholdCents: number;
  defaultCondition: string;
  captureIntervalMs: number;
  stableFrames: number;
  frameDiffThreshold: number;
  /**
   * Confirmation gate (public/capture.js). Once stableFrames quiet ticks have passed, the frame
   * is compared against an ANCHOR taken at the start of that quiet window rather than against
   * the previous tick, and the capture only happens if they still match.
   *
   * The long baseline is the point. frameDiffThreshold only asks "did it move in the last
   * captureIntervalMs", so a card creeping into position stays under it on every tick while
   * travelling a long way overall — which is how scans were firing mid-placement. Comparing
   * across the whole window is the only way to see that drift.
   */
  confirmMinSpanMs: number;   // minimum anchor age before confirming; below this we wait
  confirmMaxDrift: number;    // mean abs gray diff vs anchor still considered "at rest"
  confirmMaxAttempts: number; // failed confirmations before stalling as 'unsettled'
  /**
   * Card-presence gate (public/capture.js). The confirmation gate above proves the scene stopped
   * MOVING; this proves something is actually there. An empty platform is perfectly still, so
   * without this a capture fires into the gap between one card leaving and the next arriving.
   *
   * Measured on CFSortingRun2: 7 of 178 scans fired 2.75-2.99s after the previous one against a
   * 4.21s median, all scoring 0.54-0.56. Because the machine holds until it hears a tone, each of
   * those toned on nothing and the arriving card was then ejected unscanned.
   *
   * A NOTE ON WHY THERE IS NO SERVER-SIDE SCORE FLOOR to back this up: it looked obvious (the
   * phantom scores sat in a clean 0.54-0.56 band) until a real Location card — Ring of Stones,
   * capture sample 53 — was measured at 0.5717. Real cards and phantoms overlap on score, so any
   * floor that catches the phantoms also rejects legitimate cards. The client-side check is not a
   * convenience here; it is the only place the two are separable.
   *
   * emptyPlatformBaseline is a base64 64x48 grayscale sample of the bare platform, captured in
   * Calibrate. emptyPlatformCrop records the crop it was taken under — a baseline describes one
   * region of the frame, so it is discarded rather than trusted if the capture window has moved.
   */
  emptyPlatformBaseline: string | null;
  /** The crop geometry as getCrop() returns it — NOT the vpos setting. */
  emptyPlatformCrop: { left: number; top: number; width: number; height: number } | null;
  /** Mean abs grayscale difference from the baseline below which we call it "no card". */
  cardPresenceMinDiff: number;
  hopperEmptyTimeoutMs: number;
  scanMaxRetries: number;
  scanRetryBackoffMs: number;
  cacheTtlHours: number;
  csvColumns: CsvColumnMapping[];
  /**
   * Per-game recognition and run-default values, keyed by TCGCSV categoryId as a string. Only the
   * keys in GAME_SCOPED_KEYS (settings.ts) may appear. A game with no entry (Lorcana, and the
   * games nobody runs) uses the top-level values, so Lorcana's behaviour is exactly what it was
   * before Magic existed. Never sent to or accepted from the browser as a whole — the API scopes
   * reads and writes with ?game_id= instead (see settings.ts).
   */
  gameOverrides: Record<string, Partial<AppSettings>>;
  /**
   * Client-side capture crop, as two slider values the frontend maps to a crop rectangle
   * (see public/index.html's getCrop()) — NOT raw fractions, so the crop math lives in one
   * place. Default 100/51 reproduces the exact crop validated in the 2026-08-04 calibration
   * run (scripts/calibrate.ts): full uncropped frames scored 0/3 correct against real
   * TCGTracking /scan calls, cropped-to-card scored 2/3 with a clean score/gap separation.
   * The server never interprets these — it only stores/returns them like any other setting.
   */
  captureCropZoomPct: number; // 100 = the validated default crop; sliders run roughly 50-150
  captureCropVPosPct: number; // 0 = crop touches top of frame, 100 = touches bottom
  /**
   * Audio cues (public/audio.js). Purely client-side like the crop knobs above — the server
   * stores and returns them, never interprets them.
   *
   * These matter beyond operator feedback: the X1PRO routes on an audio cue it has been taught
   * ("Sound Learn"), so in Phase 2 these same tones become the machine's control signal. The
   * cues are synthesized rather than sampled specifically so that retuning is a settings edit.
   */
  soundEnabled: boolean;
  soundVolume: number; // 0-1, master gain
  /**
   * Which sound pack the decision cues use.
   *
   * `machine` plays the X1PRO's own tones, taken from the vendor's operating-instructions page
   * where they're published for teaching the machine ("Sound Learn") and stored in
   * `public/sounds/`. Measured: HIGH VALUE is a pure 2000Hz sine, NORMAL a pure 1000Hz sine,
   * both ~0.6s, everything else under 4% of peak — one octave apart with no harmonic clutter,
   * which is what makes them easy for a cheap mic and a threshold detector to tell apart.
   *
   * `synth` plays a double woodblock knock for accept (E5 -> C#5, dry, 207ms) against a low
   * ringing bell for reject (G4 -> E4, 602ms).
   *
   * Two rules came out of nine configurations, logged in full above lowBell() in audio.js.
   *
   * ONE cue must RING and the other must not. Two percussive cues have been refused by Sound
   * Learn twice, the second time differing in strike count, mode ratios, register and mallet;
   * only a ringing partner has ever got past the teach step.
   *
   * TWO, in every pairing that did teach, the HIGHER cue is the one that was then misread during
   * runs — nine rows, no exceptions, and not a matter of absolute pitch either, since 932Hz
   * failed as the higher cue of its pair while 941Hz worked as the lower cue of its. The reject
   * bell is deliberately pitched BELOW the woodblock to test that, since the woodblock has been
   * the lower cue in every experiment so far and its reliability has never been separated from
   * its position.
   *
   * Everything sits between 300 and 941Hz. A micro-speaker is efficient only near its ~600-900Hz
   * resonance and rolls off on both sides: above it killed every high cue tried, below it killed
   * a 98Hz gong that could not be heard across a room.
   *
   * It is NOT what the machine was taught unless you teach it — which this rig now has. Sound
   * Learn was trained on this pack directly, so 941/1477 are not in play while it is selected,
   * and the cues themselves are the templates.
   *
   * The two cues are deliberately DIFFERENT KINDS OF OBJECT, and that constraint was learned the
   * hard way. A build in which the accept cue was the reject cue transposed up — same mode
   * structure, same envelope, durations within 40ms, energy within 1% — was refused by Sound
   * Learn as too similar without being asked to run, even with register, contour, strike timing
   * and mallet filter all separated. Whatever its check measures, it is not the fundamental.
   *
   * So four things are held apart, each asserted in `scripts/tone-config-test.js`: mode structure
   * (bell ratios 2.76x/5.40x against block ratios 3.45x/4.36x), envelope length (600ms against
   * 207ms), strike transient (lowpass against highpass), and register (no partial of one within
   * 15% of any partial of the other). The full experiment log is above WOODBLOCK_MODES in
   * audio.js.
   *
   * NOTE a layered pack (tones for the machine, these on top) is not straightforward: the tones
   * pack's own 941Hz cue was driven to the same band by the same physics, so the two would be
   * competing for the same narrow range of frequencies the machine can actually hear.
   */
  soundPack: 'machine' | 'synth' | 'tones';
  /**
   * The `synth` pack's two cues, tunable from the Sound check panel's sliders.
   *
   * Each cue is TWO strikes falling a minor third, so one pitch and one gain describe it and the
   * second strike is derived (`SYNTH_STEP` / `SYNTH_TAIL` in audio.js). There was never an
   * independent second pitch, so the two-slider-per-cue UI is exact rather than a simplification.
   *
   * The shipped values are the configuration that sorted 240 cards with 39 keepers and zero
   * misroutes. `audio.SYNTH_VALIDATED` holds the same four numbers for the panel's Restore button.
   *
   * ⚠ KEEP BOTH PITCHES AT OR UNDER ~660Hz. Every pitch at or below 659Hz has worked on this rig
   * and every one at or above 784Hz has been misread about half the time, over ten configurations.
   * The sliders clamp to 300-900Hz rather than 660 so the band stays explorable, and
   * `synthCeilingRisk()` flags anything above it live while you drag. Gains clamp at 0.55, where
   * the louder cue starts summing over unity and clipping — which is silent, and makes the cue a
   * different sound from the one Sound Learn was taught.
   *
   * Changing any of these REQUIRES a Sound Learn re-teach: the machine holds templates, not
   * settings, so a saved-but-untaught cue routes every card backwards.
   */
  synthAcceptHz: number;
  synthAcceptGain: number;
  synthRejectHz: number;
  synthRejectGain: number;
  /**
   * Frequencies for the 'tones' pack, in Hz. Settings rather than constants because the right
   * pair is a property of the rig, not of the software — the X1PRO's Sound Learn rejected both
   * the vendor's own 1000/2000Hz pair and the synth cues as "too close" on this hardware, so
   * retuning must not require a deploy.
   *
   * Two rules when changing them. Keep both in roughly 800-2500Hz, where a phone micro-speaker
   * is efficient. And keep them NON-HARMONIC: a phone speaker at volume produces several percent
   * 2nd-harmonic distortion, so a 1000/2000Hz pair means the lower tone physically emits the
   * upper one. Defaults are DTMF frequencies, a set designed so no frequency is an integer
   * multiple of another. public/audio.js harmonicRisk() checks a pair and the Sound check panel
   * shows its verdict.
   */
  /**
   * ⚠ ACCEPT IS THE LOWER TONE (941Hz) AND REJECT THE HIGHER (1477Hz). That looks backwards and is
   * deliberate. The high cue is the one this rig drops, and the machine only has two bins, so the
   * dropout has to land SOMEWHERE — better that it puts a bulk card in the small keeper pile, which
   * you check against the manifest in seconds, than a keeper into forty-odd bulk cards. It also
   * puts the rarest and highest-stakes decision on the tone that has never once failed.
   *
   * Changing this mapping means re-teaching the machine via Sound Learn, and means swapping
   * toneAcceptGain/toneRejectGain with it — see those.
   */
  toneAcceptHz: number;
  toneRejectHz: number;
  /** How long each tone holds, in ms. Must be comfortably shorter than toneSettleMs, or the run
   *  re-arms while the tone is still sounding — the pages guard this, but keep it sane anyway.
   *  Acts as the fallback for toneAcceptMs / toneRejectMs when those are unset. */
  toneDurationMs: number;
  /**
   * Per-cue level (0.05-1) and length (ms), because the speaker's response is NOT FLAT: the two
   * cues leave here equally loud and arrive at the machine's microphone unequally loud.
   *
   * Every failure this rig has produced — five configurations, teaching and detection alike — has
   * been a failure to hear the HIGHER tone, never the lower, and never the two being confused for
   * each other in both directions. A micro-speaker's output falls off steeply above its resonance,
   * the low tone's harmonics land in-band while the high tone's do not, and a cheap mic rolls off
   * high as well; so an unsure detector always falls toward the low tone's richer template.
   *
   * ⚠ THESE COMPENSATE THE SPEAKER, SO THEY BELONG TO THE FREQUENCY, NOT TO THE DECISION. Swap
   * which tone carries which decision and these must swap too, or the boost lands on the cue that
   * never needed it. audio.js levelRisk() checks that invariant and the Sound check panel shows it.
   *
   * soundVolume is the master and moves both together; it cannot express the difference.
   */
  toneAcceptGain: number;
  toneRejectGain: number;
  toneAcceptMs: number;
  toneRejectMs: number;
  /**
   * Fade in/out of a `tones` cue, in ms. The single most important detection parameter here.
   *
   * A setting rather than a constant because this rig has now refuted several tone
   * recommendations, and retuning must not need a deploy.
   *
   * WHY IT MATTERS: the machine misreads the accept cue as reject specifically when it reacts
   * EARLY. A gentle fade radiates less onset transient — the ~600-900Hz ring a speaker cone makes
   * when accelerating from rest, which is IDENTICAL on both cues and therefore carries no
   * information — and it delays the point at which the cue is loud enough to trigger a detector at
   * all, so the detector is more likely to be measuring steady state.
   *
   * ⚠ THE VALUE ONLY MEANT WHAT IT SAYS FROM 2026-08-27 ONWARD. Until then audio.js faded with
   * exponentialRampToValueAtTime over a 5000x range, which is so back-loaded that the effective
   * 10-90% rise was about a QUARTER of the nominal figure (25ms -> 6.4ms, 60ms -> 15.5ms) with a
   * peak slope 8.5x that of an equivalent linear fade. Raising this setting 25 -> 60 therefore
   * bought ~9ms of real softening, which is why it appeared to do nothing. It is now a raised
   * cosine, zero-slope at both ends. Any tuning history from before that date is not comparable.
   *
   * At >= 60ms the onset is taken to be gentle enough that a cue may sit INSIDE the resonance band
   * — which is what lets the pair go back to 941/1477, the only pair Sound Learn has accepted.
   * See audio.js resonanceRisk() for why avoiding the band was the wrong trade.
   */
  toneRampMs: number;
  /**
   * How long a decision is held — banner shown, cue ringing — before the rig re-arms for the
   * next card. Was a duplicated hardcoded 700ms in both mode pages; it becomes a real setting
   * here because Phase 2 makes it the window the X1PRO has to hear a tone and route, which is a
   * physical property of the machine rather than a UI preference.
   */
  toneSettleMs: number;
  /**
   * Burst pause: stop the run when at least lowConfBurstCount of the last lowConfBurstWindow cards
   * were unrecognized (low-confidence, signal-conflict or not-a-card). Misses on this rig come in
   * stretches when something about the setup goes wrong (2026-12-12: 12/40 and 16/40 in two
   * stretches of a run that was otherwise ~3%), and an unattended run keeps sending sellable cards
   * to bulk for as long as the stretch lasts. 8 of 12, replayed over 47 past runs, never fires on
   * the good December runs and fires 4 times on that one. lowConfBurstCount 0 turns it off.
   */
  lowConfBurstWindow: number;
  lowConfBurstCount: number;
}
