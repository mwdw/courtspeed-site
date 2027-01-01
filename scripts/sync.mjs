#!/usr/bin/env node
/**
 * Sync: Google Sheet (xlsx export) -> src/data/court_speed.json
 *
 * The sheet is the CMS. One xlsx download preserves every tab AND the
 * cell hyperlinks on CPI values (source-chart screenshots) that CSV strips.
 *
 * Also mirrors source-chart images into public/sources/ so tooltips load
 * instantly and survive reddit/twimg link-rot. Failures fall back to the
 * remote URL.
 *
 * Env:
 *   SYNC_XLSX=path/to/file.xlsx   parse a local file instead of fetching
 *   SKIP_IMAGES=1                 skip the image mirror step
 */
import * as XLSX from 'xlsx';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const SHEET_ID = '1artEsVLOOjwSEafl4RfMnLhfEUnsQKa7aQNIyaPVnLI';
const XLSX_URL = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/export?format=xlsx`;
// Years are DISCOVERED from the sheet's "CPI YYYY" tabs, never pinned (they
// were pinned to 2012-2026 until Jan 2027). Candidates run to NEXT year so a
// tab created in advance, e.g. CPI 2028 in December, is picked up.
const FIRST_YEAR = 2012;
const CANDIDATE_YEARS = Array.from({ length: new Date().getUTCFullYear() + 2 - FIRST_YEAR }, (_, i) => FIRST_YEAR + i);
let YEARS = [];
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
  'Accept': '*/*',
};
const CANON = new Map([
  ['toronto', 'Canadian Open'], ['montreal', 'Canadian Open'],
  ['toronto/montreal', 'Canadian Open'], ['montreal/toronto', 'Canadian Open'],
]);

function normPct(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v < 1.5 ? +v.toFixed(4) : null;
  const s = String(v).trim();
  if (s.endsWith('%')) { const f = parseFloat(s); return isNaN(f) ? null : +(f / 100).toFixed(4); }
  const f = parseFloat(s);
  return isNaN(f) ? null : (f < 1.5 ? +f.toFixed(4) : null);
}
function normNum(v) {
  if (v == null || v === '') return null;
  const f = parseFloat(String(v));
  return isNaN(f) ? null : f;
}
function normElev(v) {
  if (v == null) return null;
  const m = String(v).match(/^([\d.]+)\s*m/);
  return m ? parseFloat(m[1]) : null;
}
const str = v => (v == null ? null : String(v).trim() || null);
/** 1st-serve unreturned rate -> { v: fraction | null, show: bool }.
 *  Accepts 37.4 / "37.4" / "37.4%" / 0.374; a trailing "*" in the sheet means
 *  the figure is from show courts only and is kept as a flag. */
function normUnret(v) {
  if (v == null || v === '') return { v: null, show: false };
  const s = String(v).trim();
  const show = s.includes('*');
  const f = parseFloat(s.replace(/[*%\s]/g, ''));
  if (isNaN(f)) return { v: null, show: false };
  return { v: +(f < 1.5 ? f : f / 100).toFixed(4), show };
}

async function loadWorkbook() {
  if (process.env.SYNC_XLSX) {
    console.log(`parsing local ${process.env.SYNC_XLSX}`);
    return XLSX.read(readFileSync(process.env.SYNC_XLSX), { type: 'buffer' });
  }
  console.log('fetching sheet xlsx export…');
  const res = await fetch(XLSX_URL, { redirect: 'follow', headers: HEADERS, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`xlsx export failed: ${res.status}`);
  return XLSX.read(Buffer.from(await res.arrayBuffer()), { type: 'buffer' });
}

/** Fallback: per-tab gviz CSV. Reliable from datacenter IPs, but strips
 *  cell hyperlinks — those are inherited from the previous committed JSON. */
async function loadWorkbookGviz() {
  console.log('xlsx export blocked — falling back to per-tab gviz CSV…');
  const wb = { Sheets: {} };
  // All tabs at once, each with a time limit and one retry, so a slow or failed
  // response can't hang the build or cost us a year.
  const get = async year => {
    const url = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent('CPI ' + year)}`;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(url, { redirect: 'follow', headers: HEADERS, signal: AbortSignal.timeout(20000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.text();
      } catch (e) { console.warn(`gviz CPI ${year} attempt ${attempt}: ${e.message}`); }
    }
    return null;
  };
  const texts = await Promise.all(CANDIDATE_YEARS.map(get));
  CANDIDATE_YEARS.forEach((year, i) => {
    if (texts[i] == null) return;
    const ws = XLSX.read(texts[i], { type: 'string' }).Sheets.Sheet1;
    // gviz does NOT error for a missing tab: it silently returns the FIRST tab
    // (the CPI notes). Only accept a tab whose A1 names this year.
    const a1 = String(ws?.A1?.v ?? '');
    if (a1.includes(String(year))) { wb.Sheets[`CPI ${year}`] = ws; return; }
    if (/^Tournament\b/i.test(a1)) console.warn(`tab "CPI ${year}" ignored: its A1 says "${a1}", expected "Tournament (${year})"`);
  });
  return wb;
}

