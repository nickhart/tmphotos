import { globToRegExp } from './classify.js';

/**
 * Triage: decide, from the index alone, what to keep from many backups.
 *
 * Every file gets a home-relative key ("~/Documents/Taxes/2014.pdf"), the
 * same whichever Mac, user name, volume name or snapshot it came from, so a
 * decision made once covers every copy. Rules give each file a category and
 * an action (keep / skip / ask); a user decision on a matching pattern wins
 * over the rules. Nothing here reads the backups.
 */

/** Bump when the rules change so `classify` runs again. */
export const RULES_VERSION = 4;

/** @typedef {'keep' | 'skip' | 'ask'} Action */

/** What each category means, and the action its rules give. */
export const CATEGORIES = /** @type {const} */ ({
  photos: { action: 'keep', label: 'Photos: camera EXIF, photo libraries, camera folders' },
  'photos-edited': { action: 'keep', label: 'Edited versions inside photo libraries' },
  'camera-videos': { action: 'keep', label: 'Videos from camera folders and photo libraries' },
  tax: { action: 'keep', label: 'Tax returns and tax documents' },
  finance: { action: 'keep', label: 'Quicken and other finance files' },
  writing: { action: 'keep', label: 'Word, Pages, text, Markdown, RTF' },
  records: { action: 'keep', label: 'PDFs, spreadsheets, presentations, contacts' },
  code: { action: 'skip', label: 'Code projects and source files' },
  email: { action: 'skip', label: 'Mailboxes and saved mail' },
  'commercial-media': { action: 'skip', label: 'iTunes, music, e-books, fonts' },
  'app-data': { action: 'skip', label: '~/Library, dot-folders, caches' },
  trash: { action: 'skip', label: 'Files in the Trash' },
  installers: { action: 'skip', label: 'Installers: .dmg, .pkg, .exe, .ipa' },
  system: { action: 'skip', label: 'Outside home folders (system, Recovery, relocated items)' },
  junk: { action: 'skip', label: 'Temporary and lock files' },
  preserved: { action: 'skip', label: 'In a backup kept whole elsewhere' },
  'disk-images': { action: 'ask', label: 'Disk images and virtual machines' },
  archives: { action: 'ask', label: 'Zip, tar, rar and other archives' },
  screenshots: { action: 'ask', label: 'Screenshots and screen recordings' },
  images: { action: 'ask', label: 'Images without camera EXIF (web, scans, artwork)' },
  videos: { action: 'ask', label: 'Videos outside camera folders' },
  audio: { action: 'ask', label: 'Audio outside music libraries (recordings, projects)' },
  unknown: { action: 'ask', label: 'Anything no rule matches' },
});

const exts = (/** @type {string} */ s) => new Set(s.split(' '));

const EMAIL_EXTS = exts('mbox mbx emlx emlxpart eml pst ost olm');
const EBOOK_EXTS = exts('epub mobi azw azw3 ibooks kfx');
const PROTECTED_MEDIA_EXTS = exts('m4p m4b');
const FONT_EXTS = exts('ttf otf ttc dfont fon');
/** Formats music is ripped or bought in: skipped wherever they are. */
const MUSIC_EXTS = exts('mp3 flac aac wma ogg oga ape aa aax');
/** Formats a person records in (voice memos, GarageBand): asked about outside music libraries. */
const AUDIO_EXTS = exts('m4a wav aif aiff alac caf');
const ITUNES_EXTS = exts('itc itc2 itl itdb');
const DVD_EXTS = exts('vob ifo bup');
const CLOUD_POINTER_EXTS = exts('gdoc gsheet gslides gform gdraw gmap gsite');
// Raw extensions other programs also use (.erf: BioWare game archives); raw only with camera EXIF.
const SHARED_RAW_EXTS = exts('erf');
const INSTALLER_EXTS = exts('dmg pkg mpkg exe msi apk ipa xip');
const DISK_IMAGE_EXTS = exts(
  'iso img cdr toast sparseimage vmdk vdi vhd vhdx hdd qcow2 vmem vmsn nvram',
);
const ARCHIVE_EXTS = exts('zip tar gz tgz bz2 tbz xz txz rar 7z sit sitx z cpgz');
const CODE_EXTS = exts(
  'c h cc cpp cxx hpp hh m mm swift java kt kts js mjs cjs ts tsx jsx py pyc rb php go rs cs ' +
    'diff patch mo po pot m4 pc vapi idl deps xsl xslt tcl strings plist-template ' +
    'pl pm sh bash zsh scala clj lua dart erl ex exs hs ml elm vue svelte sql ' +
    'o a obj class jar dylib so dll lib pdb nib xib storyboard pbxproj xcscheme xcworkspacedata ' +
    'gradle iml',
);
const WRITING_EXTS = exts('doc docx dot dotx rtf rtfd txt md markdown text pages odt wpd wps tex');
const RECORD_EXTS = exts('pdf xls xlsx xlsm numbers csv ods key ppt pptx pps ppsx odp vcf ics');
const FINANCE_EXTS = exts('qdf qfx ofx qif qel qph mny qbw qbb qdfm');
const PHOTO_SIDECAR_EXTS = exts('xmp aae');
const TAX_EXT = /^(tax\d{4}|t\d\d)$/;
const TAX_WORDS =
  /(^|[^a-z0-9])(tax|taxes|1040|1040ez|1099|1099-[a-z]+|w-?2|w-?4|irs|turbotax|h&r ?block|k-?1|1098)([^a-z0-9]|$)/i;
