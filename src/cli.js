import fs from 'node:fs';
import path from 'node:path';
import { Command, Option, InvalidArgumentError } from 'commander';
import { openDb, findBundle } from './db.js';
import { defaultDbPath } from './config.js';
import {
  assertFullDiskAccess,
  attach,
  detach,
  findAttached,
  findBundles,
  listSnapshots,
  mountApfsSnapshot,
  pickSnapshot,
  resolveBundlePath,
} from './mount.js';
import { run } from './exec.js';
import { findFiles } from './find.js';
import { scanBundle, registerSnapshots } from './scan.js';
import { renderReport, formatBytes, summary } from './report.js';
import {
  assertSafeTarget,
  extractFiles,
  parseSelection,
  parseSelectionExcludes,
  selectFiles,
} from './extract.js';
import {
  consolidationStatus,
  planConsolidation,
  runConsolidation,
  writeManifest,
} from './consolidate.js';
import { globToRegExp } from './classify.js';
import {
  CATEGORIES,
  addDecision,
  classifyAll,
  ensureClassified,
  listDecisions,
  normalizePattern,
  removeDecision,
} from './triage.js';
import { decisionImpact, folderGroups, inspectFolder, planSummary } from './plan.js';

const pkg = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), { encoding: 'utf8' }),
);

/** @param {string} v */
export function parseSize(v) {
  const m = /^(\d+(?:\.\d+)?)\s*([kmg]?)i?b?$/i.exec(v.trim());
  if (!m) throw new InvalidArgumentError(`not a size: ${v}`);
  const mult = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2].toLowerCase()] ?? 1;
  return Math.round(Number(m[1]) * mult);
}

/** @param {string} v */
function parsePositiveInt(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError('must be a positive integer');
  return n;
}

/**
 * @param {string} v
 * @param {string[]} prev
 */
function collect(v, prev = []) {
  return [...prev, v];
}

/**
 * "document,other" -> ["document", "other"]; repeatable.
 *
 * @param {string} v
 * @param {string[]} [prev]
 */
function commaList(v, prev = []) {
  return [
    ...prev,
    ...v
      .split(',')
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean),
  ];
}

const KIND_HELP =
  'file kinds to include, comma-separated: image, raw, video, document, other or all ' +
  '(default: image,raw,video)';

const err = (/** @type {string} */ s) => process.stderr.write(`${s}\n`);
const out = (/** @type {string} */ s) => process.stdout.write(`${s}\n`);

/** A one-line, self-overwriting status display on TTYs; periodic lines otherwise. */
function statusLine() {
  const tty = process.stderr.isTTY;
  let last = 0;
  return {
    /** @param {string} s */
    update(s) {
      if (tty) {
        const width = process.stderr.columns || 100;
        process.stderr.write(`\r\x1b[K${s.length > width - 1 ? `${s.slice(0, width - 2)}…` : s}`);
      } else if (Date.now() - last > 10_000) {
        last = Date.now();
        err(s);
      }
    },
    /** @param {string} [s] */
    end(s) {
      if (tty) process.stderr.write('\r\x1b[K');
      if (s) err(s);
    },
  };
}

/** Abort on the first Ctrl-C, exit hard on the second. */
function interruptible() {
  const ac = new AbortController();
  const onSig = () => {
    if (ac.signal.aborted) process.exit(130);
    err('\nInterrupted — finishing current work and saving progress (Ctrl-C again to quit now)…');
    ac.abort();
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);
  return {
    signal: ac.signal,
    dispose: () => {
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
    },
  };
}

/** @param {Command} cmd */
function dbFrom(cmd) {
  const opts = cmd.optsWithGlobals();
  return openDb(opts.db ?? defaultDbPath());
}

/**
 * Attach if needed. Returns a function that detaches only if we attached.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} bundle
 * @param {{ keepMounted?: boolean, passwordStdin?: boolean }} opts
 */
async function ensureAttached(db, bundle, opts) {
  const bundlePath = resolveBundlePath(bundle);
  assertFullDiskAccess();
  const already = Boolean(await findAttached(bundlePath));
  const password = opts.passwordStdin ? await readStdin() : undefined;
  const att = await attach(db, bundlePath, { password });
  if (!already) err(`Attached ${att.bundle.name} read-only at ${att.mountPoint ?? att.volumeDev}`);
  return {
    att,
    release: async () => {
      if (!already && !opts.keepMounted) {
        await detach(db, bundlePath);
        err(`Detached ${att.bundle.name}`);
      }
    },
  };
}

