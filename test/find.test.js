import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { findFiles, globToLike, parseFindPattern } from '../src/find.js';

test('globToLike: * and ? become wildcards, % and _ stay literal', () => {
  assert.equal(globToLike('*Resume*.pdf'), '%Resume%.pdf');
  assert.equal(globToLike('IMG_?.jpg'), 'IMG\\__.jpg');
  assert.equal(globToLike('100%'), '100\\%');
});

test('parseFindPattern: home paths from the start, anything else anywhere', () => {
  assert.deepEqual(parseFindPattern('Resume'), { column: 'relpath', like: '%Resume%' });
  assert.deepEqual(parseFindPattern('~/Documents/Taxes/'), {
    column: 'home_key',
    like: '~/Documents/Taxes%',
  });
  assert.deepEqual(parseFindPattern('~/Documents/*.pdf'), {
    column: 'home_key',
    like: '~/Documents/%.pdf',
  });
  assert.throws(() => parseFindPattern('  '), /Give a path/);
});

function fixture() {
  const db = openDb(':memory:');
  db.exec(`INSERT INTO bundles (id, path, name) VALUES (1, '/b/Old.sparsebundle', 'Old.sparsebundle'),
             (2, '/b/New.backupbundle', 'New.backupbundle');
           INSERT INTO snapshots (id, bundle_id, machine, name) VALUES
             (1, 1, 'Mac', '2014-01-01-000000'), (2, 1, 'Mac', '2015-01-01-000000'),
             (3, 2, '', '2020-01-01-000000')`);
  const add = db.prepare(
    `INSERT INTO files (id, bundle_id, ino, size, mtime_ms, relpath, folder, name, ext, kind,
       first_snapshot_id) VALUES (?, ?, ?, ?, ?, ?, '', '', '', 'other', ?)`,
  );
  const cls = db.prepare(
    "INSERT INTO classes (file_id, home_key, category, action, source) VALUES (?, ?, 'writing', 'keep', 'test')",
  );
  /** @type {[number, number, number, number, string, number][]} */
  const rows = [
    // id, bundle, size, mtime, relpath, snapshot
    [1, 1, 100, 1000, 'Macintosh HD/Users/nhart/Documents/Résumé.pdf'.normalize('NFD'), 1],
    [2, 1, 100, 1000, 'Macintosh HD/Users/nhart/Documents/Résumé.pdf'.normalize('NFD'), 2],
    [3, 2, 100, 1000, 'Data/Users/nick/Documents/Résumé.pdf', 3],
    [4, 2, 120, 2000, 'Data/Users/nick/Documents/Résumé.pdf', 3],
    [5, 2, 50, 3000, 'Data/Users/nick/Pictures/cat.jpg', 3],
  ];
  for (const [id, bundle, size, mtime, relpath, snap] of rows) {
    add.run(id, bundle, id, size, mtime, relpath, snap);
    cls.run(id, `~/${relpath.split('/').slice(3).join('/')}`.normalize('NFC'));
  }
  return db;
}

test('findFiles: groups by file, one numbered hit per backup with its snapshot range', () => {
  const db = fixture();
  const res = findFiles(db, 'résumé');
  assert.equal(res.files, 2);
  assert.equal(res.backups, 2);
  const [newer, older] = res.groups;
  assert.equal(newer.size, 120);
  assert.deepEqual(
    newer.hits.map((h) => [h.n, h.bundle]),
    [[1, 'New.backupbundle']],
  );
  assert.equal(older.path.normalize('NFC'), '~/Documents/Résumé.pdf');
  const oldHit = older.hits.find((h) => h.bundle === 'Old.sparsebundle');
  assert.ok(oldHit);
  assert.equal(oldHit.firstSnapshot, '2014-01-01-000000');
  assert.equal(oldHit.snapshot, '2015-01-01-000000');
  assert.equal(oldHit.snapshots, 2);
  assert.deepEqual(
    older.hits.map((h) => h.n),
    [2, 3],
  );
});

test('findFiles: home paths, backup filter and limit', () => {
  const db = fixture();
  assert.equal(findFiles(db, '~/Pictures').files, 1);
  assert.equal(findFiles(db, '~/Documents/*.pdf').files, 2);
  assert.equal(findFiles(db, '*.pdf', { backup: 'Old' }).files, 1);
  const limited = findFiles(db, 'Users', { limit: 2 });
  assert.equal(limited.more, true);
  assert.equal(findFiles(db, 'nothing-like-this').files, 0);
});
