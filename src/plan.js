import { CATEGORIES, compileDecisions, listDecisions, normalizePattern } from './triage.js';

/**
 * Read-only views over the classes table: the plan (what would be kept),
 * the largest undecided folders, and a summary of one folder for triage.
 *
 * "Unique" counts treat files with the same size, name and modification time
 * as one: the same file copied between Macs or kept in several backups. It is
 * an estimate; `extract --dedupe` confirms duplicates by checksum.
 */

/** @typedef {import('node:sqlite').DatabaseSync} DatabaseSync */

/**
 * @typedef {object} PlanRow
 * @property {string} category
 * @property {string} action
 * @property {number} files      copies across all backups
 * @property {number} bytes
 * @property {number} uniqueFiles
 * @property {number} uniqueBytes
 */

/**
 * Totals per category and action.
 *
 * @param {DatabaseSync} db
 * @returns {{ rows: PlanRow[], totals: Record<string, { files: number, bytes: number, uniqueFiles: number, uniqueBytes: number }> }}
 */
export function planSummary(db) {
  const rows = /** @type {PlanRow[]} */ (
    db
      .prepare(
        `SELECT category, action, sum(copies) AS files, sum(bytes) AS bytes,
                count(*) AS uniqueFiles, sum(size) AS uniqueBytes
         FROM (SELECT c.category, c.action, f.size, count(*) AS copies, sum(f.size) AS bytes
               FROM classes c JOIN files f ON f.id = c.file_id
               GROUP BY c.category, c.action, f.size, f.name, f.mtime_ms)
         GROUP BY category, action
         ORDER BY CASE action WHEN 'keep' THEN 0 WHEN 'ask' THEN 1 ELSE 2 END, uniqueBytes DESC`,
      )
      .all()
  );
  // Per action, a file kept under two categories still counts once.
  const totals = Object.fromEntries(
    /** @type {any[]} */ (
      db
        .prepare(
          `SELECT action, sum(copies) AS files, sum(bytes) AS bytes, count(*) AS uniqueFiles,
                  sum(size) AS uniqueBytes
           FROM (SELECT c.action, f.size, count(*) AS copies, sum(f.size) AS bytes
                 FROM classes c JOIN files f ON f.id = c.file_id
                 GROUP BY c.action, f.size, f.name, f.mtime_ms)
           GROUP BY action`,
        )
        .all()
    ).map((r) => [r.action, r]),
  );
  return { rows, totals };
}

/**
 * Folder a key belongs to at a given depth: "~/Documents/Old/x/y.pdf" at
 * depth 2 -> "~/Documents/Old". Files shallower than that group under their
 * own folder.
 *
 * @param {string} key
 * @param {number} depth folders below "~" (or "/")
 */
export function folderAtDepth(key, depth) {
  const parts = key.split('/');
  const folders = parts.slice(0, -1);
  return folders.slice(0, Math.min(folders.length, depth + 1)).join('/') || '/';
}

/**
 * @typedef {object} FolderGroup
 * @property {string} folder
 * @property {number} files
 * @property {number} bytes
 * @property {number} uniqueFiles
 * @property {number} uniqueBytes
 * @property {{ category: string, files: number }[]} categories  largest first
 */

/**
 * Group files with an action (default: undecided) by folder.
 *
 * @param {DatabaseSync} db
 * @param {{ action?: string, depth?: number, limit?: number, under?: string, category?: string }} [opts]
 * @returns {FolderGroup[]} largest unique size first
 */
