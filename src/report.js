import { globToRegExp, isExcluded, resolveKinds } from './classify.js';

/** @typedef {import('node:sqlite').DatabaseSync} DatabaseSync */

/**
 * @typedef {object} Group
 * @property {string} bundle       bundle file name
 * @property {'folder' | 'library'} type
 * @property {string} path         folder relpath or library relpath
 * @property {string | null} libraryKind
 * @property {number} files
 * @property {number} images
 * @property {number} raws
 * @property {number} videos
 * @property {number} edited
 * @property {number} bytes
 * @property {number | null} mtimeMin  ms since epoch
 * @property {number | null} mtimeMax
 * @property {string | null} exifMin
 * @property {string | null} exifMax
 * @property {number} withExifDate
 * @property {Record<string, number>} cameras  "Make Model" -> count
 * @property {string | null} firstSnapshot
 */

/**
 * Limit queries to a bundle and/or hide excluded folders. Excluded file ids
 * go in a temp table; the index itself is not changed.
 *
 * @param {DatabaseSync} db
 * @param {{ bundle?: string, excludes?: string[], kinds?: string[] }} opts
 */
function fileFilter(db, opts) {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS hidden (id INTEGER PRIMARY KEY)');
  db.exec('DELETE FROM temp.hidden');
  const excludes = (opts.excludes ?? []).map(globToRegExp);
  if (excludes.length) {
    const ins = db.prepare('INSERT INTO temp.hidden (id) VALUES (?)');
    for (const f of /** @type {any[]} */ (db.prepare('SELECT id, relpath FROM files').all())) {
      if (isExcluded(f.relpath, excludes)) ins.run(f.id);
    }
  }
  const clauses = ['f.id NOT IN (SELECT id FROM temp.hidden)'];
  const kinds = resolveKinds(opts.kinds);
  // Inlined, not bound: callers reuse params for later placeholders.
  if (kinds) clauses.push(`f.kind IN (${kinds.map((k) => `'${k}'`).join(', ')})`);
  if (opts.bundle) clauses.push('f.bundle_id IN (SELECT id FROM bundles WHERE name = ?)');
  return { sql: clauses.join(' AND '), params: opts.bundle ? [opts.bundle] : [] };
}

/**
 * Aggregate the index into folder / library groups.
 *
 * @param {DatabaseSync} db
 * @param {{ bundle?: string, excludes?: string[], kinds?: string[] }} [opts] restrict to a bundle
 *   name; hide folders matching exclude globs
 * @returns {Group[]}
 */