let wb;
try {
  wb = await loadWorkbook();
} catch (e) {
  console.warn(String(e));
  wb = await loadWorkbookGviz();
}
YEARS = Object.keys(wb.Sheets || {})
  .map(n => Number((n.match(/^CPI (\d{4})$/) || [])[1]))
  .filter(Boolean).sort((a, b) => a - b);
// Refuse to write a gutted dataset: no gaps from 2012, and never lose a year the
// previous sync had (this is what protects the NEWEST year). Failing here fails
// the build/Action, which leaves the live site untouched.
let prevYears = [];
try { prevYears = Object.keys(JSON.parse(readFileSync(join(ROOT, 'src', 'data', 'court_speed.json'), 'utf8'))).map(Number); } catch { /* first run */ }
const lost = prevYears.filter(y => !YEARS.includes(y));
if (YEARS[0] !== FIRST_YEAR || YEARS.length !== YEARS[YEARS.length - 1] - FIRST_YEAR + 1 || YEARS.length < 15 || lost.length) {
  console.error(`sync aborted: found ${YEARS.join(',') || 'no year tabs'}${lost.length ? `; missing ${lost.join(',')}` : ''}`);
  process.exit(1);
}
console.log(`year tabs: ${YEARS[0]}-${YEARS[YEARS.length - 1]}`);
const data = {};
for (const year of YEARS) {
  const ws = wb.Sheets[`CPI ${year}`];
  if (!ws) { console.warn(`missing tab CPI ${year}`); data[year] = []; continue; }
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true });
  // Columns A-L are read by fixed position below. Newer columns are found by
  // HEADER TEXT instead, so a column added at the end of a tab (or missing from
  // an older tab) can never shift or break the existing ones.
  const hdr = (rows[0] || []).map(h => String(h ?? ''));
  const uCol = hdr.findIndex(h => /unreturned/i.test(h));
  const out = [];
  rows.slice(1).forEach((row, i) => {
    const name = str(row[0]);
    if (!name) return;
    const low = name.toLowerCase();
    if (/^(slow court|medium|fast court|\*|category)/.test(low)) return;
    const canon = CANON.get(low) || name;
    // hyperlink on the CPI cell (column B)
    const addr = XLSX.utils.encode_cell({ r: i + 1, c: 1 });
    const link = ws[addr] && ws[addr].l ? ws[addr].l.Target : null;
    const un = uCol >= 0 ? normUnret(row[uCol]) : { v: null, show: false };
    out.push({
      tournament: canon,
      displayName: name,
      cpi: normNum(row[1]),
      surface: str(row[2]),
      aceRate: normPct(row[3]),
      winner: str(row[6]),
      elevation: normElev(row[7]),
      ball: str(row[8]),
      holdPct: normPct(row[9]),
      rallyLength: normNum(row[10]),
      rad: normNum(row[11]),
      unretRate: un.v,
      ...(un.show ? { unretShow: true } : {}),
      ...(link ? { cpiSource: link } : {}),
    });
  });
  data[year] = out;
}

// ---- inherit source links from the previous sync when this run lacks them ----
const outPathPrev = join(ROOT, 'src', 'data', 'court_speed.json');
if (existsSync(outPathPrev)) {
  try {
    const prev = JSON.parse(readFileSync(outPathPrev, 'utf8'));
    const prevMap = new Map();
    for (const [y, recs] of Object.entries(prev))
      for (const p of recs) if (p.cpiSource) prevMap.set(`${p.tournament}|${y}`, p.cpiSource);
    let inherited = 0;
    for (const [y, recs] of Object.entries(data))
      for (const r of recs) {
        const old = prevMap.get(`${r.tournament}|${y}`);
        if (!r.cpiSource && old) { r.cpiSource = old; inherited++; }
      }
    if (inherited) console.log(`inherited ${inherited} source links from previous sync`);
  } catch { /* stub or corrupt previous file — ignore */ }
}