export function folderGroups(db, opts = {}) {
  const { action = 'ask', depth = 2, limit = 30 } = opts;
  const where = ['c.action = ?'];
  /** @type {(string | number)[]} */
  const params = [action];
  if (opts.category) {
    where.push('c.category = ?');
    params.push(opts.category);
  }
  if (opts.under) {
    const p = normalizePattern(opts.under);
    where.push('c.home_key >= ? AND c.home_key < ?');
    params.push(`${p}/`, `${p}0`);
  }
  const rows = db
    .prepare(
      `SELECT c.home_key, c.category, f.size, f.name, f.mtime_ms
       FROM classes c JOIN files f ON f.id = c.file_id WHERE ${where.join(' AND ')}`,
    )
    .iterate(...params);
  /** @type {Map<string, { files: number, bytes: number, seen: Set<string>, uniqueBytes: number, cats: Map<string, number> }>} */
  const groups = new Map();
  for (const r of /** @type {Iterable<any>} */ (rows)) {
    const folder = folderAtDepth(r.home_key, depth);
    let g = groups.get(folder);
    if (!g) {
      g = { files: 0, bytes: 0, seen: new Set(), uniqueBytes: 0, cats: new Map() };
      groups.set(folder, g);
    }
    g.files++;
    g.bytes += r.size;
    const id = `${r.size}\t${r.name}\t${r.mtime_ms}`;
    if (!g.seen.has(id)) {
      g.seen.add(id);
      g.uniqueBytes += r.size;
    }
    g.cats.set(r.category, (g.cats.get(r.category) ?? 0) + 1);
  }
  return [...groups]
    .map(([folder, g]) => ({
      folder,
      files: g.files,
      bytes: g.bytes,
      uniqueFiles: g.seen.size,
      uniqueBytes: g.uniqueBytes,
      categories: [...g.cats]
        .map(([category, files]) => ({ category, files }))
        .sort((a, b) => b.files - a.files),
    }))
    .sort((a, b) => b.uniqueBytes - a.uniqueBytes)
    .slice(0, limit);
}

/**
 * Everything triage needs to know about one folder, from the index.
 *
 * @param {DatabaseSync} db
 * @param {string} folder home-relative ("~/Documents/Old") or volume-relative ("/Users/Shared")
 * @param {{ samples?: number, subfolders?: number }} [opts]
 */