/**
 * Attach a bundle read-only (left attached for browsing), optionally make one
 * snapshot browsable, and optionally show it, or a file in it, in Finder.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} bundle
 * @param {{ snapshot?: string, machine?: string, reveal?: string, open?: boolean, password?: string }} opts
 */
async function browseBackup(db, bundle, opts) {
  assertFullDiskAccess();
  const att = await attach(db, bundle, { password: opts.password });
  let snaps;
  /** @type {{ name: string, path: string, revealed: string | null } | null} */
  let browse = null;
  try {
    const listed = await listSnapshots(att);
    snaps = registerSnapshots(db, att.bundle.id, listed);
    if (opts.snapshot) {
      const want = opts.snapshot;
      const snap =
        listed.find((s) => s.name === want && (!opts.machine || s.machine === opts.machine)) ??
        pickSnapshot(listed, want);
      const where = att.format === 'apfs' ? (await mountApfsSnapshot(att, snap)).root : snap.root;
      browse = { name: snap.name, path: /** @type {string} */ (where), revealed: null };
    }
  } catch (e) {
    if (!att.reused) await detach(db, att.bundle.path).catch(() => {});
    throw e;
  }
  if (browse && opts.reveal) {
    const file = path.join(browse.path, opts.reveal);
    if (fs.existsSync(file)) {
      await run('open', ['-R', file]);
      browse.revealed = file;
    } else {
      // Not in this snapshot (moved or renamed later): open the nearest folder that exists.
      let dir = path.dirname(file);
      while (dir.length > browse.path.length && !fs.existsSync(dir)) dir = path.dirname(dir);
      await run('open', [dir]);
      browse.revealed = dir;
    }
  } else if (opts.open) {
    const openPath =
      browse?.path ??
      (att.format === 'hfs' && att.mountPoint
        ? path.join(att.mountPoint, 'Backups.backupdb')
        : att.mountPoint);
    if (openPath) await run('open', [openPath]);
  }
  return { att, snaps, browse };
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks)
    .toString('utf8')
    .replace(/\r?\n$/, '');
}