// ---- authoritative source links via the Sheets API ----
// The xlsx export carries cell hyperlinks but Google refuses it from datacenter
// IPs, and the CSV fallback strips them — so a link EDITED in the sheet used to
// be invisible here forever. The Sheets API returns the hyperlink field from any
// IP with a plain API key (the sheet is public-read), which makes the sheet the
// source of truth again. Needs env SHEETS_API_KEY; without it we degrade to the
// inherited links above, exactly as before.
if (process.env.SHEETS_API_KEY) {
  try {
    // A1:Z40, not A1:B40: later columns (e.g. M, 1st Serve Unreturned) come from here too.
    const ranges = YEARS.map(y => `ranges=${encodeURIComponent(`CPI ${y}!A1:Z40`)}`).join('&');
    const fields = encodeURIComponent('sheets(properties/title,data/rowData/values(formattedValue,hyperlink))');
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}?key=${process.env.SHEETS_API_KEY}&${ranges}&fields=${fields}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`sheets api ${res.status}`);
    const body = await res.json();
    let set = 0, cleared = 0, tabs = 0, uTabs = 0, uVals = 0, uShow = 0;
    for (const sheet of body.sheets || []) {
      const year = String(sheet.properties?.title || '').replace(/^CPI\s*/, '');
      const recs = data[year];
      if (!recs) continue;
      // 1st Serve Unreturned, located by header text. The gviz CSV fallback
      // silently DROPS text cells in a mostly-numeric column, so show-court
      // values like "30.0*" vanish there; formattedValue here keeps them.
      // Authoritative for any tab whose header row has the column.
      const apiRows = sheet.data?.[0]?.rowData || [];
      const uIdx = (apiRows[0]?.values || []).findIndex(c => /unreturned/i.test(c?.formattedValue || ''));
      if (uIdx >= 0) {
        uTabs++;
        const um = new Map();
        for (const row of apiRows.slice(1)) {
          const name = row.values?.[0]?.formattedValue;
          if (name) um.set(CANON.get(String(name).trim().toLowerCase()) || String(name).trim(),
            normUnret(row.values?.[uIdx]?.formattedValue));
        }
        for (const r of recs) {
          const u = um.get(r.tournament);
          if (!u) continue;
          r.unretRate = u.v;
          if (u.show) r.unretShow = true; else delete r.unretShow;
          if (u.v != null) uVals++;
          if (u.show) uShow++;
        }
      }
      // name -> hyperlink, read straight off column B
      const links = new Map();
      for (const row of sheet.data?.[0]?.rowData || []) {
        const name = row.values?.[0]?.formattedValue;
        const link = row.values?.[1]?.hyperlink;
        if (name && link) links.set((CANON.get(String(name).trim().toLowerCase()) || String(name).trim()), link);
      }
      // Only treat the API as authoritative for a tab it actually answered for,
      // so a parse miss can never wipe good inherited links.
      if (!links.size) continue;
      tabs++;
      for (const r of recs) {
        const link = links.get(r.tournament);
        if (link) { if (r.cpiSource !== link) set++; r.cpiSource = link; }
        else if (r.cpiSource) { delete r.cpiSource; cleared++; }
      }
    }
    console.log(`sheets api: ${tabs} tabs, ${set} links set, ${cleared} cleared; unreturned: ${uVals} values from ${uTabs} tabs (${uShow} show-court)`);
  } catch (e) {
    console.warn(`sheets api failed (${e.message}) — keeping inherited links`);
  }
}

// ---- manual source-link overrides ----
// The xlsx export (the only format carrying cell hyperlinks) is refused from
// datacenter IPs, so a link that CHANGES in the sheet is invisible to the CSV
// fallback — the inherit step above would keep serving the stale one forever.
// This file is the escape hatch: anything listed here always wins.
//   { "2026": { "Canadian Open": "https://…" } }   tournament = canonical name
const ovPath = join(ROOT, 'src', 'data', 'source_overrides.json');
if (existsSync(ovPath)) {
  try {
    const ov = JSON.parse(readFileSync(ovPath, 'utf8'));
    let applied = 0;
    for (const [y, recs] of Object.entries(data))
      for (const r of recs) {
        const url = ov[y] && ov[y][r.tournament];
        if (url && r.cpiSource !== url) { r.cpiSource = url; applied++; }
      }
    if (applied) console.log(`applied ${applied} source-link overrides`);
  } catch { console.warn('source_overrides.json unreadable — ignored'); }
}

