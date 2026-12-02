import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import {
  addDecision,
  applyRules,
  classifyAll,
  compileDecisions,
  compilePattern,
  ensureClassified,
  homeKey,
  listDecisions,
  normalizePattern,
  removeDecision,
} from '../src/triage.js';
import {
  decisionImpact,
  folderAtDepth,
  folderGroups,
  inspectFolder,
  planSummary,
} from '../src/plan.js';

test('homeKey strips the volume, Users and user name', () => {
  assert.deepEqual(homeKey('Macintosh HD - Data/Users/nick/Documents/a.pdf'), {
    key: '~/Documents/a.pdf',
    user: 'nick',
  });
  assert.equal(homeKey('Macintosh HD/Users/nhart/Documents/a.pdf').key, '~/Documents/a.pdf');
  assert.equal(homeKey('Macintosh HD/Users/Shared/x.jpg').key, '/Users/Shared/x.jpg');
  assert.equal(homeKey('Recovery/boot.efi').key, '/boot.efi');
  assert.equal(homeKey('Macintosh HD/Users/nick/a.txt').key, '~/a.txt');
});

test('normalizePattern makes patterns home-relative and drops trailing slashes', () => {
  assert.equal(normalizePattern('Documents/Old/'), '~/Documents/Old');
  assert.equal(normalizePattern('~/Desktop'), '~/Desktop');
  assert.equal(normalizePattern('/Users/Shared'), '/Users/Shared');
  assert.equal(normalizePattern('**/node_modules'), '**/node_modules');
});

test('a pattern covers the folder and everything inside it', () => {
  const m = compilePattern('~/Documents/Old');
  assert.ok(m('~/Documents/Old'));
  assert.ok(m('~/Documents/Old/a/b.pdf'));
  assert.ok(m('~/documents/old/x.pdf'), 'case-insensitive');
  assert.ok(!m('~/Documents/Older/x.pdf'));
  const g = compilePattern('~/**/Podcasts');
  assert.ok(g('~/Music/Podcasts/ep1.mp3'));
});

test('the most specific decision wins', () => {
  const now = '2026-01-01 00:00:00';
  const d = (
    /** @type {number} */ id,
    /** @type {string} */ pattern,
    /** @type {'keep' | 'skip'} */ action,
  ) => ({
    id,
    pattern,
    action,
    category: null,
    reason: null,
    decided_by: 'user',
    decided_at: now,
  });
  const c = compileDecisions([
    d(1, '~/Documents', 'skip'),
    d(2, '~/Documents/Novel', 'keep'),
    d(3, '~/**/*.mov', 'skip'),
  ]);
  assert.equal(c.under('~/Documents/a.pdf')?.id, 1);
  assert.equal(c.under('~/Documents/Novel/ch1.docx')?.id, 2);
  assert.equal(c.exact('~/Desktop/clip.mov')?.id, 3);
  assert.equal(c.under('~/Pictures/x.jpg'), null);
});

/** @param {Partial<import('../src/triage.js').FileFacts>} f */
const facts = (f) => ({
  key: '~/x',
  name: (f.key ?? '~/x').split('/').pop() ?? 'x',
  ext: ((f.key ?? '').split('.').pop() ?? '').toLowerCase(),
  kind: 'other',
  camera: null,
  inLibrary: false,
  role: null,
  inCode: false,
  preserved: false,
  ...f,
});
const cat = (/** @type {Partial<import('../src/triage.js').FileFacts>} */ f) =>
  applyRules(facts(f)).category;

test('rules: a game archive with a raw extension is not a photo', () => {
  assert.notEqual(
    cat({ key: '~/Documents/BioWare/Dragon Age/textures.erf', kind: 'raw' }),
    'photos',
  );
});

test('rules: what is kept', () => {
  assert.equal(cat({ key: '~/Desktop/IMG_1.JPG', kind: 'image', camera: 'Canon' }), 'photos');
  assert.equal(cat({ key: '~/Desktop/DSC_1.ERF', kind: 'raw', camera: 'Epson' }), 'photos');
  assert.equal(cat({ key: '~/Desktop/DSC_2.NEF', kind: 'raw' }), 'photos');
  assert.equal(cat({ key: '~/Pictures/DCIM/100/IMG_2.MOV', kind: 'video' }), 'camera-videos');
  assert.equal(
    cat({ key: '~/Pictures/P.photoslibrary/originals/a.heic', kind: 'image', inLibrary: true }),
    'photos',
  );
  assert.equal(cat({ key: '~/Documents/Taxes 2014/1040.pdf', kind: 'document' }), 'tax');
  assert.equal(cat({ key: '~/Documents/Return.tax2015' }), 'tax');
  assert.equal(cat({ key: '~/Documents/Novel/ch1.docx', kind: 'document' }), 'writing');
  assert.equal(cat({ key: '~/Documents/Books/my-book.docx', kind: 'document' }), 'writing');
  assert.equal(cat({ key: '~/Documents/bank.pdf', kind: 'document' }), 'records');
  assert.equal(cat({ key: '~/Documents/money.qdf' }), 'finance');
  assert.equal(
    cat({
      key: '~/Movies/iMovie Library.imovielibrary/Trip/Original Media/clip.mov',
      kind: 'video',
    }),
    'camera-videos',
  );
});

