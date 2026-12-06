import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import {
  MANIFEST,
  PathSet,
  consolidationStatus,
  destForKey,
  isVersionName,
  planConsolidation,
  runConsolidation,
  versionName,
  writeManifest,
} from '../src/consolidate.js';

test('destForKey: home-relative layout, other paths apart, partial packages as folders', () => {
  assert.equal(destForKey('~/Documents/a.pdf'), 'Documents/a.pdf');
  assert.equal(destForKey('/Users/Shared/x.pdf'), 'Outside home folders/Users/Shared/x.pdf');
  assert.equal(
    destForKey('~/Pictures/P.photoslibrary/originals/A/a.heic'),
    'Pictures/P (photoslibrary)/originals/A/a.heic',
  );
  assert.equal(destForKey('~/Documents/Essay.pages/index.xml'), 'Documents/Essay.pages/index.xml');
});

test('versionName and isVersionName', () => {
  const t = Date.UTC(2014, 4, 2, 12);
  assert.equal(versionName('Documents/Resume.docx', t), 'Documents/Resume (2014-05-02).docx');
  assert.equal(versionName('Documents/Resume.docx', t, 2), 'Documents/Resume (2014-05-02 2).docx');
  assert.equal(versionName('notes', t), 'notes (2014-05-02)');
  assert.ok(isVersionName('Documents/Resume (2014-05-02).docx'));
  assert.ok(isVersionName('notes (2014-05-02 3)'));
  assert.ok(!isVersionName('Documents/Resume.docx'));
});

test('PathSet: ignores case, keeps the first spelling of folders, files block folders', () => {
  const s = new PathSet();
  assert.equal(s.take(['Documents/a.txt']), 'Documents/a.txt');
  assert.equal(s.take(['documents/b.txt']), 'Documents/b.txt');
  assert.equal(s.take(['DOCUMENTS/A.TXT', 'Documents/a (2).txt']), 'Documents/a (2).txt');
  s.claim('Desktop/x');
  assert.equal(s.isFree('Desktop/x/inner.txt'), false);
  assert.equal(s.isFree('Documents'), false);
});

/**
 * Two fake HFS+ backups on disk with an index describing them.
 */
function fixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tmphotos-consolidate-'));
  const db = openDb(':memory:');
  const bundles = [
    { id: 1, name: 'A.sparsebundle', machine: 'Old Mac', snap: '2015-01-01-000000', user: 'nhart' },
    { id: 2, name: 'B.sparsebundle', machine: 'New Mac', snap: '2020-01-01-000000', user: 'nick' },
  ];
  for (const b of bundles) {
    const bundlePath = path.join(tmp, b.name);
    fs.mkdirSync(bundlePath);
    db.prepare('INSERT INTO bundles (id, path, name) VALUES (?, ?, ?)').run(
      b.id,
      bundlePath,
      b.name,
    );
    db.prepare('INSERT INTO snapshots (id, bundle_id, machine, name) VALUES (?, ?, ?, ?)').run(
      b.id,
      b.id,
      b.machine,
      b.snap,
    );
  }
  const addFile = db.prepare(
    `INSERT INTO files (id, bundle_id, ino, size, mtime_ms, relpath, folder, name, ext, kind,
       first_snapshot_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 'other', ?)`,
  );
  const addClass = db.prepare(
    "INSERT INTO classes (file_id, home_key, category, action, source) VALUES (?, ?, 'writing', ?, 'test')",
  );
  let id = 0;
  /**
   * @param {number} bundle
   * @param {string} home path under the home folder
   * @param {string} content
   * @param {number} when seconds since 1970
   * @param {string} [action]
   */
  const file = (bundle, home, content, when, action = 'keep') => {
    const b = bundles[bundle - 1];
    const relpath = `Macintosh HD/Users/${b.user}/${home}`;
    const abs = path.join(tmp, `mnt-${b.id}`, 'Backups.backupdb', b.machine, b.snap, relpath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    fs.utimesSync(abs, when, when);
    const st = fs.statSync(abs);
    id++;
    addFile.run(
      id,
      bundle,
      st.ino,
      st.size,
      Math.floor(st.mtimeMs),
      relpath,
      path.dirname(relpath),
      path.basename(relpath),
      bundle,
    );
    addClass.run(id, `~/${home}`, action);
    return id;
  };
  const target = path.join(tmp, 'out');
  /** @param {{ id: number, path: string, name: string }} b */
  const attachBundle = async (b) => ({
    att: /** @type {any} */ ({
      format: 'hfs',
      mountPoint: path.join(tmp, `mnt-${b.id}`),
      bundle: { path: b.path, name: b.name },
    }),
    release: async () => {},
  });
  return { tmp, db, file, target, attachBundle };
}