// ---- mirror source images ----
// Files are named by a hash of their CONTENT, not of the URL or the tournament,
// so the same chart shared by several tournament-years is stored once instead of
// a dozen times. Each original becomes two WebP derivatives: a ~420px thumb for
// the hover tooltip (which only ever renders 150px tall) and a 1200px version
// for the click-through modal. The originals were 350-950KB apiece and the page
// prefetches every one of them, so this is the difference between a ~20MB page
// and a ~350KB one.
//
// source_manifest.json maps url -> written filenames. Without it we could not
// skip re-downloading, since the content hash is unknowable until we fetch.
if (!process.env.SKIP_IMAGES) {
  const dir = join(ROOT, 'public', 'sources');
  mkdirSync(dir, { recursive: true });
  const manPath = join(ROOT, 'src', 'data', 'source_manifest.json');
  let man = {};
  try { man = JSON.parse(readFileSync(manPath, 'utf8')); } catch { /* first run */ }

  let sharp = null;
  try { sharp = (await import('sharp')).default; }
  catch { console.warn('sharp unavailable — mirroring originals without resizing'); }

  const keep = new Set();
  let ok = 0, fail = 0, cached = 0, deduped = 0;

  for (const recs of Object.values(data)) {
    for (const r of recs) {
      if (!r.cpiSource) continue;
      const hit = man[r.cpiSource];
      if (hit && existsSync(join(dir, hit.f)) && existsSync(join(dir, hit.t))) {
        r.cpiSourceLocal = `/sources/${hit.f}`;
        r.cpiSourceThumb = `/sources/${hit.t}`;
        keep.add(hit.f); keep.add(hit.t);
        cached++;
        continue;
      }
      try {
        const res = await fetch(r.cpiSource, { redirect: 'follow', signal: AbortSignal.timeout(15000) });
        if (!res.ok) throw new Error(res.status);
        const buf = Buffer.from(await res.arrayBuffer());
        const h = createHash('sha1').update(buf).digest('hex').slice(0, 12);
        let entry;
        if (sharp) {
          entry = { f: `${h}.webp`, t: `${h}-t.webp` };
          if (!existsSync(join(dir, entry.f)))
            await sharp(buf).resize({ width: 1200, withoutEnlargement: true }).webp({ quality: 80 }).toFile(join(dir, entry.f));
          else deduped++;
          if (!existsSync(join(dir, entry.t)))
            await sharp(buf).resize({ width: 420, withoutEnlargement: true }).webp({ quality: 72 }).toFile(join(dir, entry.t));
        } else {
          // Fallback: keep the original bytes so a sharp failure degrades to the
          // previous behaviour rather than breaking the build.
          const ext = (extname(new URL(r.cpiSource).pathname) || '.jpg').slice(0, 5);
          entry = { f: `${h}${ext}`, t: `${h}${ext}` };
          if (!existsSync(join(dir, entry.f))) writeFileSync(join(dir, entry.f), buf);
          else deduped++;
        }
        man[r.cpiSource] = entry;
        r.cpiSourceLocal = `/sources/${entry.f}`;
        r.cpiSourceThumb = `/sources/${entry.t}`;
        keep.add(entry.f); keep.add(entry.t);
        ok++;
      } catch {
        fail++; // tooltip falls back to the remote URL
      }
    }
  }

  // Drop files no longer referenced, else every renamed image lingers forever.
  let pruned = 0;
  for (const f of readdirSync(dir)) if (!keep.has(f)) { unlinkSync(join(dir, f)); pruned++; }
  // Keep the manifest to the URLs still in use.
  const live = new Set(Object.values(data).flat().map(r => r.cpiSource).filter(Boolean));
  for (const u of Object.keys(man)) if (!live.has(u)) delete man[u];
  writeFileSync(manPath, JSON.stringify(man, null, 1));

  console.log(`images: ${ok} processed, ${cached} cached, ${deduped} deduped, ${pruned} pruned, ${fail} failed (remote fallback)`);
}

const outPath = join(ROOT, 'src', 'data', 'court_speed.json');
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(data, null, 1));
const n = Object.values(data).reduce((s, a) => s + a.length, 0);
console.log(`wrote ${outPath} — ${n} tournament-years`);