const FINANCE_WORDS = /(^|[^a-z])(quicken|quickbooks)([^a-z]|$)/i;

/** Files whose presence marks the enclosing folder as a code project. */
const CODE_MARKERS = new Set([
  'package.json',
  'makefile',
  'cmakelists.txt',
  'cargo.toml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'podfile',
  'gemfile',
  'rakefile',
  'setup.py',
  'pyproject.toml',
  'requirements.txt',
  'go.mod',
  'pubspec.yaml',
  'composer.json',
  'tsconfig.json',
  'build.xml',
  'configure.ac',
  'dockerfile',
  'vagrantfile',
  '.gitignore',
  '.project',
]);
/** Marker files that sit one folder below the project root (Foo.xcodeproj/project.pbxproj). */
const NESTED_CODE_MARKERS = new Set(['project.pbxproj']);
/** Folders that hold many things; never treated as a single code project. */
const CONTAINERS = new Set([
  '',
  'documents',
  'desktop',
  'downloads',
  'dropbox',
  'google drive',
  'onedrive',
  'box',
  'pictures',
  'movies',
  'music',
  'public',
]);

const CAMERA_FOLDERS = new Set(['dcim', 'camera uploads', 'camera roll', 'iphone photos']);
const MUSIC_FOLDERS = new Set([
  'itunes',
  'itunes media',
  'itunes music',
  'music',
  'amazon mp3',
  'spotify',
  'garageband',
]);
const EBOOK_FOLDERS = new Set(['calibre library', 'kindle', 'ibooks', 'books', 'audiobooks']);
/** Folders at the top of a home folder that hold installed tools, not your files. */
const TOOLING_TOP = new Set([
  'applications',
  'macports',
  'homebrew',
  'anaconda',
  'anaconda2',
  'anaconda3',
  'miniconda',
  'miniconda2',
  'miniconda3',
  'go',
  'flutter',
  'android-sdk',
  'virtualenvs',
]);
/** Folder suffixes that are build products or developer bundles. */
const CODE_DIR_SUFFIXES = ['.dsym', '.xcarchive', '.xcodeproj', '.xcworkspace', '.playground'];
/** Inside iMovie / Final Cut libraries, the folders holding the imported originals. */
const VIDEO_ORIGINAL_DIRS = new Set(['original media', 'originals']);

/**
 * The key a file is triaged by: its path relative to its home folder, or to
 * the volume when it isn't in one.
 *
 *   "Macintosh HD - Data/Users/nick/Documents/a.pdf" -> "~/Documents/a.pdf"
 *   "Macintosh HD/Users/Shared/x.jpg"                -> "/Users/Shared/x.jpg"
 *   "Recovery/boot.efi"                              -> "/boot.efi"
 *
 * @param {string} relpath relative to the snapshot root ("<volume>/...")
 * @returns {{ key: string, user: string | null }}
 */
export function homeKey(relpath) {
  const parts = relpath.split('/');
  if (
    parts.length >= 4 &&
    parts[1].toLowerCase() === 'users' &&
    parts[2].toLowerCase() !== 'shared' &&
    !parts[2].startsWith('.')
  ) {
    return { key: `~/${parts.slice(3).join('/')}`, user: parts[2] };
  }
  return { key: `/${parts.slice(1).join('/')}`, user: null };
}

/**
 * Normalise a pattern typed by a person: "~/Documents/Taxes/" -> "~/Documents/Taxes".
 * A pattern without a leading "~/", "/" or "**" is taken as home-relative.
 *
 * @param {string} pattern
 */
