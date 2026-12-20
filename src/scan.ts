import crypto from 'crypto';
import sharp from 'sharp';
import { db } from './db';
import { ExportFieldValues, renderKeeperCsv } from './export';
import { resolvePriceCents } from './session';
import { fetchCategories, fetchSets, getCatalogRow, getPricesForProduct, prewarmSet } from './tcgcsv';
import { getProductCached } from './tcgtracking';

/**
 * Scan mode: photograph a pile, identify it later.
 *
 * The run itself is deliberately dumb (feed, photograph, route every card to one bin) because
 * identification is done afterwards by Claude looking at the photos. That works for any TCG,
 * including games this app has no catalog or recognizer for, and needs no per-set setup before a
 * run. The output is the same keeper CSV the price sorter writes (export.ts renderKeeperCsv).
 *
 * The photo's seq is its position in the output stack. That is the only link between a CSV row
 * and a physical card, so photos are numbered in the order the server receives them, one at a time.
 */

export interface ScanSession {
  id: string; label: string; location: string; condition: string;
  status: 'active' | 'complete'; createdAt: number; updatedAt: number;
}

interface ScanSessionRow {
  id: string; label: string; location: string; condition: string;
  status: 'active' | 'complete'; created_at: number; updated_at: number;
}

const toSession = (r: ScanSessionRow): ScanSession => ({
  id: r.id, label: r.label, location: r.location, condition: r.condition,
  status: r.status, createdAt: r.created_at, updatedAt: r.updated_at,
});

export function createScanSession(opts: { label?: string; location: string; condition?: string }): ScanSession {
  const now = Date.now();
  const id = crypto.randomUUID();
  const label = opts.label?.trim() || `Scan ${new Date(now).toISOString().slice(0, 16).replace('T', ' ')}`;
  db.prepare(`INSERT INTO scan_sessions (id, label, location, condition, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'active', ?, ?)`).run(id, label, opts.location.trim(), opts.condition?.trim() || 'Near Mint', now, now);
  return getScanSession(id)!;
}

export function getScanSession(id: string): ScanSession | undefined {
  const r = db.prepare('SELECT * FROM scan_sessions WHERE id = ?').get(id) as ScanSessionRow | undefined;
  return r ? toSession(r) : undefined;
}