test('rules: tax documents are kept even inside a code project', () => {
  assert.equal(cat({ key: '~/src/app/w2-2019.pdf', kind: 'document', inCode: true }), 'tax');
  assert.equal(cat({ key: '~/src/app/readme.md', kind: 'document', inCode: true }), 'code');
});

test('rules: what is skipped', () => {
  assert.equal(cat({ key: '~/Library/Mail/V2/x.emlx' }), 'email');
  assert.equal(cat({ key: '~/Library/Preferences/a.plist' }), 'app-data');
  assert.equal(cat({ key: '~/.gradle/caches/x.jar' }), 'app-data');
  assert.equal(cat({ key: '~/Music/iTunes/iTunes Media/Music/A/1.m4a' }), 'commercial-media');
  assert.equal(cat({ key: '~/Downloads/FLAC/Album/01.flac' }), 'commercial-media');
  assert.equal(cat({ key: '~/Dropbox/Books/novel.epub', kind: 'document' }), 'commercial-media');
  assert.equal(cat({ key: '~/Downloads/Setup.dmg' }), 'installers');
  assert.equal(cat({ key: '~/code/thing/main.c', inCode: true }), 'code');
  assert.equal(cat({ key: '~/Desktop/App.dSYM/Contents/x' }), 'code');
  assert.equal(cat({ key: '~/macports/var/db/x' }), 'app-data');
  assert.equal(cat({ key: '/private/var/log/x.log' }), 'system');
  assert.equal(cat({ key: '~/.Trash/old.docx', kind: 'document' }), 'trash');
  assert.equal(cat({ key: '~/Desktop/a.jpg', kind: 'image', preserved: true }), 'preserved');
});

test('rules: what is asked about', () => {
  assert.equal(cat({ key: '~/Desktop/Screen Shot 2019.png', kind: 'image' }), 'screenshots');
  assert.equal(cat({ key: '~/Downloads/meme.gif', kind: 'image' }), 'images');
  assert.equal(cat({ key: '~/Movies/film.mkv', kind: 'video' }), 'videos');
  assert.equal(cat({ key: '~/Documents/Memo.m4a' }), 'audio');
  assert.equal(cat({ key: '~/VMs/win.vmdk' }), 'disk-images');
  assert.equal(cat({ key: '~/Documents/old.zip' }), 'archives');
  assert.equal(cat({ key: '/Users/Shared/thing.bin' }), 'unknown');
  assert.equal(cat({ key: '~/Desktop/VIDEO_TS/VTS_01_1.VOB' }), 'videos');
});