export function normalizePattern(pattern) {
  let p = pattern.trim().replace(/\/+$/, '');
  if (p === '~') return p;
  if (!p.startsWith('~/') && !p.startsWith('/') && !p.startsWith('**')) p = `~/${p}`;
  return p;
}

/**
 * Compile a decision pattern. It matches a key when the key itself or any
 * folder above it matches, so "~/Documents/Old" covers everything inside.
 *
 * @param {string} pattern normalised pattern
 * @returns {(key: string) => boolean}
 */
export function compilePattern(pattern) {
  const re = globToRegExp(pattern);
  return (key) => {
    if (re.test(key)) return true;
    for (let i = key.lastIndexOf('/'); i > 0; i = key.lastIndexOf('/', i - 1)) {
      if (re.test(key.slice(0, i))) return true;
    }
    return false;
  };
}

/**
 * How specific a pattern is: the more literal characters, the more specific.
 * The most specific matching decision wins.
 *
 * @param {string} pattern
 */
export function specificity(pattern) {
  return pattern.replace(/\*+|\?/g, '').length;
}

/**
 * @typedef {object} Decision
 * @property {number} id
 * @property {string} pattern
 * @property {'keep' | 'skip'} action
 * @property {string | null} category
 * @property {string | null} reason
 * @property {string} decided_by
 * @property {string} decided_at
 */

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {Decision[]}
 */
export function listDecisions(db) {
  return /** @type {any} */ (db.prepare('SELECT * FROM decisions ORDER BY pattern').all());
}

/**
 * Record (or replace) a decision.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ pattern: string, action: 'keep' | 'skip', category?: string, reason?: string, by?: string }} d
 */
export function addDecision(db, d) {
  if (d.action !== 'keep' && d.action !== 'skip') {
    throw new Error(`Action must be keep or skip, not "${d.action}"`);
  }
  if (d.category && !(d.category in CATEGORIES)) {
    throw new Error(`Unknown category "${d.category}": use ${Object.keys(CATEGORIES).join(', ')}`);
  }
  const pattern = normalizePattern(d.pattern);
  db.prepare(
    `INSERT INTO decisions (pattern, action, category, reason, decided_by) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (pattern) DO UPDATE SET action = excluded.action, category = excluded.category,
       reason = excluded.reason, decided_by = excluded.decided_by, decided_at = datetime('now')`,
  ).run(pattern, d.action, d.category ?? null, d.reason ?? null, d.by ?? 'user');
  return pattern;
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} pattern
 * @returns {boolean} whether a decision was removed
 */
export function removeDecision(db, pattern) {
  const r = db.prepare('DELETE FROM decisions WHERE pattern = ?').run(normalizePattern(pattern));
  return r.changes > 0;
}

/**
 * @typedef {object} FileFacts
 * @property {string} key       home-relative key
 * @property {string} name
 * @property {string} ext       lower case, no dot
 * @property {string} kind      image | raw | video | document | other
 * @property {string | null} camera
 * @property {boolean} inLibrary
 * @property {string | null} role  original | edited (inside libraries)
 * @property {boolean} inCode   inside a folder detected as a code project
 * @property {boolean} preserved  in a bundle kept whole elsewhere
 */

/**
 * Apply the rules, in order; the first that matches wins.
 *
 * @param {FileFacts} f
 * @returns {{ category: keyof typeof CATEGORIES, rule: string }}
 */