export function setScanSessionStatus(id: string, status: 'active' | 'complete'): ScanSession {
  db.prepare('UPDATE scan_sessions SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), id);
  return getScanSession(id)!;
}

/** Appends one photo. Synchronous seq + insert in one transaction so two uploads in flight can
 *  never share a seq (the browser sends them one at a time anyway). */
const insertPhoto = db.transaction((sessionId: string, image: Buffer, width: number, height: number, clientRef: string | null) => {
  if (clientRef) {
    const prior = db.prepare('SELECT id, seq FROM scan_photos WHERE scan_session_id = ? AND client_ref = ?').get(sessionId, clientRef) as { id: number; seq: number } | undefined;
    if (prior) return { ...prior, duplicate: true };
  }
  const seq = (db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM scan_photos WHERE scan_session_id = ?').get(sessionId) as { n: number }).n;
  const info = db.prepare(`INSERT INTO scan_photos (scan_session_id, seq, image_jpeg, width, height, client_ref, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(sessionId, seq, image, width, height, clientRef, Date.now());
  db.prepare('UPDATE scan_sessions SET updated_at = ? WHERE id = ?').run(Date.now(), sessionId);
  return { id: Number(info.lastInsertRowid), seq, duplicate: false };
});

export async function addScanPhoto(sessionId: string, image: Buffer, clientRef?: string | null): Promise<{ id: number; seq: number; duplicate: boolean }> {
  // Reading the size also proves it is an image before it is stored forever.
  const meta = await sharp(image).metadata();
  if (!meta.width || !meta.height) throw new Error('Not a readable image.');
  return insertPhoto(sessionId, image, meta.width, meta.height, clientRef?.trim() || null);
}

export interface ScanPhotoEntry {
  id: number; seq: number; width: number; height: number; createdAt: number;
  result: ScanResult | null;
}

export interface ScanResult {
  categoryId: number | null; productLine: string | null; productId: number | null; skuId: number | null;
  name: string | null; setName: string | null; number: string | null; rarity: string | null;
  printing: string | null; condition: string | null; priceCents: number | null; imageUrl: string | null;
  note: string | null; identifiedAt: number;
}

interface PhotoJoinRow {
  id: number; seq: number; width: number; height: number; created_at: number;
  r_id: number | null; category_id: number | null; product_line: string | null; product_id: number | null;
  sku_id: number | null; name: string | null; set_name: string | null; number: string | null;
  rarity: string | null; printing: string | null; condition: string | null; price_cents: number | null;
  image_url: string | null; note: string | null; identified_at: number | null;
}

export function getScanPhotos(sessionId: string): ScanPhotoEntry[] {
  const rows = db.prepare(`
    SELECT p.id, p.seq, p.width, p.height, p.created_at, r.scan_photo_id AS r_id, r.category_id, r.product_line,
           r.product_id, r.sku_id, r.name, r.set_name, r.number, r.rarity, r.printing, r.condition,
           r.price_cents, r.image_url, r.note, r.identified_at
    FROM scan_photos p LEFT JOIN scan_results r ON r.scan_photo_id = p.id
    WHERE p.scan_session_id = ? ORDER BY p.seq
  `).all(sessionId) as PhotoJoinRow[];
  return rows.map((r) => ({
    id: r.id, seq: r.seq, width: r.width, height: r.height, createdAt: r.created_at,
    result: r.r_id == null ? null : {
      categoryId: r.category_id, productLine: r.product_line, productId: r.product_id, skuId: r.sku_id,
      name: r.name, setName: r.set_name, number: r.number, rarity: r.rarity, printing: r.printing,
      condition: r.condition, priceCents: r.price_cents, imageUrl: r.image_url, note: r.note,
      identifiedAt: r.identified_at!,
    },
  }));
}

export function getScanPhotoImage(photoId: number): Buffer | null {
  const r = db.prepare('SELECT image_jpeg FROM scan_photos WHERE id = ?').get(photoId) as { image_jpeg: Buffer } | undefined;
  return r?.image_jpeg ?? null;
}

// ---- results ----

/**
 * One identification, as Claude submits it. Either a card (categoryId + groupId + productId +
 * printing, all TCGCSV ids) or productId null with a note ("not a card", "too blurry", ...).
 */
export interface ScanResultInput {
  seq: number;
  categoryId?: number | null;
  groupId?: number | null;
  productId?: number | null;
  printing?: string | null;
  condition?: string | null;
  note?: string | null;
}

export interface SaveResultsReport {
  saved: number;
  identified: number;
  problems: Array<{ seq: number; problem: string }>;
}

const upsertResult = db.prepare(`
  INSERT INTO scan_results (scan_photo_id, category_id, product_line, product_id, sku_id, name, set_name,
    number, rarity, printing, condition, price_cents, image_url, note, identified_at)
  VALUES (@photoId, @categoryId, @productLine, @productId, @skuId, @name, @setName, @number, @rarity,
    @printing, @condition, @priceCents, @imageUrl, @note, @identifiedAt)
  ON CONFLICT(scan_photo_id) DO UPDATE SET
    category_id = excluded.category_id, product_line = excluded.product_line, product_id = excluded.product_id,
    sku_id = excluded.sku_id, name = excluded.name, set_name = excluded.set_name, number = excluded.number,
    rarity = excluded.rarity, printing = excluded.printing, condition = excluded.condition,
    price_cents = excluded.price_cents, image_url = excluded.image_url, note = excluded.note,
    identified_at = excluded.identified_at
`);

/**
 * Saves identifications, resolving every catalog field from TCGCSV (name, set, number, rarity,
 * price for the printing) and the real TCGplayer SKU from TCGTracking, exactly as a price-sorter
 * keeper is resolved. A later save for the same seq replaces the earlier one, so corrections are
 * just a resubmit. Rows that cannot be resolved are reported, not guessed, and are not saved.
 */
export async function saveScanResults(sessionId: string, inputs: ScanResultInput[]): Promise<SaveResultsReport> {
  const session = getScanSession(sessionId);
  if (!session) throw new Error(`Scan ${sessionId} not found`);
  const photoBySeq = new Map(getScanPhotos(sessionId).map((p) => [p.seq, p]));
  const report: SaveResultsReport = { saved: 0, identified: 0, problems: [] };

  // Warm each (game, set) once: products + prices into tcgcsv_cache, which is what getCatalogRow
  // and getPricesForProduct read. Games are any TCGCSV category, not just the app's allowed list.
  const categories = new Map((await fetchCategories()).map((c) => [c.id, c.displayName || c.name]));
  const warmed = new Set<string>();
  for (const inp of inputs) {
    if (inp.productId == null || inp.categoryId == null || inp.groupId == null) continue;
    const key = `${inp.categoryId}/${inp.groupId}`;
    if (warmed.has(key)) continue;
    warmed.add(key);
    try {
      const sets = await fetchSets(inp.categoryId);
      const name = sets.find((s) => s.id === inp.groupId)?.name;
      if (!name) { warmed.delete(key); continue; }   // reported per row below
      await prewarmSet(inp.categoryId, inp.groupId, name);
    } catch (err) {
      console.warn(`[scan] could not load set ${key}:`, err instanceof Error ? err.message : err);
    }
  }

  for (const inp of inputs) {
    const photo = photoBySeq.get(inp.seq);
    if (!photo) { report.problems.push({ seq: inp.seq, problem: 'no photo with this seq in this scan' }); continue; }
    const base = { photoId: photo.id, identifiedAt: Date.now(), note: inp.note?.trim() || null };

    if (inp.productId == null) {
      upsertResult.run({ ...base, categoryId: null, productLine: null, productId: null, skuId: null, name: null,
        setName: null, number: null, rarity: null, printing: null, condition: null, priceCents: null, imageUrl: null });
      report.saved++;
      continue;
    }
    if (inp.categoryId == null || inp.groupId == null) {
      report.problems.push({ seq: inp.seq, problem: 'categoryId and groupId are required with a productId' });
      continue;
    }
    if (!warmed.has(`${inp.categoryId}/${inp.groupId}`)) {
      report.problems.push({ seq: inp.seq, problem: `set ${inp.groupId} not found in game ${inp.categoryId}` });
      continue;
    }
    const cat = getCatalogRow(inp.productId);
    if (!cat || cat.set_id !== inp.groupId) {
      report.problems.push({ seq: inp.seq, problem: `product ${inp.productId} is not a card in set ${inp.groupId}` });
      continue;
    }
    const prices = getPricesForProduct(inp.productId);
    // No printing given: the only one the card comes in, else Normal.
    const printing = inp.printing?.trim() || (prices.length === 1 ? prices[0].subTypeName : 'Normal');
    if (prices.length > 0 && !prices.some((p) => p.subTypeName === printing)) {
      report.problems.push({ seq: inp.seq, problem: `"${printing}" is not a printing of ${cat.name}; it comes as ${prices.map((p) => p.subTypeName).join(', ')}` });
      continue;
    }
    const condition = inp.condition?.trim() || session.condition;
    let skuId: number | null = null;
    try {
      const { skus } = await getProductCached(inp.productId);
      const match = skus.filter((s) => s.variant_name === printing && s.condition_name === condition);
      skuId = (match.find((s) => s.language_name === 'English') ?? match[0])?.sku_id ?? null;
    } catch (err) {
      // Same soft-fail as a price-sorter keeper: saved, then flagged by the CSV's excluded list.
      console.warn(`[scan] SKU lookup failed for ${inp.productId}:`, err instanceof Error ? err.message : err);
    }
    upsertResult.run({
      ...base, categoryId: inp.categoryId, productLine: categories.get(inp.categoryId) ?? null,
      productId: inp.productId, skuId, name: cat.name, setName: cat.set_name, number: cat.number,
      rarity: cat.rarity, printing, condition, priceCents: resolvePriceCents(prices, printing), imageUrl: cat.image_url,
    });
    report.saved++;
    report.identified++;
    if (skuId == null) report.problems.push({ seq: inp.seq, problem: `saved, but no TCGplayer SKU for ${printing} / ${condition}: it will be left out of the CSV` });
  }
  db.prepare('UPDATE scan_sessions SET updated_at = ? WHERE id = ?').run(Date.now(), sessionId);
  return report;
}

/**
 * The keeper CSV for a scan: one row per identified photo, in stack order, same columns as the
 * price sorter. Rows without a SKU are left out and listed, the same rule as buildKeeperCsv.
 */
export function buildScanCsv(sessionId: string): { csv: string; excluded: Array<{ seq: number; name: string | null; reason: string }> } {
  const session = getScanSession(sessionId)!;
  const rows: ExportFieldValues[] = [];
  const excluded: Array<{ seq: number; name: string | null; reason: string }> = [];
  for (const p of getScanPhotos(sessionId)) {
    const r = p.result;
    if (!r || r.productId == null) continue;
    if (r.skuId == null) { excluded.push({ seq: p.seq, name: r.name, reason: `no TCGplayer SKU for ${r.printing} / ${r.condition}` }); continue; }
    rows.push({
      skuId: r.skuId, productLine: r.productLine ?? '', setName: r.setName, productName: r.name,
      number: r.number, rarity: r.rarity, condition: r.condition ?? session.condition,
      marketPrice: r.priceCents != null ? (r.priceCents / 100).toFixed(2) : '', lowPrice: '',
      quantity: 1, photoUrl: r.imageUrl, location: session.location,
    });
  }
  return { csv: renderKeeperCsv(rows), excluded };
}

// ---- run history ----

export interface ScanSessionSummary { session: ScanSession; photos: number; identified: number; unidentified: number }

export function listScanSessionSummaries(): ScanSessionSummary[] {
  const rows = db.prepare(`
    SELECT s.*, COUNT(p.id) AS photos,
           SUM(CASE WHEN r.product_id IS NOT NULL THEN 1 ELSE 0 END) AS identified,
           SUM(CASE WHEN r.scan_photo_id IS NOT NULL AND r.product_id IS NULL THEN 1 ELSE 0 END) AS unidentified
    FROM scan_sessions s
    LEFT JOIN scan_photos p ON p.scan_session_id = s.id
    LEFT JOIN scan_results r ON r.scan_photo_id = p.id
    GROUP BY s.id ORDER BY s.created_at DESC
  `).all() as Array<ScanSessionRow & { photos: number; identified: number | null; unidentified: number | null }>;
  return rows.map((r) => ({ session: toSession(r), photos: r.photos, identified: r.identified ?? 0, unidentified: r.unidentified ?? 0 }));
}

export function getScanDeletionImpact(id: string): { photos: number; identified: number } {
  const s = listScanSessionSummaries().find((x) => x.session.id === id);
  return { photos: s?.photos ?? 0, identified: s?.identified ?? 0 };
}

/** Hard delete, children first (foreign_keys is off; see db.ts). */
export const deleteScanSession = db.transaction((id: string) => {
  db.prepare('DELETE FROM scan_results WHERE scan_photo_id IN (SELECT id FROM scan_photos WHERE scan_session_id = ?)').run(id);
  db.prepare('DELETE FROM scan_photos WHERE scan_session_id = ?').run(id);
  db.prepare('DELETE FROM scan_sessions WHERE id = ?').run(id);
});
