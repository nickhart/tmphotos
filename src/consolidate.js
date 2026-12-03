import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { MEDIA_KINDS } from './classify.js';
import { copyVerified, sameAsIndexed, sha256File, snapshotRoot } from './extract.js';
import { unmountPath } from './mount.js';
import { SOURCE_LOST } from './scan.js';

/**
 * Consolidation: copy every file triage keeps, from every backup, into one
 * folder tree laid out like a home folder ("Documents/...", "Pictures/...").
 *
 * - Planning (from the index alone) gives each kept file a path. Copies of the
 *   same file in several backups (same home-relative path, size and date) are
 *   read once (for photos and videos, same path and size is enough: their
 *   dates change when a library moves to another Mac). When a path held
 *   different files over the years, the newest
 *   keeps the name and older ones get their date: "Resume (2014-05-02).docx".
 * - Copying streams each file once, checks its SHA-256 against a re-read of
 *   the copy, and then looks the checksum up: content already copied under
 *   another path becomes a hard link to it (no extra space); an older version
 *   identical to another version of the same path is dropped.
 * - Every step is recorded in the `consolidated` table, so a stopped run
 *   resumes where it left off, and a manifest lists where everything came from.
 */

/** @typedef {import('node:sqlite').DatabaseSync} DatabaseSync */
/** @typedef {import('./mount.js').Attachment} Attachment */

export const OUTSIDE_HOME = 'Outside home folders';
export const MANIFEST = 'tmphotos-manifest.tsv';

// Packages whose kept contents are only part of the original (photos without
// the library database, say): renamed so Finder shows them as plain folders.
const PARTIAL_PACKAGES = new Set(
  'photoslibrary photolibrary migratedphotolibrary aplibrary imovielibrary fcpbundle tvlibrary musiclibrary'.split(
    ' ',
  ),
);

/**
 * Path in the target for a home-relative key.
 *
 *   "~/Documents/a.pdf"                     -> "Documents/a.pdf"
 *   "/Users/Shared/x.pdf"                   -> "Outside home folders/Users/Shared/x.pdf"
 *   "~/Pictures/P.photoslibrary/originals/a" -> "Pictures/P (photoslibrary)/originals/a"
 *
 * @param {string} key
 */
export function destForKey(key) {
  const rel = key.startsWith('~/') ? key.slice(2) : `${OUTSIDE_HOME}${key}`;
  const parts = rel.split('/');
  return parts.map((p, i) => (i < parts.length - 1 ? unpackage(p) : p)).join('/');
}

/** @param {string} dir */
function unpackage(dir) {
  const dot = dir.lastIndexOf('.');
  if (dot <= 0) return dir;
  const ext = dir.slice(dot + 1);
  return PARTIAL_PACKAGES.has(ext.toLowerCase()) ? `${dir.slice(0, dot)} (${ext})` : dir;
}

/**
 * Name for an older version of a file: "a.docx" -> "a (2014-05-02).docx";
 * n > 1 adds a counter for several versions on one day.
 *
 * @param {string} rel
 * @param {number} mtimeMs
 * @param {number} [n]
 */
export function versionName(rel, mtimeMs, n = 1) {
  const date = new Date(mtimeMs).toISOString().slice(0, 10);
  const slash = rel.lastIndexOf('/');
  const dir = rel.slice(0, slash + 1);
  const base = rel.slice(slash + 1);
  const ext = path.posix.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  return `${dir}${stem} (${date}${n > 1 ? ` ${n}` : ''})${ext}`;
}

const DATED = /\(\d{4}-\d{2}-\d{2}(?: \d+)?\)(\.[^./]*)?$/;

/** True for a name made by versionName. @param {string} rel */
export function isVersionName(rel) {
  return DATED.test(rel);
}

/**
 * Paths already handed out, compared ignoring case and Unicode form (the
 * target may be shared with Macs, whose file systems ignore case), keeping
 * the first spelling seen for each folder.
 */
export class PathSet {
  constructor() {
    /** @type {Set<string>} */
    this.files = new Set();
    /** @type {Map<string, string>} folder (folded) -> its spelling */
    this.dirs = new Map();
  }

