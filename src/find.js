/**
 * `find`: search the index for files by path, and say which backups (and
 * from which snapshot) hold each one, so it can be opened and examined.
 */

/** @typedef {import('node:sqlite').DatabaseSync} DatabaseSync */

/**
 * Turn a wildcard pattern into a SQL LIKE pattern: "*" matches anything
 * (slashes included) and "?" one character; % and _ are literal.
 *
 * @param {string} glob
 */
export function globToLike(glob) {
  return glob
    .replace(/[\\%_]/g, '\\$&')
    .replace(/\*/g, '%')
    .replace(/\?/g, '_');
}

/**
 * The LIKE pattern for what a person typed, and which column it applies to.
 *
 * - "~/Documents/Taxes" or "~/Documents/*.pdf" match home-relative paths,
 *   the same in every backup, from the start; without a wildcard, everything
 *   inside that folder (or that file) matches.
 * - Anything else ("Resume", "*Resume*2014*.pdf", "Pictures/Kodak") matches
 *   anywhere in the path inside the backup.
 *
 * @param {string} pattern
 * @returns {{ column: 'home_key' | 'relpath', like: string }}
 */
export function parseFindPattern(pattern) {
  const p = pattern.trim();
  if (!p) throw new Error('Give a path or name to search for');
  const wild = /[*?]/.test(p);
  if (p === '~' || p.startsWith('~/')) {
    return { column: 'home_key', like: globToLike(wild ? p : `${p.replace(/\/+$/, '')}*`) };
  }
  return { column: 'relpath', like: globToLike(`*${p}*`) };
}

/**
 * @typedef {object} FindHit
 * @property {number} n            1-based number, for `find --open <n>`
 * @property {string} bundle       bundle file name
 * @property {string} bundlePath
 * @property {string} snapshot     the latest snapshot found with this version (opened by --open)
 * @property {string} firstSnapshot the earliest
 * @property {number} snapshots    how many separately indexed copies the backup has
 * @property {string} machine
 * @property {string} relpath      path inside the snapshot
 */

/**
 * @typedef {object} FindGroup
 * @property {string} path      home-relative key (or the path inside the backup)
 * @property {number} size
 * @property {number} mtimeMs
 * @property {string | null} action   keep | skip | ask, if classified
 * @property {string | null} category
 * @property {FindHit[]} hits   one per backup holding this version
 */

/**
 * Search the index. Matches are grouped by file: the same path, size and date
 * in several backups is one group with a hit per backup.
 *
 * @param {DatabaseSync} db
 * @param {string} pattern
 * @param {{ limit?: number, backup?: string }} [opts]
 * @returns {{ groups: FindGroup[], files: number, more: boolean, backups: number }}
 *   files: distinct files (path, size and date) found
 */
export function findFiles(db, pattern, opts = {}) {
  const { limit = 100 } = opts;
  const { column, like } = parseFindPattern(pattern);
  const col = column === 'home_key' ? 'c.home_key' : 'f.relpath';
  // HFS+ stores names decomposed (é as e + accent); try both forms.
  const likes = [...new Set([like.normalize('NFC'), like.normalize('NFD')])];
  const where = [`(${likes.map(() => `${col} LIKE ? ESCAPE '\\'`).join(' OR ')})`];
  /** @type {(string | number)[]} */
  const params = [...likes];
  if (opts.backup) {
    where.push('b.name LIKE ?');
    params.push(`%${opts.backup}%`);
  }
  const rows = /** @type {any[]} */ (
    db
      .prepare(
        `SELECT f.relpath, f.size, f.mtime_ms, c.home_key, c.action, c.category,
                b.name AS bundle, b.path AS bundle_path, s.name AS snapshot, s.machine
         FROM files f
         JOIN bundles b ON b.id = f.bundle_id
         JOIN snapshots s ON s.id = f.first_snapshot_id
         LEFT JOIN classes c ON c.file_id = f.id
         WHERE ${where.join(' AND ')}
         ORDER BY coalesce(c.home_key, f.relpath), f.mtime_ms DESC, b.name, s.name
         LIMIT ?`,
      )
      .all(...params, limit + 1)
  );
  const more = rows.length > limit;
  if (more) rows.pop();

  /** @type {Map<string, FindGroup>} */
  const groups = new Map();
  for (const r of rows) {
    const key = `${r.home_key ?? r.relpath}\t${r.size}\t${r.mtime_ms}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        path: r.home_key ?? r.relpath,
        size: r.size,
        mtimeMs: r.mtime_ms,
        action: r.action ?? null,
        category: r.category ?? null,
        hits: [],
      };
      groups.set(key, g);
    }
    const hit = g.hits.find((h) => h.bundle === r.bundle);
    if (hit) {
      // Rows come in snapshot order: keep the first, move on to the latest.
      hit.snapshot = r.snapshot;
      hit.machine = r.machine;
      hit.relpath = r.relpath;
      hit.snapshots++;
    } else {
      g.hits.push({
        n: 0,
        bundle: r.bundle,
        bundlePath: r.bundle_path,
        snapshot: r.snapshot,
        firstSnapshot: r.snapshot,
        snapshots: 1,
        machine: r.machine,
        relpath: r.relpath,
      });
    }
  }
  let n = 0;
  for (const g of groups.values()) for (const h of g.hits) h.n = ++n;
  return {
    groups: [...groups.values()],
    files: groups.size,
    more,
    backups: new Set(rows.map((r) => r.bundle)).size,
  };
}
