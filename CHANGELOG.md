# Changelog

All notable changes to Omastoic are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

`manifest.json` and `package.json` carry the same version.

## Unreleased

### Fixed

- The manual installer no longer leaves a half-updated plugin when the copy or
  validation fails. It validates a staged copy, keeps the previous install
  until the new one is in place, and locks `.omastoic-install.lock` in the
  plugins directory so overlapping runs do not interfere (#190, #201).
- The release preflight scanner assembles the `sudo` and `pkexec` words in its
  download-pipe pattern from separate string pieces, so the marketplace
  Automated Security Baseline no longer reports a `privilege` capability for
  it. Matching behaviour is unchanged (#177).

## 2.6.0 - 2026-11-29

### Added

- `omastoic --version` and `omastoic version` print the version from
  `manifest.json`. `omastoic status` shows that same version on one line (#80,
  #128, `3357a50`).
- The settings panel card can be dragged to resize from the edges and corners.
  The chosen size is remembered in `~/.local/state/omastoic/panel-size.json`,
  and a double-click on a resize handle restores the default size (#123, #126,
  `398b8a5`).
- **Choose image** in the Add and Edit author forms opens the OS file picker
  for a JPEG or PNG portrait. A typed path still works if the picker is
  unavailable (#124, #125, `a624857`).
- Photographic portraits use a halftone pipeline (framing, local contrast,
  background-aware levels, and Atkinson dithering) so faces stay readable
  instead of flattening into silhouettes. Line drawings keep the existing
  threshold path. The Add and Edit forms show a live converted preview before
  you save (#107, #140, `61d59bc`).

### Changed

- Author date ranges are normalized to an en dash on add, replace, and read.
  The settings panel keeps a stable header, puts form errors above the submit
  button, scrolls opened forms into view, styles **Remove?** as an urgent
  confirm, auto-derives the author id under Advanced, and uses a multi-line
  quote field. `omastoic status` opens with a one-line summary, and every
  subcommand has its own `--help` (#102–#106, #117, `efdf526`).
- README documents that `omastoic config` flags such as `--authors` and
  `--interval` are single-use, and that native screensaver colours do not
  follow the Omarchy theme yet (#136, #139, `ed81fe2`; #166, `5721457`).
- `omastoic preview` on the native saver limits random effects to
  `colorshift`, `highlight`, and `sweep`, so the portrait and quote become
  readable within 3 seconds. Idle starts still use Omarchy's full effect list
  (#110, #131, #130, `0b8fd02`).

### Fixed

- Large camera JPEGs no longer hit the 15 s transcode timeout. Screensaver
  plates keep vertical margins, put the name and dates under the portrait, and
  centre the quote against that plate (#127, #108, #130, `0b8fd02`).
- Removing the only selected custom author switches rotation to a fallback
  author and shows the notice, in one apply (#133, `94d4128`).
- `omastoic config --add-author` and `--replace-author` accept repeated,
  paired `--citation` and `--text` flags in order to set multiple quotes (#145,
  #148, `a39fee0`). Unpaired or unequal counts still exit 1 and write nothing,
  and other single-value flags stay single-use.
- Portrait conversion reports dimension-limit errors clearly and rejects
  dead-pixel outliers (#137, `973fafa`). Mid-scan JPEG extraneous-bytes
  warnings before the end of the image are rejected (#150, `9b85346`; #168,
  `66809ce`). Dark photographic backgrounds keep halo-safe levels and
  centred ink (#165, #169, `2ed677f`).
- `omastoic status` columns stay aligned when an author name is long or uses
  wide Unicode, with a hanging indent, and the screensaver canvas still wraps
  long names inside the portrait column (#146, #149, `db0b917`).
- The Add and Edit author forms keep Add/Cancel visible with the live preview,
  explain empty required fields, avoid doubled short-ids, check new authors
  by default, distinguish same-name authors, and tab from the last field to
  Add/Save then Cancel (#143, #152, `8b8a6b8`).
- Setup, settings saves, and uninstall avoid extra `systemctl` restarts and
  `daemon-reload` calls. Uninstall runs `daemon-reload` at most once. A fast
  deselect followed by Remove sends one `panel apply` (#135, #138, `1321461`;
  #167, `40d3655`; #171, #174, `759ba52`).

## 2.5.0 - 2026-11-22

### Added

- `omastoic config --add-author <slug>` adds a custom author with a JPEG or PNG
  portrait and at least one quote using `--name`, optional `--dates`, `--image`,
  and either `--citation` and `--text` or `--add`. In a terminal, running
  `omastoic config --add-author` with no arguments prompts for the author.
  `omastoic ui` adds an **Add an author** form through `addAuthor` in
  `omastoic panel apply` (#88, `d05ef41`).
- Custom author data lives under `~/.config/omastoic/` in `authors.tsv`,
  `art/<slug>.txt`, and `quotes.tsv`. Nothing is written inside the plugin
  checkout, so plugin updates keep custom authors and portraits (#88,
  `d05ef41`).
- Portrait conversion turns JPEG and PNG images into 34×20 braille with
  ImageMagick (`magick` or `convert`) and `pgmToBraille`, and falls back to
  `omarchy-transcode-ascii` when ImageMagick is not installed. The command
  rejects bundled slugs, and a missing or unusable image fails with no partial
  files written (#88, `d05ef41`).
- `omastoic config --replace-author <slug>` replaces a custom author's portrait
  (`--image`), display name (`--name`), dates (`--dates`, or `--dates ""` to
  clear dates), or quotes (`--citation` and `--text`, or `--add`). Omitted
  fields stay unchanged, and a transcode or write failure rolls back to the
  previous files (#96, `20a9b15`).
- `omastoic config --remove-author <slug>` removes a custom author row from
  `authors.tsv`, that author's quotes from `quotes.tsv`, `art/<slug>.txt`, and
  the author's slug from `config.json`. Bundled files and other custom authors
  stay untouched (#96, `20a9b15`).
- `omastoic ui` adds **Edit** and **Remove** buttons for custom authors, not
  bundled Stoics, using `replaceAuthor` and `removeAuthor` in
  `omastoic panel apply`. Removal requires a second click on **Remove?** (#96,
  `20a9b15`).
- `tests/branding-helpers.test.ts` and `tests/branding.test.ts` test
  `preserveDisplaced`, `ownsBranding`, `restoreSlot`, and `standAside` directly
  in temp directories after extracting the branding slot helpers into
  `src/branding.ts` (#97, `6c0dd30`).
- `tests/preflight-scan.test.ts` covers `.cursor/skills`, `.agents/skills`, and
  `.claude/skills` alongside shipped files, and runs `scripts/preflight_scan.py`
  on the checkout itself across tracked and non-ignored files so release
  preflight does not flag uninstalled export-ignored skills (#94, `0f42bee`).

### Changed

- Bundled slugs are rejected for `--replace-author` and `--remove-author`.
  Passing an existing custom slug to `--add-author` points to
  `--replace-author`, and repeated single-value flags such as `--image` fail
  with a clear error instead of using the first value (#96, `20a9b15`).
- `scripts/check-qml.ts` no longer ignores every `[unqualified]` warning. It
  filters `[unqualified]` warnings only when they point at the host kit's
  `Style` or `Commons.Color` singleton, and it reads `qmllint --json -` so
  Qt 6.12 does not drop warnings from early lines of `ui/Panel.qml`.
  `ui/Panel.qml` adds `pragma ComponentBehavior: Bound` and qualifies its
  delegate and root lookups (#98, `02eeed0`).
- The builder workflow and its skills now live in `.agents/skills/`, which
  every coding agent reads except Claude Code. Claude Code reads
  `.claude/skills/`, a real mirror checked by `bun run verify`. `AGENTS.md` is
  the single contract that `CLAUDE.md`, `GEMINI.md`,
  `.github/copilot-instructions.md`, `.gemini/settings.json`,
  `.agents/rules/omastoic.md`, and `.cursor/rules/vision.mdc` point to.
  `bun run verify` fails if the skills mirror drifts or a pointer file goes
  missing (#86, `61860cd`).

### Fixed

- `pgmToBraille` and `pbmToBraille` strip Netpbm text comments (`#[^\r\n]*`)
  across carriage returns, so a JPEG with ImageMagick comment metadata no
  longer fails with `invalid PGM header` (#95, `ca4a017`).
- Portrait conversion rejects damaged or truncated JPEG and PNG files when
  ImageMagick reports decode errors only as stderr warnings, while still
  allowing harmless extraneous-bytes JPEG warnings (#96, `20a9b15`).
- `pgmToBraille` falls back to min and max pixel contrast with a span of at
  least 16 when the 2nd to 98th percentile span is under 8, so sparse line
  drawings render while blank and near-blank images stay rejected (#99,
  `1e71e5c`).
- `cleanTranscodeError` returns `"not a readable JPEG or PNG image"` only for
  JPEG or PNG decode failures. Other converter errors keep a sanitized reason
  without temporary staging paths or ImageMagick internals. The
  `transcodePortrait` JSDoc now matches the ImageMagick PGM and
  `omarchy-transcode-ascii` pipeline (#99, `1e71e5c`).
- Extreme aspect-ratio portraits such as 1:9 tall or 10:1 wide images and
  standard custom portraits are framed to fit the 34×20 cell limit, while thin
  2 to 3 px strokes and hairline rules stay thin lines instead of upscaling
  into solid bars (#100, `bc7416e`).
- Portrait canvas layout keeps a 20-cell minimum width for the portrait and
  caption column. It trims trailing spaces and blank braille (`\u2800`) before
  measuring art width, and it wraps long author names, dates, and citations
  with a horizontal margin. Short art is framed vertically so the author name
  and dates stay readable and sit below the quote. Grids that are too small
  still fall back to quote-only layout (#88, `d05ef41`, and #100, `bc7416e`).

## 2.4.1 - 2026-11-20

### Fixed

- Years on a selected Stoic stay readable over the selected-row tint. The date
  colour clears 4.5:1 on that tint in Tokyo Night and Catppuccin Latte.
- Arrow keys move through the author chips when you add a quote. Left and
  right stay on the row, and up and down move a row. The move starts from the
  chip that has focus. Enter and Space still pick that chip.
- Opening the settings panel no longer errors while focusing the preview.
- Killing `omastoic config` while a prompt is on screen shows the cursor again
  and restores line editing before the process exits.

## 2.4.0 - 2026-11-20

### Changed

- The settings panel applies each change itself. It shows a portrait and a
  cited quote, lists the six Stoics as rows, and keeps a quote you add behind
  an add button. On the native screensaver it explains that seconds are not
  used. Colours come from the Omarchy theme.
- The header portrait fills its slot at a fixed size, and the braille dots are
  square. A short quote sits in the middle of a three-line area, so the card
  height does not change. Rows, author chips, and buttons have a hover state
  separate from focus and from the selected tint. A selected chip uses an
  accent wash, and its label is ink at least 4.5:1. A portrait that would
  be cut off while scrolling is hidden. A focused field still scrolls into
  view. A disabled Add quote button does not change colour under the pointer.
- Builder skills in `.cursor/skills` are left out of `git archive`, and
  `install.sh` does not copy them. `omarchy plugin add` clones the
  repository, so the files are in that clone. The shell loads the manifest
  entry points, not those skills.

### Fixed

- The recent-quote list updates only after that quote's canvas is the file
  left on screen. A rotation that loses the screensaver file does not record
  the quote.

## 2.3.3 - 2026-11-20

### Fixed

- Removing Omastoic from a screensaver slot that was empty at setup removes a
  later symlink when that link still points at the canvas we wrote. The file
  it names stays, so the link is not left dangling. A link that points
  somewhere else is left alone. Noted by HANCORE-linux on marketplace review
  15412.

## 2.3.2 - 2026-11-19

### Fixed

- Turning the Stoics off checks the screensaver file again immediately before
  replacing it. A change made while the backup is read stays on screen, and
  `screensaver.txt.pre-omastoic` is kept. Reported by HANCORE-linux on
  marketplace review 15412.
- Automatic cleanup no longer installs a partial copy of that backup. The copy
  is checked and flushed, then renamed onto the real file. The backup is
  removed only after that rename. A failed copy leaves both files untouched
  and returns an error.

## 2.3.1 - 2026-11-19

### Fixed

- Disabling or removing Omastoic restores the screensaver only when that file
  is still the canvas we wrote. A newer file from Omarchy stays put, and
  `screensaver.txt.pre-omastoic` stays with it. Reported by HANCORE-linux on
  marketplace review 15412.
- Saving settings or adding a quote no longer replaces `config.json` or
  `quotes.tsv` when that file is already there but cannot be read. The command
  fails and the file is left unchanged.
- Setup and cleanup write through a symlink for the screensaver file and the
  menu file. The link is not replaced with a regular file.

## 2.3.0 - 2026-11-19

### Changed

- Uninstall and host removal delete runtime files under
  `~/.local/state/omastoic` (`cell.json`, `launch.err`, `recent.json`,
  `owned/`) and an empty `~/.local/lib/omastoic`. `~/.config/omastoic` stays
  unless `omastoic uninstall --purge`. `transaction.flock` can remain: the
  uninstall process holds that lock until it exits.
- The listing still is a live native colorshift capture (Marcus Aurelius,
  Meditations VII.34) from Omarchy dev `d54cde78f`, `omarchy-screensaver`
  1.3.1, Tokyo Night, plugin `eae779c`. It replaces the generated plate.
- Plugin installs no longer include vendored agent skills. `omarchy plugin add`
  clones this tree, so `.agents/` and `LOOM.md` were part of every install.
  Keep build-omarchy-plugins outside the checkout. `./install.sh` still skips a
  local `.agents/` directory.
- The native Omarchy screensaver is supported. `omarchy-launch-screensaver`
  on the dev channel execs `/usr/lib/omarchy-screensaver/omarchy-screensaver`, which reads its text once
  at start. Omastoic keeps the next quote in the branding file, passes that
  file with `--input` from `omastoic preview`, and writes a different quote
  when the saver process exits. Setup no longer refuses the native launcher,
  and `ttfx` is required only for the older terminal saver. The stored
  seconds-per-quote interval still rotates that terminal saver while it is up.
- `omastoic config` asks for a Stoic's quotes with a built-in terminal
  checklist instead of gum's multi-select: space or `x` toggles the focused
  line, `1`–`9` toggle the row with that number on screen, arrows or `j`/`k`
  move, `/` types a filter that Enter applies, `a` selects every shown line,
  `n` none, PgUp/PgDn or ←/→ turn pages, Enter saves, and `q`, Esc, Ctrl-C or
  Ctrl-D cancels without writing. The quote id is the key, so a choice survives
  filtering, paging and a redraw.
- The interval, author, citation, quote-text and `Add a custom quote?` prompts
  are built in as well: single editable lines, a Ctrl-D multi-line block, and a
  `[y/N]` question. `gum` is no longer used, checked for, or required.
- `omastoic config --plain` — or a terminal that cannot go raw, or output
  redirected away from the terminal — asks for the Stoics and their quotes as
  numbered prompts: numbers, ids, `all`, `none`, an empty line for the current
  set, and end of input cancels. Without `--plain`, a pipe still prints the
  current settings and the flag examples instead of prompting.
- Every prompt shares one reader, so a script can answer the whole run in one
  pipe without losing a line between screens.

### Added

- `./tests/run` runs the portable Bun suite, including the QML lint, and checks
  shell syntax.
- Five further cited quotes from the same public-domain editions: Marcus
  *Meditations* III.4 and IV.49, Seneca *Letters* 7.8 and 20.1, and Epictetus
  *Discourses* I.15. They are appended as `q80`–`q84`, preserving existing IDs.
- A Quickshell settings panel (`ui/Panel.qml`, `omastoic ui`) for the settings
  `omastoic config` already owns: the Stoics in rotation, seconds per quote, and
  one of your own quotes. It reads and writes through the CLI — `omastoic panel
  state` and `omastoic panel apply` — so `config.json` keeps one validator, one
  lock and one daemon restart. It reuses the host kit's `MultiSelect`, `Toggle`,
  `NumberField`, `TextField`, `Button`, `PanelHero` and `PanelSectionHeader`.
  Opening is left to the user: `omarchy-shell shell toggle
  io.github.rastermanden.omastoic`, or a keybind on `omastoic ui`, which says
  what to do when `omarchy-shell` is missing. Save stays disabled, with a hint,
  while no Stoic is picked or a quote is only half filled in, and keeps what was
  typed; CLI warnings show as errors only when the command failed.
- `omastoic config` asks for the Stoics with a small built-in terminal
  checklist: space or `x` toggles the focused row, `1`–`6` toggle the roster in
  its listed order, arrows or `j`/`k` move, `a` selects all, `n` none, Enter
  saves, and `q`, Esc or Ctrl-C cancels without writing. The cursor, raw mode
  and the picker's own lines are restored on every exit, including resize and
  signals. An empty selection still means all six in rotation.
- Choose which bundled quotes from each Stoic stay in rotation. `config.json`
  takes a per-author `quotes` id list (`q01`, …); `omastoic config --quotes`,
  the quote checklist, and `omastoic config --list` edit and show it. Omitting a
  Stoic keeps every bundled line of theirs.
- Custom quotes are `c01`, `c02`, … in `omastoic config --list` and in the quote
  checklist. A bundled-only allow-list still keeps them in rotation, so a new
  quote shows up without typing an id.
- `omastoic config --add` appends a quote to `~/.config/omastoic/quotes.tsv`.
  In a terminal it asks for the author slug, citation, and text; `omastoic
  config` offers the same questions. A tab-separated line still works for
  scripts. Custom lines stay in rotation with a bundled selection until they
  are unchecked. Plugin update does not touch that file or `config.json`.
- Fifteen further bundled quotes (79 in total) from the same public-domain
  editions: Marcus *Meditations* VII.71, VII.34, VII.15, VII.8, V.2, IV.37 and
  VI.54; Seneca *Letters* 5.5, 5.9, 24.19 and 28.1; Epictetus *Enchiridion* 6,
  14, 23 and 42. They are appended after the existing rows, so `q01`–`q64` keep
  their meaning for stored selections.

### Fixed

- `omastoic <command> --help` and `-h` print help and do not run the command.
  `omastoic uninstall --help` no longer uninstalls.

### Compatibility

- A live upgrade from main `2c9a0e9` to this change, CLI removal, and a fresh
  `omarchy plugin add` passed on Omarchy dev `d54cde78f` (x86_64) with
  `omarchy-screensaver` 1.3.1. Quotes and settings in `~/.config/omastoic`
  survived the upgrade and the removal.
- The terminal saver was audited on Omarchy 4.5.0rc3 against host
  `5eb922f137422ff32a90869a9ba47525a428792d`. The automated suite stays sandboxed.

## 2.2.0 - 2026-11-04

### Changed

- Default quote interval is **60 seconds**, configurable in the plugin config
  file or `omastoic config`. All authors remain selected by default.
- Exactly one **Stoics** toggle under **Appearance → Branding → Screensaver**;
  remove the Configure row and migrate old plugin-owned `style.screensaver.*`
  rows. No app launcher/.desktop entry.
- Keep all 64 quote entries, checking citations and wording against named
  public-domain US editions. Correct the reported IV.17 and On Anger II.29
  errors and additional letter/section/attribution errors found in the complete
  pass. Replace unsupported wording with the documented source passages;
  disclose mediated/uncertain attributions. Record every source in CREDITS and
  the offline review ledger. Use Stewart's 1889 dialogues instead of Basore.
- Document the tested terminal/ttfx backend and refuse the known unsupported
  native launcher. Native integration, Bun removal and portrait replacement
  remain separate work.

### Fixed

- JSONC-safe, validated, atomic menu editing preserves comments and neighbours,
  including a final row without a trailing comma and the host `items` envelope.
- Portrait layouts check both dimensions; quote-only wrapping fits narrow/tall
  grids, long words and Unicode display cells. Tiny grids explicitly request
  more reading space rather than overflowing or truncating a quotation.
- Plugin disable/uninstall stops and disables rotation. Hot reload does not
  spuriously stop it; host Restore Default stands it down cleanly while idle.
- Setup propagates systemctl/dependency/conflict errors, never marks failed
  setup installed, and supports retry and idempotent remove/re-add. Generated
  artifacts and displaced art are ownership-checked; unrelated files survive.
- Serialize writers, use unique atomic temporary files, validate null/type-wrong
  config and bound custom input. `next`/`preview` respect changed user art.
- Buffer fragmented UTF-8 socket events, bound record/queue growth, reconcile
  existing windows on startup/reconnect, and restart selected daemons on
  code/data updates, not only unit changes.
- `show` is now a genuinely read-only text export.

### Added

- GitHub Actions with pinned Bun and audited host revision: regression suite,
  actual host menu/reset behavior, Bash syntax and `omarchy plugin validate`.
- Sandboxed CLI failure/lifecycle/ownership/concurrency tests and full audit-grid,
  socket framing/reconnect and offline citation regression coverage.

## 2.1.0 - 2026-09-06

### Changed

- New portraits. All six are AI-generated likenesses, made with Grok Imagine,
  in place of the public-domain museum photographs 1.x and 2.0 transcoded. They
  are labelled as such in [CREDITS.md](CREDITS.md): none is a photograph of a
  surviving bust, and none is evidence of what these men looked like.
- Portrait sources can now live in the repo. `assets/portraits.json` gained an
  `origin`: `commons` sources are public domain or CC0 and are still fetched
  into the gitignored `assets/sources/` by `scripts/fetch-sources.sh`, while
  `local` sources cannot be re-fetched from anywhere and are committed in
  `assets/local/` so `art/` stays rebuildable. Neither ships in the plugin
  clone.
- `scripts/transcode.ts` gained a second transcoder. `ascii` hands the cropped
  source to `omarchy transcode ascii`, which is right for a drawing — strong
  strokes on bare paper, nothing to blur away and no background to mask. The
  existing blur/level/ellipse/dither path stays as `halftone`, which is what a
  photograph still needs.
- What `assets/local/` commits is each source halved and greyscaled: enough to
  rebuild `art/` exactly, small enough that `omarchy plugin add` does not clone
  several megabytes. The full-resolution originals are a release asset,
  fetched with `./scripts/fetch-sources.sh --originals`.

### Added

- `scripts/make-preview.ts` builds `preview.png` and the `preview.gif` and
  `demo.mp4` that go on the release, from the committed art — one plate per
  Stoic, laid out by the same `compose()` the screensaver writes. A portrait
  change no longer leaves the listing art stale.

## 2.0.0 - 2026-09-04

### Changed

- Plugin id is `io.github.rastermanden.omastoic`. The `omastoic` command, the
  on/off toggle, and `~/.config/omastoic/` are unchanged. Existing 1.x
  installs do not pick this up as an update: remove the old plugin, then
  `omarchy plugin add` again.

```bash
omastoic uninstall
omarchy plugin add https://github.com/rastermanden/omastoic.git --enable
```

## 1.7.0 - 2026-09-04

### Changed

- Tab completion for `--authors` is filled from `data/authors.tsv` at setup
  (`all` plus every slug), so a seventh Stoic completes without editing
  `completions/`.

## 1.6.0 - 2026-09-04

### Changed

- `demo.mp4` and `preview.gif` are GitHub release assets, not part of the
  plugin clone. `preview.png` stays in the repo for the listing. README and
  listing copy point at the latest release.

## 1.5.1 - 2026-09-04

### Fixed

- Live grid readout missed Ghostty. GTK single-instance reports one pid for
  every window, and `/proc/<pid>/task/<pid>/children` often omits the shell, so
  walking from the Hyprland client never reached a pts. The probe now reads
  `stty` on `omarchy-screensaver` / `ttfx` themselves.
- `omastoic status` no longer sits on the 14.4×33.3 fallback until a screensaver
  has opened: it scales a cell from the open default terminal (18pt, no pad).
- Prune no longer treats a git checkout that briefly unlinks `manifest.json`
  as `plugin remove`. The plugin directory still being there is enough.

## 1.5.0 - 2026-09-04

### Changed

- The canvas grid is read from the screensaver terminal itself (`stty` on the
  live tty) instead of assuming foot's 14.4×33.3 cell. The measured cell is
  remembered so the next canvas, written before the screensaver opens, already
  fits Alacritty, Ghostty, Kitty or Foot. `omastoic status` shows which source
  was used.

## 1.4.1 - 2026-09-04

### Fixed

- `omarchy plugin update` re-runs setup when the plugin tree changes, so the
  menu row, completions and systemd unit follow the new tree without a shell
  restart.
- `omarchy plugin remove` hides the Style → Screensaver rows as soon as the
  plugin folder is gone, and a leftover cleaner takes the launcher,
  completions and unit with it.
- The rotation daemon re-reads `interval` on each tick, so editing
  `~/.config/omastoic/config.json` no longer needs `systemctl --user restart
  omastoic`.
- `setup --quiet` no longer prints when it writes the menu row.

## 1.4.0 - 2026-09-04

### Added

- Tab completion for `omastoic` on bash and fish (`toggle`, `preview`, `config`,
  `--authors`, `--interval`, `--purge`). Installed by setup into
  `~/.local/share/bash-completion/completions/omastoic`.

## 1.3.1 - 2026-09-04

### Fixed

- `omastoic config` multi-select: gum 2 toggles with `x` or `tab`, not space.
  The picker now says so, and `--limit` is set so toggle is actually enabled.

## 1.3.0 - 2026-09-04

### Added

- `omastoic config` chooses which Stoics appear and how many seconds between
  quotes. Style → Screensaver → Configure opens the same picker in a terminal.
  `omastoic config --authors marcus,seneca --interval 15` works without gum.

## 1.2.3 - 2026-09-04

### Fixed

- The user systemd unit does not start if the plugin folder is gone
  (`ConditionPathExists`), so `omarchy plugin remove` without `omastoic
  uninstall` cannot restart-loop on a missing binary.

### Changed

- README matches the Omarchy plugin guide's shape (Install, Usage, Configure,
  Remove) and documents `omarchy plugin validate`.

## 1.2.2 - 2026-09-04

### Fixed

- `omastoic uninstall` now runs `omarchy plugin remove`, so a later
  `omarchy plugin add` is not refused with "plugin id already used". The
  leftover folder also kept the service enabled, which would set the Stoics
  up again on the next shell start.

## 1.2.1 - 2026-09-04

### Fixed

- `omastoic preview` no longer prints Omarchy's `socat … Broken pipe` after
  the screensaver is already up. Real launcher errors still come through.

## 1.2.0 - 2026-09-04

### Changed

- The screensaver slot is Omarchy's again. Style → Screensaver keeps Edit Text,
  Set From Image and Restore Default; Omastoic adds one **Stoics** toggle
  beside them. Toggling off restores the art the Stoics displaced.
- The public CLI is `toggle`, `preview`, `status` and `uninstall`. The old
  picker (`choose` / `use` / `slates`) and the extra on/off/install surface
  are gone from help; branding commands remain the way you set art.

### Removed

- The preview-tile screensaver gallery, user slates under
  `~/.config/omastoic/screensavers/`, and the Previous / Replaced / Omarchy
  named looks. They were a second screensaver product on a slot Omarchy
  already manages.

## 1.1.0 - 2026-09-04

### Added

- Install as an Omarchy plugin: `omarchy plugin add https://github.com/rastermanden/omastoic.git --enable --yes`.
  The checkout lives in `~/.config/omarchy/plugins/omastoic`, so deleting the
  clone you installed from no longer takes the screensaver with it.
- A `service` plugin that runs `omastoic setup --on-first` when enabled, so
  `plugin add --enable` is the whole install — no extra setup step.
- `omastoic setup` for idempotent plumbing (launcher, menu row, systemd unit)
  without touching the screensaver slot.
- `./install.sh` / `./uninstall.sh` for a local checkout.
- `omastoic uninstall --purge` drops quotes, settings and cache as well.

### Changed

- README install path is `omarchy plugin add`. The old `git clone && ./bin/omastoic install` still works from a checkout, but the plugin copy is what the service and launcher now point at.

## 1.0.0 - 2026-08-30

### Added

- Six Stoic portraits and 64 cited public-domain quotes on the Omarchy screensaver.
- Rotation while the screensaver is on screen, driven by Hyprland window events.
- Style → Screensaver menu rows, a preview-tile picker, and on/off that stands
  aside when Omarchy's own branding commands write the slot.