export function inspectFolder(db, folder, opts = {}) {
  const { samples = 15, subfolders = 25 } = opts;
  const key = normalizePattern(folder);
  const sql = `SELECT c.home_key, c.category, c.action, c.source, f.size, f.name, f.ext, f.kind,
                      f.mtime_ms, f.exif_date, f.camera_make, f.camera_model, f.relpath,
                      b.name AS bundle
               FROM classes c JOIN files f ON f.id = c.file_id JOIN bundles b ON b.id = f.bundle_id`;
  let rows = /** @type {any[]} */ (
    db
      .prepare(`${sql} WHERE c.home_key = ? OR (c.home_key >= ? AND c.home_key < ?)`)
      .all(key, `${key}/`, `${key}0`)
  );
  let matched = key;
  if (!rows.length) {
    // Same folder with different capitalisation (folders get renamed over the years).
    rows = /** @type {any[]} */ (
      db.prepare(`${sql} WHERE c.home_key LIKE ? ESCAPE '\\'`).all(`${likeEscape(key)}/%`)
    );
    if (rows.length) matched = `${key} (ignoring case)`;
  }

  const seen = new Set();
  let uniqueBytes = 0;
  let bytes = 0;
  /** @type {Map<string, { files: number, bytes: number }>} */
  const byCatAction = new Map();
  /** @type {Map<string, { files: number, bytes: number }>} */
  const byExt = new Map();
  /** @type {Map<string, number>} */
  const cameras = new Map();
  /** @type {Map<string, Set<string>>} bundle -> users */
  const bundles = new Map();
  /** @type {Map<number, number>} */
  const years = new Map();
  /** @type {Map<string, { files: number, bytes: number, actions: Map<string, number>, cats: Map<string, number> }>} */
  const subs = new Map();
  /** @type {Map<string, any>} */
  const uniqueRows = new Map();
  const depth = matched.startsWith(key) ? key.split('/').length : 0;

  for (const r of rows) {
    bytes += r.size;
    const id = `${r.size}\t${r.name}\t${r.mtime_ms}`;
    if (!seen.has(id)) {
      seen.add(id);
      uniqueBytes += r.size;
      uniqueRows.set(id, r);
    }
    bump(byCatAction, `${r.action}\t${r.category}`, r.size);
    bump(byExt, r.ext || '(none)', r.size);
    const cam = [r.camera_make, r.camera_model].filter(Boolean).join(' ');
    if (cam) cameras.set(cam, (cameras.get(cam) ?? 0) + 1);
    const user = r.relpath.split('/')[2] ?? '';
    if (!bundles.has(r.bundle)) bundles.set(r.bundle, new Set());
    if (r.home_key.startsWith('~/')) bundles.get(r.bundle)?.add(user);
    const year = new Date(r.exif_date ?? r.mtime_ms).getUTCFullYear();
    if (Number.isFinite(year)) years.set(year, (years.get(year) ?? 0) + 1);
    const parts = r.home_key.split('/');
    const sub =
      depth && parts.length > depth + 1 ? parts.slice(0, depth + 1).join('/') : '(files here)';
    let s = subs.get(sub);
    if (!s) {
      s = { files: 0, bytes: 0, actions: new Map(), cats: new Map() };
      subs.set(sub, s);
    }
    s.files++;
    s.bytes += r.size;
    s.actions.set(r.action, (s.actions.get(r.action) ?? 0) + 1);
    s.cats.set(r.category, (s.cats.get(r.category) ?? 0) + 1);
  }

  const uniq = [...uniqueRows.values()];
  const largest = [...uniq].sort((a, b) => b.size - a.size).slice(0, Math.ceil(samples / 3));
  const spread = evenly(
    uniq.filter((r) => !largest.includes(r)).sort((a, b) => (a.home_key < b.home_key ? -1 : 1)),
    samples - largest.length,
  );
  const decisions = compileDecisions(listDecisions(db));
  return {
    folder: matched,
    files: rows.length,
    bytes,
    uniqueFiles: seen.size,
    uniqueBytes,
    decision: decisions.under(key),
    bundles: [...bundles].map(([name, users]) => ({ name, users: [...users] })),
    years: [...years].sort((a, b) => a[0] - b[0]).map(([year, files]) => ({ year, files })),
    actions: [...byCatAction]
      .map(([k, v]) => {
        const [action, category] = k.split('\t');
        return { action, category, ...v };
      })
      .sort((a, b) => b.bytes - a.bytes),
    extensions: [...byExt]
      .map(([ext, v]) => ({ ext, ...v }))
      .sort((a, b) => b.files - a.files)
      .slice(0, 12),
    cameras: [...cameras]
      .map(([camera, files]) => ({ camera, files }))
      .sort((a, b) => b.files - a.files)
      .slice(0, 8),
    subfolders: [...subs]
      .map(([path, s]) => ({
        path,
        files: s.files,
        bytes: s.bytes,
        actions: Object.fromEntries(s.actions),
        category: [...s.cats].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
      }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, subfolders),
    samples: [...largest, ...spread].map((r) => ({
      key: r.home_key,
      size: r.size,
      modified: new Date(r.mtime_ms).toISOString().slice(0, 10),
      category: r.category,
      action: r.action,
    })),
  };
}

/** @param {string} s */
function likeEscape(s) {
  return s.replace(/[\\%_]/g, '\\$&');
}

/**
 * @param {Map<string, { files: number, bytes: number }>} map
 * @param {string} key
 * @param {number} size
 */
function bump(map, key, size) {
  const v = map.get(key) ?? { files: 0, bytes: 0 };
  v.files++;
  v.bytes += size;
  map.set(key, v);
}

/**
 * Pick n items spread evenly through a list.
 *
 * @template T
 * @param {T[]} list
 * @param {number} n
 * @returns {T[]}
 */
function evenly(list, n) {
  if (n <= 0) return [];
  if (list.length <= n) return list;
  const step = list.length / n;
  return Array.from({ length: n }, (_, i) => list[Math.floor(i * step)]);
}

/**
 * How many files and bytes a decision now covers.
 *
 * @param {DatabaseSync} db
 * @param {string} pattern normalised
 */
export function decisionImpact(db, pattern) {
  return /** @type {{ files: number, bytes: number }} */ (
    db
      .prepare(
        'SELECT count(*) AS files, coalesce(sum(f.size), 0) AS bytes FROM classes c JOIN files f ON f.id = c.file_id WHERE c.source = ?',
      )
      .get(`decision:${pattern}`)
  );
}

export { CATEGORIES };