export function applyRules(f) {
  const k = f.key.toLowerCase();
  const segs = k.split('/');
  const dirs = segs.slice(1, -1); // folders between "~" (or "") and the file name
  const name = f.name.toLowerCase();
  const inDir = (/** @type {Set<string>} */ set) => dirs.some((d) => set.has(d));
  const r = (/** @type {keyof typeof CATEGORIES} */ category, /** @type {string} */ rule) => ({
    category,
    rule,
  });

  if (f.preserved) return r('preserved', 'preserved-bundle');
  if (EMAIL_EXTS.has(f.ext) || dirs.some((d) => d.endsWith('.mbox'))) return r('email', 'mailbox');
  if (k.startsWith('/')) {
    if (k.startsWith('/users/shared/') && !/relocated items/.test(k)) {
      // Shared folders can hold anyone's files: fall through to the content rules.
    } else {
      return r('system', 'outside-home');
    }
  }
  if (k.startsWith('~/library/')) return r('app-data', 'home-library');
  if (dirs.some((d) => d === '.trash' || d === '.trashes')) return r('trash', 'trash');
  if (segs.length > 1 && segs[1].startsWith('.')) return r('app-data', 'home-dotfolder');
  if (dirs.some((d) => d === 'caches' || d === 'cache' || d === '.cache')) {
    return r('app-data', 'cache-folder');
  }
  if (name.startsWith('~$') || name.endsWith('.tmp') || name === '.lock') return r('junk', 'temp');
  if (name.startsWith('.com.apple.backupd') || name === '.localized')
    return r('junk', 'time-machine-marker');

  if (segs[0] === '~' && TOOLING_TOP.has(segs[1] ?? '') && dirs.length) {
    return r('app-data', 'tooling');
  }
  if (CLOUD_POINTER_EXTS.has(f.ext)) return r('junk', 'cloud-pointer');

  // Commercial media before photos: album art and book covers aren't camera photos.
  if (PROTECTED_MEDIA_EXTS.has(f.ext) || EBOOK_EXTS.has(f.ext) || ITUNES_EXTS.has(f.ext)) {
    return r('commercial-media', 'drm-ebook-itunes');
  }
  if (dirs.some((d) => d.startsWith('itunes'))) return r('commercial-media', 'itunes');
  // Your own writing kept in a "Books" folder is still writing.
  if (inDir(EBOOK_FOLDERS) && !WRITING_EXTS.has(f.ext))
    return r('commercial-media', 'ebook-library');
  if (FONT_EXTS.has(f.ext)) return r('commercial-media', 'font');
  if (MUSIC_EXTS.has(f.ext)) return r('commercial-media', 'music-file');
  if (AUDIO_EXTS.has(f.ext)) {
    return inDir(MUSIC_FOLDERS) ? r('commercial-media', 'music-library') : r('audio', 'audio');
  }
  if (inDir(MUSIC_FOLDERS) && (f.kind === 'video' || f.kind === 'image')) {
    return r('commercial-media', 'music-library');
  }

  // iMovie and Final Cut libraries: imported originals are camera videos; the
  // rest (renders, proxies, thumbnails, databases) can be rebuilt.
  const videoLib = dirs.findIndex(
    (d) =>
      d.endsWith('.imovielibrary') || d.endsWith('.fcpbundle') || d.startsWith('imovie events'),
  );
  if (videoLib >= 0) {
    const inside = dirs.slice(videoLib + 1);
    const original =
      inside.some((d) => VIDEO_ORIGINAL_DIRS.has(d)) || dirs[videoLib].startsWith('imovie events');
    if (f.kind === 'video' && original) return r('camera-videos', 'video-library');
    if (f.kind === 'image' && f.camera) return r('photos', 'camera-exif');
    return r('app-data', 'video-library');
  }

  // Photos and camera videos.
  if (f.inLibrary) {
    if (f.kind === 'video') return r('camera-videos', 'photo-library');
    if (f.role === 'edited') return r('photos-edited', 'photo-library');
    if (f.kind === 'image' || f.kind === 'raw') return r('photos', 'photo-library');
  }
  if (f.kind === 'raw' && (f.camera || !SHARED_RAW_EXTS.has(f.ext))) return r('photos', 'raw');
  if (f.kind === 'image' && f.camera) return r('photos', 'camera-exif');
  if (inDir(CAMERA_FOLDERS)) {
    if (f.kind === 'image') return r('photos', 'camera-folder');
    if (f.kind === 'video') return r('camera-videos', 'camera-folder');
  }
  if (PHOTO_SIDECAR_EXTS.has(f.ext)) return r('photos-edited', 'sidecar');

  // Tax and finance before code: a tax PDF is kept wherever it is.
  if (TAX_EXT.test(f.ext)) return r('tax', 'tax-software');
  if ((f.kind === 'document' || f.kind === 'image') && TAX_WORDS.test(f.key)) {
    return r('tax', 'tax-words');
  }
  if (FINANCE_EXTS.has(f.ext)) return r('finance', 'finance-software');
  if (f.kind === 'document' && FINANCE_WORDS.test(f.key)) return r('finance', 'finance-words');

  if (f.inCode) return r('code', 'code-project');
  // Eclipse and IntelliJ workspace metadata.
  if (dirs.some((d) => d === '.metadata' || d === '.idea' || d === '.settings')) {
    return r('code', 'ide-metadata');
  }
  if (dirs.some((d) => CODE_DIR_SUFFIXES.some((x) => d.endsWith(x))))
    return r('code', 'build-product');
  if (CODE_EXTS.has(f.ext)) return r('code', 'source-file');
  if (INSTALLER_EXTS.has(f.ext)) return r('installers', 'installer');
  if (
    DISK_IMAGE_EXTS.has(f.ext) ||
    dirs.some((d) => /\.(pvm|vmwarevm|vbox|utm)$/.test(d) || d === 'virtual machines')
  ) {
    return r('disk-images', 'disk-image');
  }
  if (ARCHIVE_EXTS.has(f.ext)) return r('archives', 'archive');

  if (DVD_EXTS.has(f.ext) || inDir(new Set(['video_ts']))) return r('videos', 'dvd');

  if (WRITING_EXTS.has(f.ext)) return r('writing', 'writing');
  if (RECORD_EXTS.has(f.ext)) return r('records', 'records');
  if (f.kind === 'document') return r('records', 'document');

  if (f.kind === 'image' || f.kind === 'video') {
    if (/^(screen ?shot|screenshot|screen recording|simulator screen shot)/.test(name)) {
      return r('screenshots', 'screenshot-name');
    }
    return f.kind === 'image' ? r('images', 'no-camera-exif') : r('videos', 'video');
  }
  return r('unknown', 'no-rule');
}