export function buildGroups(db, opts = {}) {
  const { sql, params } = fileFilter(db, opts);
  const rows = /** @type {any[]} */ (
    db
      .prepare(
        `SELECT b.name AS bundle,
                CASE WHEN f.library_id IS NULL THEN 'folder' ELSE 'library' END AS type,
                COALESCE(l.relpath, f.folder) AS group_path,
                l.kind AS libraryKind,
                COUNT(*) AS files,
                SUM(f.kind = 'image') AS images,
                SUM(f.kind = 'raw') AS raws,
                SUM(f.kind = 'video') AS videos,
                SUM(COALESCE(f.role = 'edited', 0)) AS edited,
                SUM(f.size) AS bytes,
                MIN(f.mtime_ms) AS mtimeMin,
                MAX(f.mtime_ms) AS mtimeMax,
                MIN(f.exif_date) AS exifMin,
                MAX(f.exif_date) AS exifMax,
                COUNT(f.exif_date) AS withExifDate,
                MIN(s.name) AS firstSnapshot
         FROM files f
         JOIN bundles b ON b.id = f.bundle_id
         JOIN snapshots s ON s.id = f.first_snapshot_id
         LEFT JOIN libraries l ON l.id = f.library_id
         WHERE ${sql}
         GROUP BY f.bundle_id, type, group_path
         ORDER BY b.name, group_path`,
      )
      .all(...params)
  );
  const cams = /** @type {any[]} */ (
    db
      .prepare(
        `SELECT b.name AS bundle, COALESCE(l.relpath, f.folder) AS group_path,
                TRIM(COALESCE(f.camera_make, '') || ' ' || COALESCE(f.camera_model, '')) AS camera,
                COUNT(*) AS n
         FROM files f
         JOIN bundles b ON b.id = f.bundle_id
         LEFT JOIN libraries l ON l.id = f.library_id
         WHERE ${sql} AND (f.camera_make IS NOT NULL OR f.camera_model IS NOT NULL)
         GROUP BY f.bundle_id, group_path, camera`,
      )
      .all(...params)
  );
  /** @type {Map<string, Record<string, number>>} */
  const camMap = new Map();
  for (const c of cams) {
    const key = `${c.bundle}\u0000${c.group_path}`;
    const m = camMap.get(key) ?? {};
    m[normalizeCamera(c.camera)] = (m[normalizeCamera(c.camera)] ?? 0) + c.n;
    camMap.set(key, m);
  }
  return rows.map(({ group_path: groupPath, ...r }) => ({
    ...r,
    path: groupPath,
    files: Number(r.files),
    images: Number(r.images),
    raws: Number(r.raws),
    videos: Number(r.videos),
    edited: Number(r.edited),
    bytes: Number(r.bytes),
    withExifDate: Number(r.withExifDate),
    cameras: camMap.get(`${r.bundle}\u0000${groupPath}`) ?? {},
  }));
}

/**
 * "Canon Canon EOS 5D" -> "Canon EOS 5D"
 *
 * @param {string} s
 */
export function normalizeCamera(s) {
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length > 1) {
    const make = words[0].toLowerCase();
    if (words[1].toLowerCase().startsWith(make)) words.shift();
  }
  return words.join(' ');
}

/**
 * @param {DatabaseSync} db
 * @param {{ bundle?: string, excludes?: string[], kinds?: string[] }} [opts]
 */
export function summary(db, opts = {}) {
  const { sql, params } = fileFilter(db, opts);
  const totals = /** @type {any} */ (
    db
      .prepare(
        `SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes,
                SUM(kind = 'image') AS images, SUM(kind = 'raw') AS raws,
                SUM(kind = 'video') AS videos FROM files f WHERE ${sql}`,
      )
      .get(...params)
  );
  const bundles = /** @type {any[]} */ (
    db
      .prepare(
        `SELECT b.name, b.format,
                (SELECT COUNT(*) FROM snapshots s WHERE s.bundle_id = b.id) AS snapshots,
                (SELECT COUNT(*) FROM snapshots s WHERE s.bundle_id = b.id AND s.status = 'done') AS scanned,
                (SELECT MIN(name) FROM snapshots s WHERE s.bundle_id = b.id) AS oldest,
                (SELECT MAX(name) FROM snapshots s WHERE s.bundle_id = b.id) AS newest,
                (SELECT COUNT(*) FROM files f WHERE f.bundle_id = b.id AND ${sql}) AS files
         FROM bundles b ${opts.bundle ? 'WHERE b.name = ?' : ''} ORDER BY b.name`,
      )
      .all(...params, ...params)
  );
  const libraries = /** @type {any[]} */ (
    db
      .prepare(
        `SELECT b.name AS bundle, l.relpath, l.kind,
                (SELECT COUNT(*) FROM files f WHERE f.library_id = l.id AND ${sql}) AS files
         FROM libraries l JOIN bundles b ON b.id = l.bundle_id
         ${opts.bundle ? 'WHERE b.name = ?' : ''} ORDER BY b.name, l.relpath`,
      )
      .all(...params, ...params)
  );
  return {
    files: Number(totals.files),
    bytes: Number(totals.bytes),
    images: Number(totals.images ?? 0),
    raws: Number(totals.raws ?? 0),
    videos: Number(totals.videos ?? 0),
    bundles,
    libraries,
  };
}

