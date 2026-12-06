# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `--exclude <glob>` for `report` and `extract`; selection files record the excluded folders.
- `scan --documents` and `scan --all-files` index documents and other files alongside photos;
  `report` and `extract` take `--kind` and stay photos-only by default.
- Triage for consolidating many backups: `classify` sorts every file into categories with keep /
  skip / ask from rules; `decide` and `decisions` record and list keep or skip decisions on
  home-relative patterns, which apply across every backup; `inspect` summarises a folder across
  backups; `report --plan` shows totals with sizes after removing duplicates and lists the largest
  undecided folders; `preserve` leaves out backups kept whole elsewhere.
- `consolidate --to <dir>` copies every kept file from all backups into one home-folder tree:
  each file read once, checked by SHA-256, duplicates hard-linked, older versions under dated
  names, resumable, with a manifest.
- `find <pattern>` searches the index by path or name with wildcards and lists which backups and
  snapshots hold each file; `find --open <n>` attaches that backup read-only and shows the file in
  Finder. `mount --reveal <path>` does the same for a path inside a `--snapshot`.
- `mount --snapshot <name|latest|date prefix>` mounts one snapshot for browsing (needed for APFS
  backups), and `mount --open` opens it in Finder.
- Project skill `.claude/skills/archive-triage` for working through undecided folders with Claude.

### Changed

- Report opens largest-first with shortened paths, a compact layout on tablets, remembered
  ticks, and the bundle and library tables collapsed.

### Fixed

- Backups made under a different user ID (another Mac, or a backup with an interrupted
  journal that tmphotos mounts itself) no longer hide owner-only folders such as Documents,
  Desktop and Pictures: every mount now ignores file ownership (`noowners`, `-owners off`).
- `scan` ends with a warning listing paths it could not read, instead of only counting errors.
- `scan` stops when the backup becomes unreachable mid-walk (share dropped, Mac slept, I/O
  error) instead of marking the snapshot done with folders missing; rerunning resumes it.
- `consolidate` and `extract` no longer reject an unchanged file whose modification time is a
  hair under the next millisecond: they compare times the way `scan` records them.
- Triage no longer treats `.erf` files without camera data (game archives) as raw photos.
- Face-thumbnail crops inside Photos libraries are no longer indexed.
- `report --bundle` now limits the totals and library list to that bundle too.
- Ticking a folder with other rows beneath it selects only its own files.
- `scan --rescan` now walks every directory again instead of skipping those seen by the
  earlier scan.

## [0.1.0] - 2026-11-21

### Added

- `bundles`, `mount`, `scan`, `report`, `extract`, `unmount` and `status` commands.
- Read-only attach of HFS+ `.sparsebundle` and APFS `.backupbundle` Time Machine images.
- Fallback for HFS+ volumes with a dirty journal (interrupted last backup).
- Resumable scan into SQLite (`node:sqlite`) that counts each unique file once across
  snapshots and skips HFS+ directory hard links.
- EXIF capture date and camera via `exifr`; Photos / iPhoto / Aperture library detection.
- Self-contained HTML report with filtering, sorting, depth roll-up and selection export.
- Extract with SHA-256 verification and preserved modification and creation dates.