test('consolidate: plans once per version, copies, links, drops identical versions, resumes', async () => {
  const { tmp, db, file, target, attachBundle } = fixture();
  try {
    const day = 86400;
    // The same file in both backups: read once.
    file(1, 'Documents/a.txt', 'same everywhere', 1000 * day);
    file(2, 'Documents/a.txt', 'same everywhere', 1000 * day);
    // A file that changed: the newer one keeps the name.
    file(1, 'Documents/Resume.txt', 'old resume', 15000 * day);
    file(2, 'Documents/Resume.txt', 'new resume!', 16000 * day);
    // Same content at two paths: one copy, hard-linked.
    file(1, 'Desktop/photo.txt', 'one picture', 2000 * day);
    file(2, 'Pictures/photo copy.txt', 'one picture', 2001 * day);
    // Same path, same content, only the date changed: one file, undated name.
    file(1, 'Documents/touched.txt', 'unchanged', 3000 * day);
    file(2, 'Documents/touched.txt', 'unchanged', 3001 * day);
    // Folder spelled differently on another Mac.
    file(2, 'documents/lower.txt', 'case', 4000 * day);
    file(2, 'Pictures/L.photoslibrary/originals/p.txt', 'library photo', 5000 * day);
    file(1, 'Music/ripped.txt', 'skipped', 6000 * day, 'skip');
    // A photo whose date changed when the library moved: same path and size.
    db.exec("UPDATE files SET kind = 'image' WHERE relpath LIKE '%/originals/p.txt'");
    const moved = file(1, 'Pictures/L.photoslibrary/originals/p.txt', 'library photo', 4500 * day);
    db.prepare("UPDATE files SET kind = 'image' WHERE id = ?").run(moved);

    const dry = planConsolidation(db, target, { dryRun: true });
    assert.equal(dry.files, 11);
    assert.equal(dry.toCopy, 9);
    assert.equal(dry.duplicates, 2);
    assert.equal(dry.older, 2);
    assert.equal(db.prepare('SELECT count(*) AS n FROM consolidated').get()?.n, 0);

    planConsolidation(db, target);
    const res = await runConsolidation(db, target, { attachBundle });
    assert.deepEqual(
      { copied: res.copied, linked: res.linked, same: res.same, failed: res.failed },
      { copied: 7, linked: 1, same: 1, failed: 0 },
    );

    const read = (/** @type {string} */ p) => fs.readFileSync(path.join(target, p), 'utf8');
    assert.equal(read('Documents/a.txt'), 'same everywhere');
    assert.equal(read('Documents/Resume.txt'), 'new resume!');
    assert.equal(read('Documents/Resume (2011-01-26).txt'), 'old resume');
    assert.equal(read('Documents/lower.txt'), 'case');
    assert.equal(read('Pictures/L (photoslibrary)/originals/p.txt'), 'library photo');
    assert.equal(
      fs.statSync(path.join(target, 'Desktop/photo.txt')).ino,
      fs.statSync(path.join(target, 'Pictures/photo copy.txt')).ino,
    );
    assert.equal(read('Documents/touched.txt'), 'unchanged');
    assert.deepEqual(
      fs.readdirSync(path.join(target, 'Documents')).filter((n) => n.startsWith('touched')),
      ['touched.txt'],
    );
    assert.equal(fs.existsSync(path.join(target, 'Music')), false);
    // Dates are kept.
    assert.equal(
      Math.floor(fs.statSync(path.join(target, 'Documents/Resume.txt')).mtimeMs / 1000),
      16000 * day,
    );

    const st = consolidationStatus(db, target);
    assert.equal(st.planned, undefined);
    assert.equal(st.same.files, 3);

    const manifest = writeManifest(db, target);
    assert.equal(path.basename(manifest), MANIFEST);
    const lines = fs.readFileSync(manifest, 'utf8').trim().split('\n');
    assert.equal(lines.length, 12); // header + 11 kept files
    assert.ok(lines.some((l) => l.startsWith('same\tDocuments/a.txt\t')));

    // A second run has nothing left to do.
    planConsolidation(db, target);
    const again = await runConsolidation(db, target, { attachBundle });
    assert.equal(again.total, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('consolidate: a failed file is recorded and retried on the next run', async () => {
  const { tmp, db, file, target, attachBundle } = fixture();
  try {
    const id = file(1, 'Documents/gone.txt', 'here today', 1000);
    planConsolidation(db, target);
    const src = /** @type {any} */ (db.prepare('SELECT relpath FROM files WHERE id = ?').get(id));
    const abs = path.join(
      tmp,
      'mnt-1',
      'Backups.backupdb',
      'Old Mac',
      '2015-01-01-000000',
      src.relpath,
    );
    fs.renameSync(abs, `${abs}.moved`);
    const first = await runConsolidation(db, target, { attachBundle, log: () => {} });
    assert.equal(first.failed, 1);
    assert.equal(consolidationStatus(db, target).failed.files, 1);
    fs.renameSync(`${abs}.moved`, abs);
    const second = await runConsolidation(db, target, { attachBundle });
    assert.equal(second.copied, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
