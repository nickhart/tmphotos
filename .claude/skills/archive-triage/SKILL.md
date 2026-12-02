---
name: archive-triage
description: Work through the undecided folders in the tmphotos index with the user, deciding what to keep from many years of Time Machine backups and remembering each decision. Use when the user wants to triage, review, classify or decide what to keep or skip, asks about "undecided" or "ask" folders, the consolidation plan, or wants to know whether a folder from the backups is worth keeping.
---

# Archive triage

Decide, from the index alone, what to keep from Nick's old backups before anything is copied. The design is in `docs/consolidation.md`; this skill is the working procedure.

## What to keep (the user's own criteria)

- **Keep:** anything that looks like original written content; tax documents; photos they took (and videos from their cameras and phones).
- **Skip:** old hobby code projects; anything copyrighted (ripped or bought music, video, e-books); old email.
- **When unsure, keep it, and ask.** The user wants a best-effort consolidation that errs on the side of preserving. A wrong "skip" loses data forever; a wrong "keep" costs a little disk space.

## Commands

All read the index (`~/.tmphotos/index.sqlite`) only. None touch the backups, so they run from Claude's own Bash.

```bash
node bin/tmphotos.js report --plan            # totals per category, and the largest undecided folders
node bin/tmphotos.js report --plan --depth 3  # undecided folders one level deeper
node bin/tmphotos.js inspect "~/Documents/Old" # one folder across every backup: types, years, cameras, subfolders, samples
node bin/tmphotos.js inspect "~/Documents/Old" --json
node bin/tmphotos.js decide "~/Documents/Old/workspace" skip --category code --reason "Eclipse projects" --by claude
node bin/tmphotos.js decide "<pattern>" keep --category writing --reason "..." --by user --no-classify  # batches
node bin/tmphotos.js decisions                 # list; --remove "<pattern>" to undo one
node bin/tmphotos.js classify                  # re-run the rules (automatic when anything changed)
```

Paths are home-relative: `~/Documents/x` means that folder in every backup, whatever the Mac, user name (nhart, nick, nickhart, nick.hart) or snapshot. Paths outside home folders start with `/` (`/Users/Shared`). Patterns may use `*` and `**` (`~/**/Podcasts`, `~/Desktop/*.mov`). A decision covers the folder and everything inside it; the most specific matching decision wins, so a `keep` on a subfolder can override a `skip` on its parent.

Categories: `photos`, `photos-edited`, `camera-videos`, `tax`, `finance`, `writing`, `records` (kept by default); `code`, `email`, `commercial-media`, `app-data`, `trash`, `installers`, `system`, `junk`, `preserved` (skipped); `disk-images`, `archives`, `screenshots`, `images`, `videos`, `audio`, `unknown` (asked about).

## Procedure

1. Run `report --plan`. Work through the undecided folders largest first, since they matter most for space. Then sweep the long tail with `--depth 3` or `inspect` on busy folders such as `~/Downloads`, `~/Desktop` and `~/Documents`.
2. For each folder, run `inspect`. Look at the file types, years, cameras, sample names and subfolders, and which backups and users it appears in.
3. Classify it:
   - **Confident.** The evidence clearly fits one of the user's criteria: an Eclipse workspace, a folder of DVD rips, iTunes artwork, a VM for a work project. Record it yourself with `--by claude` and a short `--reason`. Group similar confident calls and tell the user in one short list what you decided, so they can overrule any of them.
   - **Unsure.** Mixed contents, personal-looking media without camera data, game saves, archives, anything that could be someone's own work or memories. Ask the user. Use AskUserQuestion with up to four folders per round. For each, give a one-line summary of the evidence: size, years, file types, two or three sample names. Offer options such as keep, skip, or "look inside first".
   - Record each answer with `--by user`, the category that fits, and their reason in their own words.
4. Decide at the highest folder that is uniform. If a folder is mixed, inspect its subfolders and decide those instead. Don't decide file-by-file unless a few large files dominate.
5. Use `--no-classify` while recording a batch, then run `report --plan` to apply them all and show the new totals.
6. Re-run `report --plan` regularly and report progress as the undecided total, and the keep total in unique GB.

## Looking inside files

The index has names, sizes, dates and EXIF, not contents. If that isn't enough (a folder of PDFs whose names say nothing, an unknown file type), say what you'd want to read and ask the user before doing it. Reading contents means attaching a backup read-only (`tmphotos mount`) and running commands in the desktop app's Terminal pane, because Claude's own shell lacks Full Disk Access. Backups are never written to. One encrypted backup needs the user to type its password.

## Things to keep in mind

- Jennifer's backup is marked `preserved` (it's copied whole elsewhere), so its files are left out. Don't triage her files.
- Files under someone else's name inside Nick's backups (for example `~/jennyweis/...` or `~/Documents/jennyweis`) are often copies of Jennifer's data. Ask; don't assume.
- "Unique" sizes count a file once across backups (same size, name and date). Duplicates are confirmed by checksum only at copy time.
- Don't record decisions about things the user hasn't seen unless the evidence is unambiguous, and always say what you recorded.
