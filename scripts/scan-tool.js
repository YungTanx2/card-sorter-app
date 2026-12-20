/**
 * Claude's side of Scan mode: from a scan reference to a keeper CSV.
 *
 *   node scripts/scan-tool.js fetch    <scanId> [--base URL]        photos + numbered contact sheets
 *   node scripts/scan-tool.js games    [filter]                      TCGCSV categories (game ids)
 *   node scripts/scan-tool.js sets     <categoryId> [filter]         groups (set ids) in a game
 *   node scripts/scan-tool.js cards    <categoryId> <groupId> [filter]   products: id, number, rarity, printings
 *   node scripts/scan-tool.js submit   <scanId> <results.json> [--base URL]
 *   node scripts/scan-tool.js status   <scanId> [--base URL]        what is identified so far
 *
 * Workflow: fetch -> read each contact sheet (every tile is labelled with its seq) -> find each
 * card's set with `sets` and its product with `cards` -> write results.json ->
 * submit -> the CSV is at <base>/api/scan-session/<scanId>/export.csv and in Run History.
 *
 * results.json: [{ "seq": 1, "categoryId": 71, "groupId": 24666, "productId": 704658,
 *                  "printing": "Normal", "condition": "Near Mint" (optional), "note": "..." (optional) },
 *                { "seq": 2, "productId": null, "note": "not a card" }]
 *
 * Work files go to .scan-work/<scanId>/ (gitignored). Default base is production.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const args = process.argv.slice(2);
const flag = (name, def) => { const i = args.indexOf(name); if (i < 0) return def; const v = args[i + 1]; args.splice(i, 2); return v; };
const BASE = flag('--base', 'https://card-sorter-app-production.up.railway.app').replace(/\/$/, '');
const TCGCSV = 'https://tcgcsv.com/tcgplayer';
const [cmd, ...rest] = args;

async function getJson(url, init) {
  if (url.startsWith(TCGCSV)) init = { ...(init || {}), headers: { 'User-Agent': 'card-sorter-app/1.0' } };
  const r = await fetch(url, init);
  const text = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${url}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

const TILE_W = 420, COLS = 3, ROWS = 3, LABEL_H = 44;

async function fetchScan(scanId) {
  const dir = path.join(__dirname, '..', '.scan-work', scanId);
  fs.mkdirSync(path.join(dir, 'photos'), { recursive: true });
  const { session, photos } = await getJson(`${BASE}/api/scan-session/${scanId}`);
  console.log(`${session.label} · ${session.location} · ${session.condition} · ${photos.length} photos`);
  for (const p of photos) {
    const f = path.join(dir, 'photos', String(p.seq).padStart(4, '0') + '.jpg');
    if (fs.existsSync(f)) continue;
    const r = await fetch(`${BASE}/api/scan-photo/${p.id}`);
    if (!r.ok) throw new Error(`photo ${p.id}: ${r.status}`);
    fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
  }
  // Contact sheets: 9 photos each, seq printed above every tile so a sheet can be read straight
  // into results.json without counting.
  const per = COLS * ROWS;
  const sheets = [];
  for (let i = 0; i < photos.length; i += per) {
    const chunk = photos.slice(i, i + per);
    const tiles = [];
    let maxH = 0;
    for (const p of chunk) {
      const buf = await sharp(path.join(dir, 'photos', String(p.seq).padStart(4, '0') + '.jpg')).resize({ width: TILE_W }).toBuffer();
      const h = (await sharp(buf).metadata()).height;
      maxH = Math.max(maxH, h);
      tiles.push({ p, buf });
    }
    const cellH = maxH + LABEL_H;
    const composites = [];
    tiles.forEach(({ p, buf }, k) => {
      const x = (k % COLS) * TILE_W, y = Math.floor(k / COLS) * cellH;
      const done = p.result ? (p.result.productId ? ' ✓' : ' ✗') : '';
      composites.push({ input: Buffer.from(`<svg width="${TILE_W}" height="${LABEL_H}"><rect width="100%" height="100%" fill="#111"/><text x="10" y="32" font-size="30" font-family="Arial" font-weight="bold" fill="#ffd400">#${p.seq}${done}</text></svg>`), left: x, top: y });
      composites.push({ input: buf, left: x, top: y + LABEL_H });
    });
    const out = path.join(dir, `sheet-${String(sheets.length + 1).padStart(2, '0')}.jpg`);
    await sharp({ create: { width: TILE_W * COLS, height: cellH * Math.ceil(tiles.length / COLS), channels: 3, background: '#000' } })
      .composite(composites).jpeg({ quality: 85 }).toFile(out);
    sheets.push({ out, from: chunk[0].seq, to: chunk[chunk.length - 1].seq });
  }
  for (const s of sheets) console.log(`${s.out}  (#${s.from}–#${s.to})`);
  console.log(`full-size photos: ${path.join(dir, 'photos')}`);
}

async function games(filter) {
  const { results } = await getJson(`${TCGCSV}/categories`);
  const f = (filter || '').toLowerCase();
  for (const c of results) if (!f || (c.displayName || c.name).toLowerCase().includes(f)) console.log(c.categoryId, '\t', c.displayName || c.name);
}

async function sets(categoryId, filter) {
  const { results } = await getJson(`${TCGCSV}/${categoryId}/groups`);
  const f = (filter || '').toLowerCase();
  for (const g of results) {
    const text = `${g.name} ${g.abbreviation || ''}`.toLowerCase();
    if (!f || text.includes(f)) console.log(g.groupId, '\t', g.abbreviation || '', '\t', g.name, '\t', (g.publishedOn || '').slice(0, 10));
  }
}

async function cards(categoryId, groupId, filter) {
  const [{ results: products }, { results: prices }] = await Promise.all([
    getJson(`${TCGCSV}/${categoryId}/${groupId}/products`),
    getJson(`${TCGCSV}/${categoryId}/${groupId}/prices`),
  ]);
  const byProduct = new Map();
  for (const p of prices) {
    const list = byProduct.get(p.productId) || [];
    list.push(`${p.subTypeName} $${p.marketPrice ?? p.lowPrice ?? '?'}`);
    byProduct.set(p.productId, list);
  }
  const ext = (p, n) => (p.extendedData || []).find((e) => e.name === n)?.value || '';
  const f = (filter || '').toLowerCase();
  for (const p of products) {
    const number = ext(p, 'Number');
    if (f && !`${p.name} ${number}`.toLowerCase().includes(f)) continue;
    if (!ext(p, 'Rarity')) continue;   // sealed product / inserts — same rule as the app's catalog
    console.log(p.productId, '\t', number, '\t', p.name, '\t', ext(p, 'Rarity'), '\t', (byProduct.get(p.productId) || []).join(', '));
  }
}

async function submit(scanId, file) {
  const results = JSON.parse(fs.readFileSync(file, 'utf8'));
  const report = await getJson(`${BASE}/api/scan-session/${scanId}/results`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ results }),
  });
  console.log(`saved ${report.saved}, identified ${report.identified}`);
  for (const p of report.problems) console.log(`  #${p.seq}: ${p.problem}`);
  console.log(`CSV: ${BASE}/api/scan-session/${scanId}/export.csv`);
}

async function status(scanId) {
  const { session, photos } = await getJson(`${BASE}/api/scan-session/${scanId}`);
  const missing = photos.filter((p) => !p.result).map((p) => p.seq);
  console.log(`${session.label}: ${photos.length} photos, ${photos.length - missing.length} answered, missing: ${missing.join(', ') || 'none'}`);
  for (const p of photos) if (p.result) {
    const r = p.result;
    console.log(`#${p.seq}\t${r.productId ? `${r.name} · ${r.setName} · ${r.number} · ${r.printing} · ${r.priceCents != null ? '$' + (r.priceCents / 100).toFixed(2) : '?'}${r.skuId ? '' : ' · NO SKU'}` : `— ${r.note || 'unidentified'}`}`);
  }
}

const usage = () => { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 9).join('\n')); process.exit(1); };
(async () => {
  switch (cmd) {
    case 'fetch': if (!rest[0]) usage(); await fetchScan(rest[0]); break;
    case 'games': await games(rest[0]); break;
    case 'sets': if (!rest[0]) usage(); await sets(rest[0], rest[1]); break;
    case 'cards': if (!rest[1]) usage(); await cards(rest[0], rest[1], rest[2]); break;
    case 'submit': if (!rest[1]) usage(); await submit(rest[0], rest[1]); break;
    case 'status': if (!rest[0]) usage(); await status(rest[0]); break;
    default: usage();
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