/**
 * Folders (per bundle, as snapshot relpaths) that are code project roots.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {Set<string>} "bundleId\tfolder relpath"
 */
export function findCodeRoots(db) {
  const roots = new Set();
  const markers = [...CODE_MARKERS, ...NESTED_CODE_MARKERS];
  const rows = /** @type {{ bundle_id: number, folder: string, name: string }[]} */ (
    db
      .prepare(
        `SELECT DISTINCT bundle_id, folder, lower(name) AS name FROM files
         WHERE lower(name) IN (${markers.map(() => '?').join(', ')})
            OR ext IN ('sln', 'csproj', 'xcworkspace')`,
      )
      .all(...markers)
  );
  for (const row of rows) {
    let folder = row.folder;
    if (NESTED_CODE_MARKERS.has(row.name)) folder = folder.slice(0, folder.lastIndexOf('/'));
    const { key } = homeKey(`${folder}/x`);
    const top = key.split('/').slice(1, -1);
    // Never let a marker in ~ or ~/Documents swallow everything below it.
    if (key.startsWith('~/') && top.length <= 1 && CONTAINERS.has((top[0] ?? '').toLowerCase())) {
      continue;
    }
    if (key.startsWith('~/') && top.length === 0) continue;
    roots.add(`${row.bundle_id}\t${folder}`);
  }
  return roots;
}

/**
 * @typedef {object} CompiledDecisions
 * @property {(key: string) => Decision | null} under  decision for a key or a folder above it
 * @property {(key: string) => Decision | null} exact  decision whose pattern matches the key itself
 * @property {number} size
 */

/**
 * Compile decisions for matching. The most specific matching pattern wins.
 * Literal patterns (most of them) are looked up in a map; only globs run a
 * regular expression.
 *
 * @param {Decision[]} decisions
 * @returns {CompiledDecisions}
 */
export function compileDecisions(decisions) {
  /** @type {Map<string, Decision>} */
  const literal = new Map();
  /** @type {{ re: RegExp, weight: number, d: Decision }[]} */
  const globs = [];
  for (const d of decisions) {
    if (/[*?]/.test(d.pattern)) {
      globs.push({ re: globToRegExp(d.pattern), weight: specificity(d.pattern), d });
    } else {
      literal.set(d.pattern.toLowerCase(), d);
    }
  }
  globs.sort((a, b) => b.weight - a.weight);
  /** @param {string} key */
  const exact = (key) => {
    const lit = literal.get(key.toLowerCase()) ?? null;
    let best = lit;
    for (const g of globs) {
      if (best && specificity(best.pattern) >= g.weight) break;
      if (g.re.test(key)) best = g.d;
    }
    return best;
  };
  /** @param {string} key */
  const under = (key) => {
    let best = exact(key);
    for (let i = key.lastIndexOf('/'); i > 0; i = key.lastIndexOf('/', i - 1)) {
      const d = exact(key.slice(0, i));
      if (d && (!best || specificity(d.pattern) > specificity(best.pattern))) best = d;
    }
    return best;
  };
  return { under, exact, size: decisions.length };
}

/**
 * The stamp of everything classification depends on; when it changes, the
 * stored classes are out of date.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 */