  /** @param {string} s */
  static fold(s) {
    return s.normalize('NFC').toLowerCase();
  }

  /** The path with folders spelled as first seen. @param {string} rel */
  canonical(rel) {
    const parts = rel.split('/');
    let folded = '';
    for (let i = 0; i < parts.length - 1; i++) {
      folded += (i ? '/' : '') + PathSet.fold(parts[i]);
      const known = this.dirs.get(folded);
      if (known !== undefined) parts[i] = known;
    }
    return parts.join('/');
  }

  /** @param {string} rel */
  isFree(rel) {
    const f = PathSet.fold(rel);
    if (this.files.has(f) || this.dirs.has(f)) return false;
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (this.files.has(parts.slice(0, i).join('/'))) return false;
    }
    return true;
  }

  /** @param {string} rel */
  claim(rel) {
    const parts = rel.split('/');
    let folded = '';
    for (let i = 0; i < parts.length - 1; i++) {
      folded += (i ? '/' : '') + PathSet.fold(parts[i]);
      if (!this.dirs.has(folded)) this.dirs.set(folded, parts[i]);
    }
    this.files.add(PathSet.fold(rel));
  }

  /**
   * Claim the first free candidate.
   *
   * @param {Iterable<string>} candidates
   */
  take(candidates) {
    for (const c of candidates) {
      const rel = this.canonical(c);
      if (this.isFree(rel)) {
        this.claim(rel);
        return rel;
      }
    }
    throw new Error('No free name found after 1000 tries');
  }
}

/**
 * @param {string} base
 * @param {number | null} mtimeMs null for the newest version (its own name first)
 */
function* candidateNames(base, mtimeMs) {
  if (mtimeMs === null) yield base;
  const when = mtimeMs ?? Date.now();
  for (let n = 1; n < 1000; n++) yield versionName(base, when, n);
}

/**
 * @typedef {object} PlanResult
 * @property {number} files       kept files not planned before
 * @property {number} toCopy      files to read (one per distinct version)
 * @property {number} bytes       bytes to read
 * @property {number} duplicates  copies of a planned file in another backup
 * @property {number} older       older versions given a dated name
 * @property {{ bundle: string, files: number, bytes: number }[]} byBundle
 * @property {string[]} examples  a few dated names
 */

/**
 * Give every kept file not yet planned for this target a destination, and
 * record it (unless dryRun).
 *
 * @param {DatabaseSync} db
 * @param {string} target absolute
 * @param {{ dryRun?: boolean }} [opts]
 * @returns {PlanResult}
 */