/** @param {string} s */
function esc(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );
}

/** @param {number} n */
export function formatBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${i === 0 ? n : n.toFixed(n < 10 ? 2 : 1)} ${units[i]}`;
}

/**
 * Render a self-contained HTML report.
 *
 * @param {DatabaseSync} db
 * @param {{ bundle?: string, excludes?: string[], kinds?: string[], generatedAt?: Date }} [opts]
 */
export function renderReport(db, opts = {}) {
  const groups = buildGroups(db, opts);
  const sum = summary(db, opts);
  // Show paths relative to the folder every group shares.
  const split = groups.map((g) => g.path.split('/').slice(0, -1));
  let common = split[0] ?? [];
  for (const parts of split) {
    let i = 0;
    while (i < common.length && common[i] === parts[i]) i++;
    common = common.slice(0, i);
  }
  const oneBundle = new Set(groups.map((g) => g.bundle)).size <= 1;
  const autoDepth = common.length ? Math.min(common.length + 2, 8) : 0;
  const excludeJson = JSON.stringify(opts.excludes ?? []).replace(/</g, '\\u003c');
  const generated = (opts.generatedAt ?? new Date()).toISOString().replace('T', ' ').slice(0, 19);
  // JSON inside <script>: escape "<" so a path containing "</script>" is inert.
  const data = JSON.stringify(groups).replace(/</g, '\\u003c');
  const bundleRows = sum.bundles
    .map(
      (b) =>
        `<tr><td>${esc(b.name)}</td><td>${esc(b.format ?? '?')}</td><td class="n">${b.scanned} / ${b.snapshots}</td>` +
        `<td>${esc(b.oldest ?? '')}</td><td>${esc(b.newest ?? '')}</td><td class="n">${Number(b.files).toLocaleString('en-US')}</td></tr>`,
    )
    .join('');
  const libRows = sum.libraries
    .map(
      (l) =>
        `<tr><td>${esc(l.bundle)}</td><td>${esc(l.relpath)}</td><td>${esc(l.kind)}</td><td class="n">${Number(l.files).toLocaleString('en-US')}</td></tr>`,
    )
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>tmphotos report</title>
<style>
:root { --bg:#fff; --fg:#1d1d1f; --muted:#6e6e73; --line:#e5e5ea; --accent:#0a66d8; --row:#f5f5f7; --lib:#fff6e0; }
@media (prefers-color-scheme: dark) { :root { --bg:#111214; --fg:#f2f2f5; --muted:#9a9aa1; --line:#2c2c30; --accent:#5aa2ff; --row:#1a1b1e; --lib:#2a2414; } }
* { box-sizing: border-box; }
body { margin:0; padding:24px 16px 64px; font:14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background:var(--bg); color:var(--fg); }
main { max-width:1400px; margin:0 auto; }
h1 { font-size:22px; margin:0 0 4px; } h2 { font-size:16px; margin:28px 0 8px; }
.muted { color:var(--muted); }
.cards { display:flex; flex-wrap:wrap; gap:12px; margin:16px 0; }
.card { border:1px solid var(--line); border-radius:10px; padding:10px 14px; min-width:140px; }
.card b { display:block; font-size:20px; font-variant-numeric:tabular-nums; }
table { border-collapse:collapse; width:100%; }
th, td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
th { position:sticky; top:0; background:var(--bg); cursor:pointer; user-select:none; white-space:nowrap; font-weight:600; }
td.n, th.n { text-align:right; font-variant-numeric:tabular-nums; white-space:nowrap; }
tr.lib td { background:var(--lib); }
td.path { word-break:break-all; min-width:280px; }
.wrap { overflow-x:auto; }
.controls { display:flex; flex-wrap:wrap; gap:12px; align-items:center; margin:12px 0; position:sticky; top:0; background:var(--bg); padding:8px 0; z-index:2; }
input[type=search] { flex:1 1 260px; padding:7px 10px; border:1px solid var(--line); border-radius:8px; background:var(--bg); color:var(--fg); font:inherit; }
select, button, input[type=number] { font:inherit; padding:6px 10px; border:1px solid var(--line); border-radius:8px; background:var(--row); color:var(--fg); }
button.primary { background:var(--accent); color:#fff; border-color:var(--accent); }
.tag { font-size:11px; padding:1px 6px; border-radius:6px; border:1px solid var(--line); color:var(--muted); margin-left:6px; }
.cams { color:var(--muted); font-size:12px; }
details { margin:16px 0; } summary { cursor:pointer; font-weight:600; padding:6px 0; }
body.one-bundle .b { display:none; }
.inside { color:var(--muted); font-size:12px; }
#t tbody tr { cursor:pointer; }
@media (max-width: 1200px) {
  #t, #t tbody { display:block; }
  #t thead { display:none; }
  #t tbody tr { display:grid; grid-template-columns:36px auto auto 1fr; column-gap:10px; padding:10px 0; border-bottom:1px solid var(--line); }
  #t tbody tr.lib { background:var(--lib); }
  #t tbody td { display:block; border:0; padding:0; background:none; text-align:left; }
  #t td.c { grid-row:1 / span 3; padding-left:6px; }
  #t td.path { grid-column:2 / -1; grid-row:1; min-width:0; font-size:15px; font-weight:600; word-break:break-word; }
  #t td.b { grid-column:2 / -1; color:var(--muted); font-size:12px; }
  #t td.n, #t td.d { color:var(--muted); font-size:13px; }
  #t td.e, #t td.cams { display:none; }
  #t input[type=checkbox] { width:22px; height:22px; }
}
</style>
</head>
<body class="${oneBundle ? 'one-bundle' : ''}">
<main>
<h1>Time Machine photo report</h1>
<div class="muted">Generated ${esc(generated)} by tmphotos. Each unique file is counted once, however many snapshots contain it.</div>
<div class="cards">
  <div class="card"><b>${sum.files.toLocaleString('en-US')}</b>unique files</div>
  <div class="card"><b>${formatBytes(sum.bytes)}</b>total size</div>
  <div class="card"><b>${sum.images.toLocaleString('en-US')}</b>images</div>
  <div class="card"><b>${sum.raws.toLocaleString('en-US')}</b>RAW</div>
  <div class="card"><b>${sum.videos.toLocaleString('en-US')}</b>videos</div>
  <div class="card"><b>${sum.libraries.length}</b>photo libraries</div>
</div>

<h2>Folders</h2>
${common.length ? `<div class="muted">Inside ${esc(common.join('/'))}/</div>` : ''}
<div class="controls">
  <input type="search" id="q" placeholder="Filter by path or camera…" aria-label="Filter">
  <label>Roll up to depth <select id="depth"><option value="0">none</option>${[2, 3, 4, 5, 6, 7, 8]
    .map((d) => `<option value="${d}"${d === autoDepth ? ' selected' : ''}>${d}</option>`)
    .join('')}</select></label>
  <label>Min files <input type="number" id="min" value="1" min="1" style="width:80px"></label>
  <label>Sort <select id="sort"><option value="bytes">largest first</option><option value="files">most files</option><option value="path">by name</option></select></label>
  <span id="selinfo" class="muted"></span>
  <button id="dl" class="primary" disabled>Download selection</button>
</div>
<div class="wrap"><table id="t">
<thead><tr>
<th><input type="checkbox" id="all" aria-label="Select all visible"></th>
<th data-k="bundle" class="b">Bundle</th><th data-k="path">Folder</th>
<th data-k="files" class="n">Files</th><th data-k="bytes" class="n">Size</th>
<th data-k="mtimeMin">File dates</th><th data-k="exifMin">EXIF dates</th><th>Cameras</th>
</tr></thead>
<tbody></tbody>
</table></div>
<p class="muted">Selected folders download as <code>selection.txt</code>; extract them with
<code>tmphotos extract --select selection.txt --to /path/to/target</code>.</p>
<details><summary>Bundles and photo libraries</summary>
<h2>Bundles</h2>
<div class="wrap"><table><thead><tr><th>Bundle</th><th>Format</th><th class="n">Scanned</th><th>Oldest</th><th>Newest</th><th class="n">Unique files</th></tr></thead><tbody>${bundleRows}</tbody></table></div>

${
  sum.libraries.length
    ? `<h2>Photo libraries</h2><div class="wrap"><table><thead><tr><th>Bundle</th><th>Library</th><th>Kind</th><th class="n">Files</th></tr></thead><tbody>${libRows}</tbody></table></div>`
    : ''
}
</details>
</main>
<script>
const GROUPS = ${data};
const EXCLUDES = ${excludeJson};
const PREFIX = ${common.length};
const fmtBytes = ${formatBytes.toString()};
const $ = (s) => document.querySelector(s);
const tbody = $('#t tbody');
const STORE = 'tmphotos-selection';
const selected = new Set();
try { for (const k of JSON.parse(localStorage.getItem(STORE) || '[]')) selected.add(k); } catch {}
const save = () => { try { localStorage.setItem(STORE, JSON.stringify([...selected])); } catch {} };
let sortKey = 'bytes', sortDir = -1, view = [];
const day = (ms) => ms == null ? '' : new Date(ms).toISOString().slice(0, 10);
const range = (a, b) => !a ? '' : (a === b ? a : a + ' – ' + b);
const escH = (s) => String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
// A row with other rows beneath it stands only for the files directly in it
// ("path/."), so ticking it does not also take the folders listed separately.
function keyed(rows) {
  const parents = new Set();
  for (const r of rows) {
    const parts = r.path.split('/');
    for (let i = 1; i < parts.length; i++) parents.add(r.bundle + '\\t' + parts.slice(0, i).join('/'));
  }
  for (const r of rows) {
    const nested = parents.has(r.bundle + '\\t' + r.path);
    r.nested = nested;
    r.key = r.bundle + '\\t' + r.path + (nested ? '/.' : '');
  }
  return rows;
}
function rollup(depth) {
  if (!depth) return keyed(GROUPS);
  const m = new Map();
  for (const g of GROUPS) {
    const parts = g.path.split('/');
    const p = g.type === 'library' && parts.length <= depth ? g.path : parts.slice(0, depth).join('/');
    const key = g.bundle + '\\u0000' + p;
    let r = m.get(key);
    if (!r) { r = { ...g, path: p, cameras: {}, type: p === g.path ? g.type : 'folder' }; for (const k of ['files','images','raws','videos','edited','bytes','withExifDate']) r[k] = 0; r.mtimeMin = r.mtimeMax = r.exifMin = r.exifMax = null; m.set(key, r); }
    for (const k of ['files','images','raws','videos','edited','bytes','withExifDate']) r[k] += g[k];
    if (g.mtimeMin != null && (r.mtimeMin == null || g.mtimeMin < r.mtimeMin)) r.mtimeMin = g.mtimeMin;
    if (g.mtimeMax != null && (r.mtimeMax == null || g.mtimeMax > r.mtimeMax)) r.mtimeMax = g.mtimeMax;
    if (g.exifMin && (!r.exifMin || g.exifMin < r.exifMin)) r.exifMin = g.exifMin;
    if (g.exifMax && (!r.exifMax || g.exifMax > r.exifMax)) r.exifMax = g.exifMax;
    for (const [c, n] of Object.entries(g.cameras)) r.cameras[c] = (r.cameras[c] || 0) + n;
  }
  return keyed([...m.values()]);
}
function render() {
  const q = $('#q').value.trim().toLowerCase();
  const min = Number($('#min').value) || 1;
  view = rollup(Number($('#depth').value)).filter((g) => g.files >= min &&
    (!q || (g.bundle + ' ' + g.path + ' ' + Object.keys(g.cameras).join(' ')).toLowerCase().includes(q)));
  view.sort((a, b) => { const x = a[sortKey], y = b[sortKey]; return (x < y ? -1 : x > y ? 1 : 0) * sortDir; });
  tbody.innerHTML = view.map((g, i) => {
    const key = g.key;
    const name = g.path.split('/').slice(PREFIX).join('/') || g.path;
    const cams = Object.entries(g.cameras).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c, n]) => escH(c) + ' (' + n + ')').join(', ');
    const kinds = [g.images && g.images + ' img', g.raws && g.raws + ' raw', g.videos && g.videos + ' vid', g.edited && g.edited + ' edited'].filter(Boolean).join(' · ');
    return '<tr class="' + (g.type === 'library' ? 'lib' : '') + '"><td class="c"><input type="checkbox" data-i="' + i + '"' + (selected.has(key) ? ' checked' : '') + '></td>' +
      '<td class="b">' + escH(g.bundle) + '</td><td class="path">' + escH(name) + (g.type === 'library' ? '<span class="tag">' + escH(g.libraryKind || 'library') + ' library</span>' : '') +
      (g.nested ? ' <span class="inside">(loose files only)</span>' : '') + '</td>' +
      '<td class="n" title="' + kinds + '">' + g.files.toLocaleString('en-US') + ' files</td><td class="n">' + fmtBytes(g.bytes) + '</td>' +
      '<td class="d">' + range(day(g.mtimeMin), day(g.mtimeMax)) + '</td><td class="e">' + range(g.exifMin && g.exifMin.slice(0, 10), g.exifMax && g.exifMax.slice(0, 10)) +
      (g.withExifDate && g.withExifDate < g.files ? ' <span class="muted">(' + g.withExifDate + ')</span>' : '') + '</td><td class="cams">' + cams + '</td></tr>';
  }).join('');
  updateSel();
}
function updateSel() {
  let n = 0, b = 0;
  for (const g of rollup(Number($('#depth').value))) if (selected.has(g.key)) { n += g.files; b += g.bytes; }
  $('#selinfo').textContent = selected.size ? selected.size + ' selected · ' + n.toLocaleString('en-US') + ' files · ' + fmtBytes(b) : '';
  $('#dl').disabled = !selected.size;
}
tbody.addEventListener('change', (e) => {
  const i = e.target.dataset.i; if (i == null) return;
  const key = view[i].key;
  e.target.checked ? selected.add(key) : selected.delete(key); save(); updateSel();
});
tbody.addEventListener('click', (e) => {
  if (e.target.tagName === 'INPUT') return;
  const box = e.target.closest('tr')?.querySelector('input');
  if (box) box.click();
});
$('#all').addEventListener('change', (e) => { for (const g of view) e.target.checked ? selected.add(g.key) : selected.delete(g.key); save(); render(); });
document.querySelectorAll('th[data-k]').forEach((th) => th.addEventListener('click', () => {
  const k = th.dataset.k; sortDir = sortKey === k ? -sortDir : (['files','bytes'].includes(k) ? -1 : 1); sortKey = k; render();
}));
for (const id of ['#q', '#min', '#depth']) $(id).addEventListener('input', render);
$('#sort').addEventListener('input', (e) => { sortKey = e.target.value; sortDir = sortKey === 'path' ? 1 : -1; render(); });
$('#dl').addEventListener('click', () => {
  const text = ['# tmphotos selection: <bundle>\\t<folder prefix>; "!" lines are excluded folders',
    ...EXCLUDES.map((x) => '!' + x), ...[...selected].sort()].join('\\n') + '\\n';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = 'selection.txt'; a.click(); URL.revokeObjectURL(a.href);
});
render();
</script>
</body>
</html>
`;
}