function classifyStamp(db) {
  const f = /** @type {any} */ (db.prepare('SELECT count(*) AS n, max(id) AS m FROM files').get());
  const d = /** @type {any} */ (
    db.prepare('SELECT count(*) AS n, max(decided_at) AS t, total(id) AS s FROM decisions').get()
  );
  const p = /** @type {any} */ (
    db.prepare('SELECT group_concat(id) AS ids FROM bundles WHERE preserve = 1').get()
  );
  const dsum = /** @type {any[]} */ (
    db.prepare('SELECT pattern, action, category FROM decisions ORDER BY id').all()
  )
    .map((x) => `${x.pattern}=${x.action}:${x.category ?? ''}`)
    .join('|');
  return JSON.stringify([RULES_VERSION, f.n, f.m, d.n, d.t, dsum, p.ids ?? '']);
}

/**
 * Classify every indexed file into the classes table.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ onProgress?: (done: number, total: number) => void }} [opts]
 * @returns {{ files: number, codeRoots: number, decisions: number }}
 */
export function classifyAll(db, opts = {}) {
  const total = /** @type {any} */ (db.prepare('SELECT count(*) AS n FROM files').get()).n;
  const codeRoots = findCodeRoots(db);
  const decisions = listDecisions(db);
  const compiled = compileDecisions(decisions);
  const preserved = new Set(
    /** @type {any[]} */ (db.prepare('SELECT id FROM bundles WHERE preserve = 1').all()).map(
      (b) => b.id,
    ),
  );

  /** @type {Map<string, boolean>} */
  const inCodeCache = new Map();
  /** @param {number} bundleId @param {string} folder */
  const inCode = (bundleId, folder) => {
    const cacheKey = `${bundleId}\t${folder}`;
    const cached = inCodeCache.get(cacheKey);
    if (cached !== undefined) return cached;
    let result = codeRoots.has(cacheKey);
    if (!result) {
      const i = folder.lastIndexOf('/');
      result = i > 0 ? inCode(bundleId, folder.slice(0, i)) : false;
    }
    inCodeCache.set(cacheKey, result);
    return result;
  };
  /** @type {Map<string, Decision | null>} decisions by folder key, for speed */
  const folderDecision = new Map();

  const insert = db.prepare(
    'INSERT INTO classes (file_id, home_key, category, action, source) VALUES (?, ?, ?, ?, ?)',
  );
  const rows = db
    .prepare(
      `SELECT id, bundle_id, relpath, folder, name, ext, kind, camera_make, camera_model,
              library_id, role FROM files`,
    )
    .iterate();

  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM classes');
    let done = 0;
    for (const row of /** @type {Iterable<any>} */ (rows)) {
      const { key } = homeKey(row.relpath);
      const preservedBundle = preserved.has(row.bundle_id);
      let decision = null;
      if (compiled.size && !preservedBundle) {
        // Look each folder up once; then check patterns aimed at the file itself.
        const folderKey = key.slice(0, key.lastIndexOf('/'));
        if (!folderDecision.has(folderKey))
          folderDecision.set(folderKey, compiled.under(folderKey));
        decision = folderDecision.get(folderKey) ?? null;
        const own = compiled.exact(key);
        if (own && (!decision || specificity(own.pattern) >= specificity(decision.pattern))) {
          decision = own;
        }
      }
      const facts = {
        key,
        name: row.name,
        ext: row.ext,
        kind: row.kind,
        camera: row.camera_make || row.camera_model || null,
        inLibrary: row.library_id != null,
        role: row.role,
        inCode: inCode(row.bundle_id, row.folder),
        preserved: preservedBundle,
      };
      const ruled = applyRules(facts);
      if (decision) {
        insert.run(
          row.id,
          key,
          decision.category ?? ruled.category,
          decision.action,
          `decision:${decision.pattern}`,
        );
      } else {
        insert.run(row.id, key, ruled.category, CATEGORIES[ruled.category].action, ruled.rule);
      }
      if (++done % 50_000 === 0) opts.onProgress?.(done, total);
    }
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
      'classify_stamp',
      classifyStamp(db),
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { files: total, codeRoots: codeRoots.size, decisions: decisions.length };
}

/**
 * Classify again if files, decisions, preserved bundles or the rules changed.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ onProgress?: (done: number, total: number) => void }} [opts]
 * @returns {boolean} whether it ran
 */
export function ensureClassified(db, opts = {}) {
  const stored = /** @type {any} */ (
    db.prepare("SELECT value FROM meta WHERE key = 'classify_stamp'").get()
  )?.value;
  if (stored === classifyStamp(db)) return false;
  classifyAll(db, opts);
  return true;
}