/** A small index with two backups of the same home folder. */
function fixture() {
  const db = openDb(':memory:');
  const add = db.prepare(
    `INSERT INTO files (bundle_id, ino, size, mtime_ms, relpath, folder, name, ext, kind,
       first_snapshot_id, camera_make) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  );
  db.exec(`INSERT INTO bundles (id, path, name) VALUES (1, '/b/Old.sparsebundle', 'Old.sparsebundle'),
           (2, '/b/New.backupbundle', 'New.backupbundle'), (3, '/b/Hers.sparsebundle', 'Hers.sparsebundle');
           INSERT INTO snapshots (id, bundle_id, name) VALUES (1, 1, '2010-01-01-000000')`);
  let ino = 0;
  const file = (
    /** @type {number} */ bundle,
    /** @type {string} */ relpath,
    /** @type {number} */ size,
    /** @type {string} */ kind,
    /** @type {string | null} */ camera = null,
  ) => {
    const name = relpath.split('/').pop() ?? '';
    const ext = name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : '';
    add.run(
      bundle,
      ++ino,
      size,
      1000,
      relpath,
      relpath.slice(0, relpath.lastIndexOf('/')),
      name,
      ext,
      kind,
      camera,
    );
  };
  for (const [b, home] of [
    [1, 'Macintosh HD/Users/nhart'],
    [2, 'Macintosh HD - Data/Users/nick'],
  ]) {
    file(/** @type {number} */ (b), `${home}/Pictures/IMG_1.JPG`, 3000, 'image', 'Canon');
    file(/** @type {number} */ (b), `${home}/Documents/Novel/ch1.docx`, 200, 'document');
    file(/** @type {number} */ (b), `${home}/Documents/Old Stuff/notes.bin`, 50, 'other');
    file(/** @type {number} */ (b), `${home}/Documents/Old Stuff/scan.png`, 70, 'image');
    file(/** @type {number} */ (b), `${home}/Code/app/package.json`, 10, 'other');
    file(/** @type {number} */ (b), `${home}/Code/app/src/photo.jpg`, 40, 'image');
  }
  file(3, 'Macintosh HD/Users/jen/Pictures/hers.jpg', 900, 'image', 'Apple');
  return db;
}

test('classifyAll applies rules, code projects, decisions and preserved bundles', () => {
  const db = fixture();
  db.prepare('UPDATE bundles SET preserve = 1 WHERE id = 3').run();
  const r = classifyAll(db);
  assert.equal(r.files, 13);
  assert.equal(r.codeRoots, 2);
  const of = (/** @type {string} */ key) =>
    /** @type {any[]} */ (
      db
        .prepare('SELECT DISTINCT category, action, source FROM classes WHERE home_key = ?')
        .all(key)
        .map((row) => ({ ...row }))
    );
  assert.deepEqual(of('~/Code/app/src/photo.jpg'), [
    { category: 'code', action: 'skip', source: 'code-project' },
  ]);
  assert.equal(of('~/Pictures/IMG_1.JPG')[0].action, 'keep');
  assert.equal(of('~/Documents/Old Stuff/notes.bin')[0].action, 'ask');
  assert.equal(of('~/Pictures/hers.jpg')[0].category, 'preserved');

  const p = addDecision(db, {
    pattern: 'Documents/Old Stuff/',
    action: 'keep',
    category: 'records',
  });
  assert.equal(p, '~/Documents/Old Stuff');
  assert.equal(ensureClassified(db), true, 'a new decision makes the classes stale');
  assert.equal(ensureClassified(db), false);
  assert.deepEqual(of('~/Documents/Old Stuff/notes.bin'), [
    { category: 'records', action: 'keep', source: 'decision:~/Documents/Old Stuff' },
  ]);
  assert.deepEqual({ ...decisionImpact(db, p) }, { files: 4, bytes: 240 });
  assert.equal(listDecisions(db).length, 1);
  assert.ok(removeDecision(db, '~/Documents/Old Stuff'));
  ensureClassified(db);
  assert.equal(of('~/Documents/Old Stuff/notes.bin')[0].action, 'ask');
});

test('addDecision rejects unknown actions and categories', () => {
  const db = fixture();
  assert.throws(
    () => addDecision(db, { pattern: '~/x', action: /** @type {any} */ ('maybe') }),
    /keep or skip/,
  );
  assert.throws(
    () => addDecision(db, { pattern: '~/x', action: 'keep', category: 'stuff' }),
    /Unknown category/,
  );
});

test('the plan counts copies in several backups once', () => {
  const db = fixture();
  classifyAll(db);
  const { rows, totals } = planSummary(db);
  const photos = rows.find((r) => r.category === 'photos');
  assert.deepEqual(
    {
      files: photos?.files,
      bytes: photos?.bytes,
      uniqueFiles: photos?.uniqueFiles,
      uniqueBytes: photos?.uniqueBytes,
    },
    { files: 3, bytes: 6900, uniqueFiles: 2, uniqueBytes: 3900 },
  );
  assert.equal(totals.ask.uniqueFiles, 2);
  const groups = folderGroups(db, { depth: 2 });
  assert.equal(groups[0].folder, '~/Documents/Old Stuff');
  assert.equal(groups[0].uniqueFiles, 2);
});

test('folderAtDepth', () => {
  assert.equal(folderAtDepth('~/Documents/Old/x/y.pdf', 2), '~/Documents/Old');
  assert.equal(folderAtDepth('~/Documents/y.pdf', 2), '~/Documents');
  assert.equal(folderAtDepth('~/y.pdf', 2), '~');
});

test('inspectFolder summarises a folder across backups', () => {
  const db = fixture();
  classifyAll(db);
  const r = inspectFolder(db, 'Documents');
  assert.equal(r.folder, '~/Documents');
  assert.equal(r.files, 6);
  assert.equal(r.uniqueFiles, 3);
  assert.deepEqual(
    r.bundles
      .map((b) => b.users)
      .flat()
      .sort(),
    ['nhart', 'nick'],
  );
  assert.deepEqual(
    r.subfolders.map((s) => s.path),
    ['~/Documents/Novel', '~/Documents/Old Stuff'],
  );
  assert.equal(inspectFolder(db, '~/documents/novel').folder, '~/documents/novel (ignoring case)');
  assert.equal(inspectFolder(db, '~/Nope').files, 0);
});
