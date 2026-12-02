# Consolidating many years of backups

Design notes for turning a pile of old Time Machine backups (several machines, many
snapshots each) into one deduplicated, well-organised archive. Status: inventory, classification,
triage and planning are **implemented** (`classify`, `inspect`, `decide`, `decisions`,
`report --plan`, `preserve`), and so is the deduplicating copy (`consolidate`); `verify` is
still **proposed**.

## Principles

These follow common personal-digital-archiving guidance (inventory first, then select, organise,
back up, maintain) and the fixity ideas in the NDSA Levels of Digital Preservation.

1. **Sources are read-only.** Backups are attached read-only and never written to. The pool
   holding them is imported read-only too.
2. **Inventory before decisions.** Every file is indexed once (`scan --all-files`); everything
   after that works from the index, so the old drives are read as little as possible.
3. **Err on the side of keeping.** Files are only left out by an explicit rule or decision.
   Anything unclear is asked about, and kept if nobody has decided yet.
4. **Decisions are remembered.** A decision about a folder applies to the same folder in every
   backup and every snapshot, and to later runs.
5. **Exact duplicates are stored once; nothing else is merged.** Identical content (same
   SHA-256) is copied once. Similar-but-different files (an edited photo, a later draft) are
   all kept.
6. **Provenance and fixity.** A manifest records, for every archived file, its checksum and
   every backup, snapshot and path it was found at. Checksums are verified after copying and
   can be re-verified later.
7. **Plain files in open folders.** The archive is ordinary folders and files, readable without
   this tool. Photo apps (Immich, PhotoPrism, Apple Photos) can be pointed at it later.

## Pipeline

```
scan --all-files   →  classify (rules)  →  triage (Claude + you)  →  plan  →  extract --dedupe  →  verify
   inventory          categories           ambiguous folders        totals     archive + manifest
```

### 1. Inventory

`scan --all-files` on every backup. Records path, size, dates, kind and, for photos, EXIF
capture date and camera.

### 2. Classify

Each folder (and loose file) gets a **category** and an **action** (`keep`, `skip`, `ask`).
Rules are evaluated cheapest first, from the index alone:

| Category              | Action | Signals                                                                                                |
| --------------------- | ------ | ------------------------------------------------------------------------------------------------------ |
| Own photos            | keep   | EXIF camera make/model present; phone/camera folders (DCIM, Camera Uploads); photo libraries           |
| Writing               | keep   | Documents (Word, Pages, text, Markdown, RTF) in Documents, Desktop, Dropbox; not inside a code project |
| Tax and finance       | keep   | TurboTax (`.taxYYYY`), H&R Block, Quicken files; names with tax, 1040, W-2, 1099, return, IRS          |
| Personal records      | keep   | PDFs/scans in Documents (statements, letters, certificates): reviewed during triage                    |
| Code projects         | skip   | Folder contains `.git`, `package.json`, `*.xcodeproj`, `Makefile`, `Cargo.toml`, `pom.xml`, …          |
| Commercial media      | skip   | iTunes/Music library, `.m4p`, ripped music/video folders, Calibre/ebook libraries                      |
| Email                 | skip   | `~/Library/Mail` (already skipped by default), `.mbox`, `.emlx`, `.pst`                                |
| Junk                  | skip   | Caches, installers (`.dmg`, `.pkg`), app bundles, Downloads clutter: reviewed during triage            |
| Images, not own photo | ask    | No camera EXIF: screenshots, web images, scans, artwork                                                |
| Unknown               | ask    | Anything no rule matches                                                                               |

### 3. Triage with Claude

A project skill (`.claude/skills/archive-triage`) works through the `ask` folders, largest first:

1. `tmphotos inspect <folder>` summarises a folder from the index: file types, counts, sizes,
   date range, cameras, sample file names, and which backups it appears in.
2. If that isn't enough, Claude reads a few sample files (first page of a PDF, opening lines of
   a document) through the Terminal pane, read-only.
3. Claude proposes a category with a confidence. Confident proposals for similar folders are
   batched; anything uncertain is asked as a question with the evidence shown.
4. Answers are stored with `tmphotos decide <pattern> keep|skip --category … --reason …`.
   Patterns are relative to the home folder, so one answer covers every backup and snapshot.

Decisions live in a `decisions` table in the index (pattern, action, category, reason, who
decided, when) and can be exported and reviewed.

### 4. Plan

`report --plan` shows, per category: files, bytes, **unique bytes after deduplication**, and how
much is still undecided. Nothing is copied until the plan looks right.

### 5. Extract with deduplication

`extract --dedupe` copies each unique file once:

```
Archive/
  Photos/YYYY/YYYY-MM/<original name>        by capture date (file date if none)
  Documents/<path relative to home>           newest copy of each path
  Documents/.versions/<path>/<date> <name>    older copies whose content differs
  Tax/<path relative to home>
  ...
  manifest.csv                               sha256, archive path, size, dates, every source
  manifest-sha256.txt                        BagIt-style checksum list for verification
```

Before writing a file, its size is looked up among files already archived. Only on a size match
is the source hashed and compared. A duplicate is recorded in the manifest as another source of
the existing file and not copied again.

### 6. Verify and protect

- Every copy is checksummed against its source (already done by `extract`).
- `tmphotos verify` re-checks the archive against `manifest-sha256.txt`; ZFS scrubs catch silent
  corruption on the pool.
- Keep the archive pool mirrored, and keep a second copy elsewhere: the usual "two copies, one
  offsite".

#### Offsite copy: restic to Backblaze B2

Chosen for the home server (Ubuntu):

- **Tool:** [restic](https://restic.net) from the Ubuntu archive (`apt install restic`), with the
  native B2 backend. Encrypted on the server before upload, deduplicated, incremental.
- **What:** the archive (`Archive/`) and the preserved whole backups kept on the archive pool.
  Not the old read-only pool.
- **When:** nightly, from a systemd timer (`restic-backup.service` + `.timer`), with
  credentials in a root-only environment file.
- **Retention:** `restic forget --prune` keeping e.g. 7 daily, 8 weekly, 24 monthly and all yearly
  snapshots, so a deletion or corruption can be rolled back.
- **Checks:** `restic check` weekly, `restic check --read-data-subset=10%` monthly, and a test
  restore of a few files every quarter.
- **Keys:** the repository password and B2 application key are stored somewhere that survives
  losing the server (password manager). Without the password the backup cannot be read.
- **Cost:** B2 bills per TB stored per month, with restores free up to three times the amount
  stored.

Apple Photos/iCloud can hold an additional copy of the photos for everyday use, but it is not the
server backup: there is no supported Linux client.

## Not in scope (for now)

- Finding near-duplicate photos (resized or re-encoded copies). Tools like czkawka do this
  well; it can be run on the finished archive.
- Renaming files. Original names are kept; the manifest maps them back to their sources.