export function buildProgram() {
  const program = new Command();
  program
    .name('tmphotos')
    .description(
      'Find and extract photos from old Time Machine backups (.sparsebundle / .backupbundle). ' +
        'Source bundles are only ever attached read-only.',
    )
    .version(pkg.version)
    .option('--db <path>', 'index database', process.env.TMPHOTOS_DB)
    .showHelpAfterError();

  program
    .command('bundles')
    .description('list Time Machine bundles in a directory (e.g. the root of an SMB share)')
    .argument('<dir>', 'directory to look in')
    .action((dir) => {
      const found = findBundles(dir);
      if (!found.length) err(`No .sparsebundle or .backupbundle found in ${dir}`);
      for (const b of found) out(b);
    });

  program
    .command('mount')
    .description('attach a bundle read-only and list its snapshots')
    .argument('<bundle>', 'path to a .sparsebundle or .backupbundle')
    .option(
      '--snapshot <name>',
      'also make one snapshot browsable: "latest", a name, or a date prefix such as 2021-03',
    )
    .option('--open', 'open the backup (or the --snapshot) in Finder')
    .option(
      '--reveal <path>',
      'with --snapshot: show this file (path inside the snapshot) in Finder',
    )
    .option('--password-stdin', 'read the encryption password from stdin')
    .option('--json', 'print JSON')
    .action(async (bundle, opts, cmd) => {
      const db = dbFrom(cmd);
      if (opts.reveal && !opts.snapshot) throw new Error('--reveal needs --snapshot');
      const password = opts.passwordStdin ? await readStdin() : undefined;
      const { att, snaps, browse } = await browseBackup(db, bundle, {
        snapshot: opts.snapshot,
        reveal: opts.reveal,
        open: opts.open,
        password,
      });
      if (opts.json) {
        out(JSON.stringify({ ...att, snapshots: snaps, browse }, null, 2));
        return;
      }
      out(`${att.reused ? 'Already attached' : 'Attached'} ${att.bundle.path}`);
      out(`  format:      ${att.format === 'hfs' ? 'HFS+ (Backups.backupdb)' : 'APFS snapshots'}`);
      out(`  device:      ${att.volumeDev}`);
      out(`  mount point: ${att.mountPoint ?? '(not mounted)'}`);
      if (att.journalIgnored) {
        out('  note:        journal was dirty (interrupted backup); mounted read-only ignoring it');
      }
      out(`  snapshots:   ${snaps.length}`);
      for (const s of snaps) {
        out(
          `    ${s.machine ? `${s.machine}/` : ''}${s.name}  ${s.status === 'done' ? 'scanned' : s.status}`,
        );
      }
      if (browse) out(`Snapshot ${browse.name} is at: ${browse.path}`);
      if (browse?.revealed) out(`Shown in Finder: ${browse.revealed}`);
      else if (att.format === 'apfs') {
        out('To browse a snapshot, run again with --snapshot latest (or a date) and --open.');
      }
      out('Read-only. When done: tmphotos unmount --all');
    });

  program
    .command('scan')
    .description('walk every snapshot and index photos, videos and photo libraries (resumable)')
    .argument('<bundle>', 'path to a .sparsebundle or .backupbundle')
    .option('--latest', 'only scan the most recent snapshot')
    .option('--snapshot <name>', 'only scan this snapshot (repeatable)', collect)
    .option('--rescan', 're-walk snapshots that were already scanned')
    .addOption(
      new Option('-j, --concurrency <n>', 'parallel directory listings')
        .default(8)
        .argParser(parsePositiveInt),
    )
    .option('--no-exif', 'skip reading EXIF dates and camera models')
    .option('--no-videos', 'ignore video files')
    .option('--documents', 'also index documents (PDF, Word, Pages, spreadsheets, text, ...)')
    .option('--all-files', 'index every file outside skipped folders (implies --documents)')
    .addOption(
      new Option('--min-size <size>', 'ignore photos and videos smaller than this (e.g. 10k, 1M)')
        .default(10 * 1024, '10k')
        .argParser(parseSize),
    )
    .option('--include-system', 'also walk /System, /Applications, /Library and ~/Library')
    .option('--exclude <glob>', 'skip directories matching this relpath glob (repeatable)', collect)
    .option('--fast-apfs', 'APFS: skip directories unchanged since an earlier snapshot (heuristic)')
    .option('--keep-mounted', 'leave the bundle attached when done')
    .option('--password-stdin', 'read the encryption password from stdin')
    .action(async (bundle, opts, cmd) => {
      const db = dbFrom(cmd);
      const { att, release } = await ensureAttached(db, bundle, opts);
      const intr = interruptible();
      const line = statusLine();
      const started = Date.now();
      try {
        const res = await scanBundle(db, att, {
          only: opts.snapshot,
          latest: opts.latest,
          rescan: opts.rescan,
          concurrency: opts.concurrency,
          exif: opts.exif,
          videos: opts.videos,
          documents: opts.documents,
          all: opts.allFiles,
          minSize: opts.minSize,
          includeSystem: opts.includeSystem,
          excludes: (opts.exclude ?? []).map(globToRegExp),
          fastApfs: opts.fastApfs,
          signal: intr.signal,
          log: err,
          onProgress: (p) => {
            const msg =
              `[${p.index}/${p.total}] ${p.snapshot}: ${p.dirs.toLocaleString('en-US')} dirs, ` +
              `${p.filesSeen.toLocaleString('en-US')} files seen, ${p.filesNew.toLocaleString('en-US')} new` +
              (p.dirsSkipped
                ? `, ${p.dirsSkipped.toLocaleString('en-US')} unchanged dirs skipped`
                : '') +
              (p.errors ? `, ${p.errors} errors` : '');
            if (p.done) line.end(msg);
            else line.update(msg);
          },
        });
        const s = summary(db);
        const secs = ((Date.now() - started) / 1000).toFixed(1);
        err(
          `${res.aborted ? 'Stopped' : 'Done'} in ${secs}s. Index now holds ` +
            `${s.files.toLocaleString('en-US')} unique files (${formatBytes(s.bytes)}).` +
            (res.aborted ? ' Run the same command again to resume.' : ''),
        );
        if (res.aborted) process.exitCode = 130;
      } finally {
        intr.dispose();
        await release();
      }
    });

  program
    .command('report')
    .description('write an HTML report of indexed photos grouped by folder')
    .option('-o, --out <file>', 'output file', 'tmphotos-report.html')
    .option('--bundle <name>', 'only include this bundle (file name)')
    .option(
      '--exclude <glob>',
      'leave out folders matching this relpath glob (repeatable)',
      collect,
    )
    .option('--kind <kinds>', KIND_HELP, commaList)
    .option('--open', 'open the report in the default browser')
    .option('--plan', 'print the consolidation plan: totals per category, and undecided folders')
    .addOption(
      new Option('--depth <n>', 'with --plan: folder depth below ~ for undecided folders')
        .default(2)
        .argParser(parsePositiveInt),
    )
    .addOption(
      new Option('--limit <n>', 'with --plan: how many undecided folders to list')
        .default(30)
        .argParser(parsePositiveInt),
    )
    .option('--json', 'with --plan: print JSON')
    .action(async (opts, cmd) => {
      const db = dbFrom(cmd);
      if (opts.plan) {
        printPlan(db, opts);
        return;
      }
      const filter = { bundle: opts.bundle, excludes: opts.exclude, kinds: opts.kind };
      const html = renderReport(db, filter);
      fs.writeFileSync(opts.out, html);
      const s = summary(db, filter);
      out(
        `Wrote ${path.resolve(opts.out)} (${s.files.toLocaleString('en-US')} files, ${formatBytes(s.bytes)})`,
      );
      if (opts.open) {
        const { run } = await import('./exec.js');
        await run('open', [opts.out]);
      }
    });

  program
    .command('extract')
    .description('copy selected folders out of a bundle, preserving dates and verifying checksums')
    .argument('<bundle>', 'path to a .sparsebundle or .backupbundle')
    .requiredOption('--to <dir>', 'target directory')
    .option('--folder <prefix>', 'folder or library relpath to extract (repeatable)', collect)
    .option('--select <file>', 'selection file downloaded from the report')
    .option(
      '--exclude <glob>',
      'leave out folders matching this relpath glob (repeatable)',
      collect,
    )
    .option('--kind <kinds>', KIND_HELP, commaList)
    .option('--originals-only', 'skip edited versions inside photo libraries')
    .option('--no-videos', 'skip video files')
    .option('-n, --dry-run', 'show what would be copied')
    .option('--keep-mounted', 'leave the bundle attached when done')
    .option('--password-stdin', 'read the encryption password from stdin')
    .action(async (bundle, opts, cmd) => {
      const db = dbFrom(cmd);
      const bundlePath = resolveBundlePath(bundle);
      const row = findBundle(db, bundlePath);
      if (!row) throw new Error(`${bundle} has not been scanned yet; run "tmphotos scan" first`);
      /** @type {{ bundle: string | null, prefix: string }[]} */
      const selection = [];
      const excludes = [...(opts.exclude ?? [])];
      if (opts.select) {
        const text = fs.readFileSync(opts.select, 'utf8');
        selection.push(...parseSelection(text));
        excludes.push(...parseSelectionExcludes(text));
      }
      for (const f of opts.folder ?? [])
        selection.push({ bundle: null, prefix: f.replace(/^\/+|\/+$/g, '') });
      if (!selection.length) throw new Error('Nothing selected: pass --folder or --select');
      const files = selectFiles(db, row.id, row.name, selection, {
        ...opts,
        excludes,
        kinds: opts.kind,
      });
      const total = files.reduce((a, f) => a + f.size, 0);
      err(`${files.length.toLocaleString('en-US')} files selected (${formatBytes(total)})`);
      if (opts.dryRun) {
        for (const f of files) out(f.relpath);
        return;
      }
      if (!files.length) return;
      const { att, release } = await ensureAttached(db, bundlePath, opts);
      const intr = interruptible();
      const line = statusLine();
      try {
        const res = await extractFiles(db, att, files, {
          target: opts.to,
          signal: intr.signal,
          log: (m) => {
            line.end();
            err(m);
          },
          onProgress: (p) =>
            line.update(
              `${p.done}/${p.total} files, ${formatBytes(p.bytes)} — ${p.copied} copied, ` +
                `${p.skipped} already present, ${p.failed} failed`,
            ),
        });
        line.end(
          `${res.copied} copied, ${res.skipped} already present, ${res.failed} failed → ` +
            `${path.join(res.targetRoot, att.bundle.name.replace(/\.(sparsebundle|backupbundle)$/i, ''))}`,
        );
        if (res.failed) process.exitCode = 1;
        if (intr.signal.aborted) process.exitCode = 130;
      } finally {
        intr.dispose();
        await release();
      }
    });

  program
    .command('consolidate')
    .description(
      'copy every file triage keeps, from all backups, into one folder tree: each file once, ' +
        'verified by checksum, duplicates hard-linked; resumes where it stopped',
    )
    .requiredOption('--to <dir>', 'target directory (e.g. a folder on an external drive)')
    .option('--bundle <name>', 'only copy files from this bundle (file name; repeatable)', collect)
    .option('-n, --dry-run', 'plan only: show what would be copied, write nothing')
    .option('--keep-mounted', 'leave bundles attached when done')
    .option('--password-stdin', 'read the encryption password from stdin (with one --bundle)')
    .action(async (opts, cmd) => {
      const db = dbFrom(cmd);
      classifyIfNeeded(db);
      const sources = /** @type {{ path: string }[]} */ (
        db.prepare('SELECT path FROM bundles').all()
      ).map((b) => b.path);
      const target = assertSafeTarget(opts.to, sources);
      const n = (/** @type {number} */ x) => x.toLocaleString('en-US');
      const plan = planConsolidation(db, target, { dryRun: opts.dryRun });
      if (plan.files) {
        err(
          `${opts.dryRun ? 'Would plan' : 'Planned'} ${n(plan.files)} kept files: ${n(plan.toCopy)} to copy ` +
            `(${formatBytes(plan.bytes)}), ${n(plan.duplicates)} copies of those in other backups, ` +
            `${n(plan.older)} older versions kept under dated names`,
        );
      }
      if (opts.dryRun) {
        for (const b of plan.byBundle)
          out(
            `  ${formatBytes(b.bytes).padStart(9)}  ${n(b.files).padStart(8)} files  ${b.bundle}`,
          );
        if (plan.examples.length) {
          out('Older versions are named like:');
          for (const e of plan.examples) out(`  ${e}`);
        }
        return;
      }
      if (opts.passwordStdin && (opts.bundle ?? []).length !== 1) {
        throw new Error('--password-stdin needs exactly one --bundle');
      }
      const intr = interruptible();
      const line = statusLine();
      const started = Date.now();
      try {
        const res = await runConsolidation(db, target, {
          bundles: opts.bundle,
          signal: intr.signal,
          attachBundle: (b) => ensureAttached(db, b.path, opts),
          log: (m) => {
            line.end();
            err(m);
          },
          onProgress: (p) => {
            const secs = (Date.now() - started) / 1000;
            const rate = p.bytes / Math.max(secs, 1);
            const left = rate > 0 ? (p.totalBytes - p.bytes) / rate : 0;
            line.update(
              `${n(p.done)}/${n(p.total)} files, ${formatBytes(p.bytes)}/${formatBytes(p.totalBytes)} ` +
                `(${formatBytes(rate)}/s, ~${Math.round(left / 60)} min left) — ${n(p.copied)} copied, ` +
                `${n(p.linked)} linked, ${n(p.same)} same, ${n(p.failed)} failed`,
            );
          },
        });
        line.end(
          `${n(res.copied)} copied, ${n(res.linked)} hard-linked to identical files, ` +
            `${n(res.same)} identical older versions dropped, ${n(res.failed)} failed`,
        );
        if (res.failed) process.exitCode = 1;
        if (intr.signal.aborted) process.exitCode = 130;
      } finally {
        intr.dispose();
        const manifest = writeManifest(db, target);
        const st = consolidationStatus(db, target);
        const left = (st.planned?.files ?? 0) + (st.failed?.files ?? 0);
        err(
          `Manifest: ${manifest}` +
            (left ? `\n${n(left)} files still to copy; run the same command again to resume.` : ''),
        );
      }
    });

  program
    .command('find')
    .description(
      'search the index by path or name and show which backups hold each file; --open shows one in Finder',
    )
    .argument(
      '<pattern>',
      'text or wildcards anywhere in the path ("Resume", "*Kodak*/*.jpg"), or a home path ("~/Documents/Taxes*")',
    )
    .option('--backup <name>', 'only this backup (part of its name)')
    .addOption(
      new Option('--limit <n>', 'show at most this many files')
        .default(100)
        .argParser(parsePositiveInt),
    )
    .addOption(
      new Option(
        '--open <n>',
        'attach the backup holding result <n> read-only and show the file in Finder',
      ).argParser(parsePositiveInt),
    )
    .option('--json', 'print JSON')
    .action(async (pattern, opts, cmd) => {
      const db = dbFrom(cmd);
      classifyIfNeeded(db);
      const res = findFiles(db, pattern, {
        limit: opts.open ? Math.max(opts.limit, opts.open) : opts.limit,
        backup: opts.backup,
      });
      if (opts.open) {
        const hit = res.groups.flatMap((g) => g.hits).find((h) => h.n === opts.open);
        if (!hit) throw new Error(`No result ${opts.open}; this search has ${res.files}.`);
        err(`Opening ${hit.relpath}\n  in ${hit.bundle}, snapshot ${hit.snapshot} (read-only)…`);
        const { browse } = await browseBackup(db, hit.bundlePath, {
          snapshot: hit.snapshot,
          machine: hit.machine,
          reveal: hit.relpath,
        });
        out(`Shown in Finder: ${browse?.revealed}`);
        out('When done: tmphotos unmount --all');
        return;
      }
      if (opts.json) {
        out(JSON.stringify(res, null, 2));
        return;
      }
      if (!res.files) {
        out(`Nothing in the index matches "${pattern}".`);
        process.exitCode = 1;
        return;
      }
      const n = (/** @type {number} */ x) => x.toLocaleString('en-US');
      for (const g of res.groups) {
        const when = new Date(g.mtimeMs).toISOString().slice(0, 10);
        const verdict = g.action ? `, ${g.action}${g.category ? ` (${g.category})` : ''}` : '';
        out(`${g.path}`);
        out(`    ${formatBytes(g.size)}, modified ${when}${verdict}`);
        for (const h of g.hits) {
          const range =
            h.snapshots > 1
              ? `snapshots ${h.firstSnapshot} to ${h.snapshot}`
              : `snapshot ${h.snapshot}`;
          out(`    [${h.n}] ${h.bundle}, ${range}`);
        }
      }
      out('');
      out(
        `${n(res.files)}${res.more ? '+' : ''} file${res.files === 1 ? '' : 's'} in ${n(res.backups)} backup${res.backups === 1 ? '' : 's'}` +
          (res.more
            ? ` (showing the first ${n(opts.limit)}; narrow the search or raise --limit)`
            : '') +
          '.',
      );
      out(`To look at one in Finder: tmphotos find ${JSON.stringify(pattern)} --open <number>`);
    });

  program
    .command('unmount')
    .alias('detach')
    .description('unmount snapshots and detach a bundle')
    .argument('[bundle]', 'path to a .sparsebundle or .backupbundle')
    .option('--all', 'detach every bundle tmphotos attached')
    .option('-f, --force', 'force detach even if files are open')
    .action(async (bundle, opts, cmd) => {
      const db = dbFrom(cmd);
      /** @type {string[]} */
      let targets;
      if (opts.all) {
        targets = /** @type {any[]} */ (
          db.prepare('SELECT b.path FROM mounts m JOIN bundles b ON b.id = m.bundle_id').all()
        ).map((r) => r.path);
      } else if (bundle) {
        targets = [bundle];
      } else {
        throw new Error('Pass a bundle path or --all');
      }
      for (const t of targets) {
        const r = await detach(db, t, { force: opts.force });
        out(`${r.detached ? 'Detached' : 'Not attached:'} ${t}`);
      }
    });

  program
    .command('classify')
    .description(
      'sort every indexed file into categories (keep / skip / ask) from rules and decisions',
    )
    .action((opts, cmd) => {
      const db = dbFrom(cmd);
      const line = statusLine();
      const started = Date.now();
      const r = classifyAll(db, {
        onProgress: (done, total) =>
          line.update(
            `Classifying ${done.toLocaleString('en-US')}/${total.toLocaleString('en-US')}…`,
          ),
      });
      line.end(
        `Classified ${r.files.toLocaleString('en-US')} files in ` +
          `${((Date.now() - started) / 1000).toFixed(1)}s (${r.codeRoots.toLocaleString('en-US')} ` +
          `code project folders, ${r.decisions} decisions). See: tmphotos report --plan`,
      );
    });

  program
    .command('inspect')
    .description('summarise a folder from the index, across every backup, for triage')
    .argument('<folder>', 'home-relative folder, e.g. "~/Documents/Old Stuff" (or "/Users/Shared")')
    .addOption(
      new Option('--samples <n>', 'sample files to list').default(15).argParser(parsePositiveInt),
    )
    .option('--json', 'print JSON')
    .action((folder, opts, cmd) => {
      const db = dbFrom(cmd);
      classifyIfNeeded(db);
      const r = inspectFolder(db, folder, { samples: opts.samples });
      if (opts.json) {
        out(JSON.stringify(r, null, 2));
        return;
      }
      if (!r.files) {
        out(`Nothing indexed under ${normalizePattern(folder)}.`);
        process.exitCode = 1;
        return;
      }
      const n = (/** @type {number} */ x) => x.toLocaleString('en-US');
      out(`${r.folder}`);
      out(
        `  ${n(r.files)} copies, ${formatBytes(r.bytes)}; about ${n(r.uniqueFiles)} unique ` +
          `(${formatBytes(r.uniqueBytes)})`,
      );
      if (r.decision) {
        out(
          `  Decision: ${r.decision.action} (${r.decision.pattern}` +
            `${r.decision.category ? `, ${r.decision.category}` : ''}` +
            `${r.decision.reason ? `: ${r.decision.reason}` : ''})`,
        );
      }
      out(
        `  Found in: ${r.bundles.map((b) => `${b.name}${b.users.length ? ` (${b.users.join(', ')})` : ''}`).join('; ')}`,
      );
      out(`  Years: ${compactYears(r.years)}`);
      out('  Categories:');
      for (const a of r.actions) {
        out(
          `    ${a.action.padEnd(4)}  ${a.category.padEnd(16)} ${n(a.files).padStart(8)} files  ${formatBytes(a.bytes).padStart(9)}`,
        );
      }
      out(`  Types: ${r.extensions.map((e) => `${e.ext} ${n(e.files)}`).join(', ')}`);
      if (r.cameras.length)
        out(`  Cameras: ${r.cameras.map((c) => `${c.camera} (${n(c.files)})`).join(', ')}`);
      if (r.subfolders.length > 1 || r.subfolders[0]?.path !== '(files here)') {
        out('  Subfolders (largest first):');
        for (const s of r.subfolders) {
          const acts = Object.entries(s.actions)
            .map(([a, c]) => `${a} ${n(c)}`)
            .join(', ');
          out(
            `    ${formatBytes(s.bytes).padStart(9)}  ${n(s.files).padStart(7)} files  ${s.path}  [${s.category}; ${acts}]`,
          );
        }
      }
      out('  Samples:');
      for (const s of r.samples) {
        out(
          `    ${s.modified}  ${formatBytes(s.size).padStart(9)}  ${s.action} ${s.category}  ${s.key}`,
        );
      }
    });

  program
    .command('decide')
    .description('keep or skip everything matching a home-relative pattern, in every backup')
    .argument(
      '<pattern>',
      'folder or glob, e.g. "~/Documents/workspace", "~/**/Podcasts", "~/Desktop/*.mov"',
    )
    .argument('<action>', 'keep or skip')
    .option('--category <name>', `category to record (${Object.keys(CATEGORIES).join(', ')})`)
    .option('--reason <text>', 'why, for later review')
    .option('--by <who>', 'who decided (user or claude)', 'user')
    .option(
      '--no-classify',
      "don't reclassify now (for batches; the next plan or inspect catches up)",
    )
    .action((pattern, action, opts, cmd) => {
      const db = dbFrom(cmd);
      const p = addDecision(db, {
        pattern,
        action,
        category: opts.category,
        reason: opts.reason,
        by: opts.by,
      });
      if (!opts.classify) {
        out(`${action === 'keep' ? 'Keep' : 'Skip'} ${p} (recorded; not yet applied)`);
        return;
      }
      classifyIfNeeded(db);
      const impact = decisionImpact(db, p);
      out(
        `${action === 'keep' ? 'Keep' : 'Skip'} ${p}: covers ${impact.files.toLocaleString('en-US')} ` +
          `files (${formatBytes(impact.bytes)})` +
          (impact.files ? '' : ' — nothing indexed matches yet (check the path with inspect)'),
      );
    });

  program
    .command('decisions')
    .description('list triage decisions, or remove one')
    .option('--remove <pattern>', 'remove the decision for this pattern')
    .option('--json', 'print JSON')
    .action((opts, cmd) => {
      const db = dbFrom(cmd);
      if (opts.remove) {
        const ok = removeDecision(db, opts.remove);
        out(
          ok
            ? `Removed ${normalizePattern(opts.remove)}`
            : `No decision for ${normalizePattern(opts.remove)}`,
        );
        if (!ok) process.exitCode = 1;
        else classifyIfNeeded(db);
        return;
      }
      const list = listDecisions(db);
      if (opts.json) {
        out(JSON.stringify(list, null, 2));
        return;
      }
      if (!list.length) out('No decisions yet.');
      for (const d of list) {
        out(
          `${d.action.padEnd(4)}  ${d.pattern}${d.category ? `  [${d.category}]` : ''}` +
            `${d.reason ? `  — ${d.reason}` : ''}  (${d.decided_by}, ${d.decided_at.slice(0, 10)})`,
        );
      }
    });

  program
    .command('preserve')
    .description('mark a backup as kept whole elsewhere, so consolidation leaves it out')
    .argument('<bundle>', 'bundle file name, e.g. "Jennifer’s MacBook Pro.sparsebundle"')
    .option('--undo', 'include it in consolidation again')
    .action((bundle, opts, cmd) => {
      const db = dbFrom(cmd);
      const row = /** @type {any} */ (
        db.prepare('SELECT * FROM bundles WHERE name = ? OR path = ?').get(bundle, bundle)
      );
      if (!row) throw new Error(`No indexed bundle named ${bundle}`);
      db.prepare('UPDATE bundles SET preserve = ? WHERE id = ?').run(opts.undo ? 0 : 1, row.id);
      out(`${row.name}: ${opts.undo ? 'included in' : 'left out of'} consolidation`);
    });

  program
    .command('status')
    .description('show indexed bundles, scan progress and current mounts')
    .action(async (opts, cmd) => {
      const db = dbFrom(cmd);
      const s = summary(db);
      out(`Index: ${cmd.optsWithGlobals().db ?? defaultDbPath()}`);
      out(`${s.files.toLocaleString('en-US')} unique files, ${formatBytes(s.bytes)}`);
      const mounts = /** @type {any[]} */ (
        db.prepare('SELECT b.path, m.* FROM mounts m JOIN bundles b ON b.id = m.bundle_id').all()
      );
      for (const b of s.bundles) {
        const m = mounts.find((x) => x.path.endsWith(`/${b.name}`));
        out(
          `  ${b.name} [${b.format ?? '?'}] ${b.scanned}/${b.snapshots} snapshots scanned, ` +
            `${Number(b.files).toLocaleString('en-US')} files${m ? ` — mounted at ${m.mount_point}` : ''}`,
        );
      }
    });

  return program;
}