export function planConsolidation(db, target, opts = {}) {
  const names = new PathSet();
  for (const r of /** @type {{ dest: string }[]} */ (
    db.prepare('SELECT dest FROM consolidated WHERE target = ? AND dest IS NOT NULL').all(target)
  )) {
    names.claim(r.dest);
  }
  const rows = /** @type {any[]} */ (
    db
      .prepare(
        `SELECT f.id, c.home_key, f.size, f.mtime_ms, f.kind, b.name AS bundle
         FROM classes c JOIN files f ON f.id = c.file_id JOIN bundles b ON b.id = f.bundle_id
         WHERE c.action = 'keep'
           AND NOT EXISTS (SELECT 1 FROM consolidated x WHERE x.target = ? AND x.file_id = f.id)
         ORDER BY c.home_key, f.mtime_ms DESC, f.id`,
      )
      .all(target)
  );

  /** @type {{ id: number, dest: string | null, status: string, source: number | null }[]} */
  const planned = [];
  /** @type {PlanResult} */
  const res = {
    files: rows.length,
    toCopy: 0,
    bytes: 0,
    duplicates: 0,
    older: 0,
    byBundle: [],
    examples: [],
  };
  /** @type {Map<string, { files: number, bytes: number }>} */
  const byBundle = new Map();

  for (let i = 0; i < rows.length;) {
    const key = rows[i].home_key;
    const base = destForKey(key);
    /** @type {Map<string, number>} "size/mtime" -> representative file id */
    const versions = new Map();
    for (; i < rows.length && rows[i].home_key === key; i++) {
      const r = rows[i];
      // Photos and videos at the same path with the same size are the same
      // picture: their dates change when a library moves to another Mac.
      // Other files must match in date too.
      const v = MEDIA_KINDS.includes(r.kind) ? `${r.size}` : `${r.size}/${r.mtime_ms}`;
      const rep = versions.get(v);
      if (rep !== undefined) {
        planned.push({ id: r.id, dest: null, status: 'same', source: rep });
        res.duplicates++;
        continue;
      }
      const newest = versions.size === 0;
      versions.set(v, r.id);
      const dest = names.take(candidateNames(base, newest ? null : r.mtime_ms));
      if (!newest) {
        res.older++;
        if (res.examples.length < 8) res.examples.push(dest);
      }
      planned.push({ id: r.id, dest, status: 'planned', source: null });
      res.toCopy++;
      res.bytes += r.size;
      const b = byBundle.get(r.bundle) ?? { files: 0, bytes: 0 };
      b.files++;
      b.bytes += r.size;
      byBundle.set(r.bundle, b);
    }
  }
  res.byBundle = [...byBundle]
    .map(([bundle, v]) => ({ bundle, ...v }))
    .sort((a, b) => b.bytes - a.bytes);

  if (!opts.dryRun && planned.length) {
    const ins = db.prepare(
      'INSERT INTO consolidated (target, file_id, dest, status, source_id) VALUES (?, ?, ?, ?, ?)',
    );
    db.exec('BEGIN');
    try {
      for (const p of planned) ins.run(target, p.id, p.dest, p.status, p.source);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return res;
}

/**
 * Status counts for a target.
 *
 * @param {DatabaseSync} db
 * @param {string} target
 */
export function consolidationStatus(db, target) {
  const rows = /** @type {{ status: string, files: number, bytes: number }[]} */ (
    db
      .prepare(
        `SELECT x.status, count(*) AS files, coalesce(sum(f.size), 0) AS bytes
         FROM consolidated x JOIN files f ON f.id = x.file_id WHERE x.target = ? GROUP BY x.status`,
      )
      .all(target)
  );
  return Object.fromEntries(rows.map((r) => [r.status, { files: r.files, bytes: r.bytes }]));
}

/**
 * @typedef {object} RunProgress
 * @property {number} done
 * @property {number} total
 * @property {number} bytes
 * @property {number} totalBytes
 * @property {number} copied
 * @property {number} linked
 * @property {number} same
 * @property {number} failed
 * @property {string} [file]
 */

/**
 * @typedef {object} RunOptions
 * @property {(bundle: { id: number, path: string, name: string }) => Promise<{ att: Attachment, release: () => Promise<void> }>} attachBundle
 * @property {string[]} [bundles] only these bundle names
 * @property {AbortSignal} [signal]
 * @property {(p: RunProgress) => void} [onProgress]
 * @property {(msg: string) => void} [log]
 */

/**
 * Copy every planned (or previously failed) file.
 *
 * @param {DatabaseSync} db
 * @param {string} target absolute, already checked to be outside the sources
 * @param {RunOptions} opts
 */
export async function runConsolidation(db, target, opts) {
  const log = opts.log ?? (() => {});
  let todo = /** @type {any[]} */ (
    db
      .prepare(
        `SELECT x.file_id, x.dest, f.bundle_id, f.size, f.mtime_ms, f.relpath, c.home_key,
                b.name AS bundle, b.path AS bundle_path,
                s.name AS snapshot_name, s.machine, s.apfs_name, f.first_snapshot_id
         FROM consolidated x
         JOIN files f ON f.id = x.file_id
         JOIN classes c ON c.file_id = f.id
         JOIN bundles b ON b.id = f.bundle_id
         JOIN snapshots s ON s.id = f.first_snapshot_id
         WHERE x.target = ? AND x.status IN ('planned', 'failed') AND c.action = 'keep'
         ORDER BY f.bundle_id, f.first_snapshot_id, x.dest`,
      )
      .all(target)
  );
  if (opts.bundles?.length) todo = todo.filter((t) => opts.bundles?.includes(t.bundle));

  /** @type {RunProgress} */
  const p = {
    done: 0,
    total: todo.length,
    bytes: 0,
    totalBytes: todo.reduce((a, t) => a + t.size, 0),
    copied: 0,
    linked: 0,
    same: 0,
    failed: 0,
  };
  if (!todo.length) return p;

  await fsp.mkdir(target, { recursive: true });
  const st = fs.statfsSync(target);
  const free = Number(st.bavail) * Number(st.bsize);
  if (free < p.totalBytes) {
    throw new Error(
      `Not enough space in ${target}: ${p.totalBytes} bytes to copy, ${free} available`,
    );
  }

  const q = {
    twin: db.prepare(
      `SELECT x.file_id, x.dest, c.home_key FROM consolidated x JOIN classes c ON c.file_id = x.file_id
       WHERE x.target = ? AND x.sha256 = ? AND x.status = 'copied' AND x.file_id != ? LIMIT 1`,
    ),
    set: db.prepare(
      `UPDATE consolidated SET status = ?, dest = ?, sha256 = ?, source_id = ?, error = ?,
         updated_at = datetime('now') WHERE target = ? AND file_id = ?`,
    ),
    repoint: db.prepare('UPDATE consolidated SET source_id = ? WHERE target = ? AND source_id = ?'),
  };

  /** @type {Map<number, any[]>} */
  const byBundle = new Map();
  for (const t of todo) {
    const list = byBundle.get(t.bundle_id) ?? [];
    list.push(t);
    byBundle.set(t.bundle_id, list);
  }

  for (const [, files] of byBundle) {
    if (opts.signal?.aborted) break;
    const first = files[0];
    if (!fs.existsSync(first.bundle_path)) {
      throw new Error(
        `${first.bundle_path} is not reachable. Check the backups share is mounted, then run the same command again to resume.`,
      );
    }
    log(`${first.bundle}: ${files.length.toLocaleString('en-US')} files`);
    const { att, release } = await opts.attachBundle({
      id: first.bundle_id,
      path: first.bundle_path,
      name: first.bundle,
    });
    try {
      /** @type {Map<number, any[]>} */
      const bySnap = new Map();
      for (const f of files) {
        const list = bySnap.get(f.first_snapshot_id) ?? [];
        list.push(f);
        bySnap.set(f.first_snapshot_id, list);
      }
      for (const [, group] of bySnap) {
        if (opts.signal?.aborted) break;
        const { root, ourMount } = await snapshotRoot(att, group[0]);
        try {
          for (const f of group) {
            if (opts.signal?.aborted) break;
            try {
              const outcome = await copyOne(db, q, target, f, path.join(root, f.relpath));
              p[outcome]++;
            } catch (err) {
              const e = /** @type {NodeJS.ErrnoException} */ (err);
              if (e.code && SOURCE_LOST.has(e.code)) {
                throw new Error(
                  `Lost access to the backup while reading ${f.relpath} (${e.code}). ` +
                    'Check the share is mounted and run the same command again to resume.',
                  { cause: err },
                );
              }
              p.failed++;
              q.set.run('failed', f.dest, null, null, e.message, target, f.file_id);
              log(`FAILED ${f.relpath}: ${e.message}`);
            }
            p.done++;
            p.bytes += f.size;
            opts.onProgress?.({ ...p, file: f.dest });
          }
        } finally {
          if (ourMount) await unmountPath(ourMount).catch(() => {});
        }
      }
    } finally {
      await release();
    }
  }
  return p;
}

/**
 * Copy one file and de-duplicate it by checksum.
 *
 * @param {DatabaseSync} db
 * @param {Record<string, import('node:sqlite').StatementSync>} q
 * @param {string} target
 * @param {any} f
 * @param {string} src
 * @returns {Promise<'copied' | 'linked' | 'same'>}
 */
async function copyOne(db, q, target, f, src) {
  const big = await fsp.lstat(src, { bigint: true });
  if (!big.isFile()) throw new Error('source is not a regular file');
  if (!sameAsIndexed(big, f)) {
    throw new Error('source no longer matches the index (size or date changed)');
  }
  const st = await fsp.lstat(src);
  const abs = path.join(target, f.dest);
  await fsp.rm(`${abs}.tmphotos-partial`, { force: true });
  /** @type {string} */
  let sha;
  const there = await fsp.lstat(abs).catch(() => null);
  if (there) {
    // Left by a run stopped after the copy but before it was recorded.
    const [a, b] = await Promise.all([sha256File(src), sha256File(abs)]);
    if (a !== b) throw new Error(`a different file is already at ${abs}`);
    sha = a;
  } else {
    sha = await copyVerified(src, abs, st);
  }

  const twin = /** @type {any} */ (q.twin.get(target, sha, f.file_id));
  if (!twin) {
    q.set.run('copied', f.dest, sha, null, null, target, f.file_id);
    return 'copied';
  }
  const twinAbs = path.join(target, twin.dest);
  if (twin.home_key === f.home_key) {
    // Two versions of one path with the same content: keep one, preferring
    // the undated name.
    if (isVersionName(twin.dest) && !isVersionName(f.dest)) {
      db.exec('BEGIN');
      try {
        q.set.run('copied', f.dest, sha, null, null, target, f.file_id);
        q.set.run('same', null, sha, f.file_id, null, target, twin.file_id);
        q.repoint.run(f.file_id, target, twin.file_id);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      await fsp.rm(twinAbs, { force: true });
      return 'same'; // counted as the identical version dropped
    }
    await fsp.rm(abs, { force: true });
    q.set.run('same', null, sha, twin.file_id, null, target, f.file_id);
    q.repoint.run(twin.file_id, target, f.file_id);
    return 'same';
  }
  // Same content under another path: share the copy.
  await fsp.rm(abs, { force: true });
  await fsp.link(twinAbs, abs);
  q.set.run('linked', f.dest, sha, twin.file_id, null, target, f.file_id);
  return 'linked';
}

/**
 * Write the manifest: one line per kept file in the backups, with where its
 * content is in the target. Written to a temp file and renamed into place.
 *
 * @param {DatabaseSync} db
 * @param {string} target
 * @returns {string} manifest path
 */
export function writeManifest(db, target) {
  const file = path.join(target, MANIFEST);
  fs.mkdirSync(target, { recursive: true });
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    const cols = [
      'status',
      'path',
      'sha256',
      'size',
      'modified',
      'backup',
      'snapshot',
      'path_in_backup',
      'same_as',
    ];
    fs.writeSync(fd, `${cols.join('\t')}\n`);
    const rows = db
      .prepare(
        `SELECT x.status, x.dest, x.sha256, f.size, f.mtime_ms, b.name AS bundle,
                s.name AS snapshot, f.relpath, src.dest AS source_dest
         FROM consolidated x
         JOIN files f ON f.id = x.file_id
         JOIN bundles b ON b.id = f.bundle_id
         JOIN snapshots s ON s.id = f.first_snapshot_id
         LEFT JOIN consolidated src ON src.target = x.target AND src.file_id = x.source_id
         WHERE x.target = ?
         ORDER BY coalesce(x.dest, src.dest), b.name, f.relpath`,
      )
      .iterate(target);
    const clean = (/** @type {unknown} */ v) => String(v ?? '').replace(/[\t\n\r]/g, ' ');
    let buf = '';
    for (const r of /** @type {Iterable<any>} */ (rows)) {
      buf += `${[
        r.status,
        r.dest ?? r.source_dest,
        r.sha256,
        r.size,
        new Date(r.mtime_ms).toISOString(),
        r.bundle,
        r.snapshot,
        r.relpath,
        r.status === 'linked' || r.status === 'same' ? r.source_dest : '',
      ]
        .map(clean)
        .join('\t')}\n`;
      if (buf.length > 1 << 20) {
        fs.writeSync(fd, buf);
        buf = '';
      }
    }
    fs.writeSync(fd, buf);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  return file;
}