/**
 * Bring the classes table up to date, showing progress when it has to run.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 */
function classifyIfNeeded(db) {
  const line = statusLine();
  const ran = ensureClassified(db, {
    onProgress: (done, total) =>
      line.update(`Classifying ${done.toLocaleString('en-US')}/${total.toLocaleString('en-US')}…`),
  });
  if (ran) line.end();
}

/**
 * "1999 6, 2000 12, 2004–2006 30" from per-year counts.
 *
 * @param {{ year: number, files: number }[]} years
 */
function compactYears(years) {
  if (!years.length) return '?';
  const first = years[0].year;
  const last = years[years.length - 1].year;
  const peak = [...years].sort((a, b) => b.files - a.files).slice(0, 3);
  return (
    `${first === last ? first : `${first}–${last}`}; most in ` +
    peak.map((y) => `${y.year} (${y.files.toLocaleString('en-US')})`).join(', ')
  );
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ depth: number, limit: number, json?: boolean }} opts
 */
function printPlan(db, opts) {
  classifyIfNeeded(db);
  const plan = planSummary(db);
  const undecided = folderGroups(db, { action: 'ask', depth: opts.depth, limit: opts.limit });
  if (opts.json) {
    out(JSON.stringify({ ...plan, undecided }, null, 2));
    return;
  }
  const n = (/** @type {number} */ x) => x.toLocaleString('en-US');
  const row = (/** @type {string} */ a, /** @type {string} */ b, /** @type {any} */ r) =>
    out(
      `${a.padEnd(5)} ${b.padEnd(17)} ${n(r.files).padStart(10)} ${formatBytes(r.bytes).padStart(10)}` +
        `   ${n(r.uniqueFiles).padStart(9)} ${formatBytes(r.uniqueBytes).padStart(10)}`,
    );
  out(
    `${'Action'.padEnd(5)} ${'Category'.padEnd(17)} ${'copies'.padStart(10)} ${'size'.padStart(10)}   ${'unique'.padStart(9)} ${'unique sz'.padStart(10)}`,
  );
  let last = '';
  for (const r of plan.rows) {
    if (last && r.action !== last) out('');
    last = r.action;
    row(r.action, r.category, r);
  }
  out('');
  for (const a of ['keep', 'ask', 'skip']) {
    const t = plan.totals[a];
    if (t) row(a, 'TOTAL', t);
  }
  if (undecided.length) {
    out('');
    out(`Largest undecided folders (inspect one with: tmphotos inspect "<folder>"):`);
    for (const g of undecided) {
      const cats = g.categories
        .slice(0, 3)
        .map((c) => `${c.category} ${n(c.files)}`)
        .join(', ');
      out(
        `  ${formatBytes(g.uniqueBytes).padStart(9)}  ${n(g.uniqueFiles).padStart(7)} files  ${g.folder}  [${cats}]`,
      );
    }
  }
}

/** @param {string[]} argv */
export async function main(argv) {
  if (process.platform !== 'darwin') {
    err('tmphotos needs macOS (it uses hdiutil, diskutil and mount_apfs).');
    process.exitCode = 1;
    return;
  }
  try {
    await buildProgram().parseAsync(argv);
  } catch (e) {
    err(`tmphotos: ${/** @type {Error} */ (e).message}`);
    process.exitCode = process.exitCode || 1;
  }
}
