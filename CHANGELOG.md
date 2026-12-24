# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.11.0] - 2026-12-24

### Added

- **tui:** Add a flat sidebar list

### Fixed

- **tui:** Never delete a sidebar session that is off screen
- **tui:** Keep the selected sidebar session on screen

## [2.10.0] - 2026-12-23

### Added

- **tui:** Open a session in a new workspace from any terminal

## [2.9.2] - 2026-12-22

### Fixed

- **tui:** Keep long-running sessions out of Needs input

## [2.9.1] - 2026-12-22

### Fixed

- **tui:** Keep the matched word visible in sidebar excerpts

## [2.9.0] - 2026-12-22

### Added

- **tui:** Search transcripts from the sidebar and home list

## [2.8.1] - 2026-12-22

### Fixed

- **tui:** Show messages in the picker footer on short terminals
- **picker:** Open the chosen session when Enter follows typing

## [2.8.0] - 2026-12-22

### Added

- **sessions:** Rename and archive sessions from the pickers

## [2.7.0] - 2026-12-22

### Added

- **cli:** Add sesh search for scripts and shells

## [2.6.1] - 2026-12-22

### Fixed

- **picker:** Keep every key typed during reloads and show sessions at once

## [2.6.0] - 2026-12-21

### Added

- **picker:** Open transcript previews at the matching text

## [2.5.2] - 2026-12-21

### Fixed

- **picker:** Match home paths in dir filters and show date filter values

## [2.5.1] - 2026-12-21

### Fixed

- Read assistant replies from OpenCode's session_part table

## [2.5.0] - 2026-12-21

### Added

- **picker:** Add structured search filters

## [2.4.6] - 2026-12-21

### Changed

- **picker:** Speed up selective searches and reduce idle database scans
- **picker:** Speed up transcript indexing on cold refresh
- **picker:** Reuse unchanged snapshots and batch extraction writes

## [2.4.5] - 2026-12-20

### Fixed

- Protect active sessions during prune and report search and refresh failures

## [2.4.4] - 2026-11-29

### Fixed

- **tui:** Capture typed text in session search on any layout (#71)

## [2.4.3] - 2026-11-29

### Fixed

- **tui:** Accept shifted keys in sidebar and home search (#70)

## [2.4.2] - 2026-11-23

### Fixed

- **deps:** Require OpenCode 2.4.0 for OpenTUI 0.9 (#66)
- **deps:** Support OpenTUI 0.9 (#65)

## [2.4.1] - 2026-11-08

### Fixed

- **tui:** Truncate picker titles by terminal cells (#56)

## [2.4.0] - 2026-11-07

### Added

- **tui:** Fit more picker rows, unify row actions, and label the cost digest

### Changed

- **tui:** Option-S / Option-R now pin the selected session / its directory in the picker (Ctrl-S / Ctrl-D still work); the Pinned filter moved from Option-S to Option-K
- **tui:** The panel now depends on `string-width`, installed automatically (the installer adds it to the config `package.json`)

## [2.3.8] - 2026-11-06

### Fixed

- **tui:** Preserve slash commands while hovering sidebar sessions (#52)

## [2.3.7] - 2026-11-06

### Fixed

- **tui:** Preserve dialog controls and readable rows on small terminals (#51)

## [2.3.6] - 2026-11-06

### Fixed

- **tui:** Keep narrow home rows readable while deleting, searching and pinning (#50)
- **tui:** Keep home rows single-spaced when few sessions match (#49)

## [2.3.5] - 2026-11-06

### Fixed

- **tui:** Show sessions running in other OpenCode processes as running (#47)

## [2.3.4] - 2026-11-06

### Changed

- **tui:** Memoize home list columns and drop the duplicate route check (#46)

### Fixed

- **tui:** Animate running home sessions with the sidebar spinner (#45)
- **tui:** Disambiguate home directory labels and brighten the search label (#44)

## [2.3.3] - 2026-11-06

### Fixed

- **tui:** Release hover shortcuts when typing into the composer (#43)

## [2.3.2] - 2026-11-06

### Fixed

- **tui:** Keep a two-column gap between home list columns (#42)

## [2.3.1] - 2026-11-06

### Fixed

- **tui:** Restore the search label in the home list header (#41)

## [2.3.0] - 2026-11-06

### Added

- **tui:** Show home sessions directly below the composer (#40)

## [2.2.0] - 2026-11-02

### Added

- **tui:** Add showHome option for picker-only mode (#39)

## [2.1.8] - 2026-11-02

### Changed

- **tui:** Prefilter needs-input candidates by in-flight session state (#38)

## [2.1.7] - 2026-11-02

### Changed

- **tui:** Reuse unchanged transcript text and bound index batches by bytes (#37)

### Fixed

- **tui:** Stop the DB worker and sidebar polls on plugin dispose (#36)

## [2.1.6] - 2026-11-02

### Changed

- **tui:** Extract transcript text in the DB worker (#35)

## [2.1.5] - 2026-11-02

### Fixed

- **tui:** Run needs-input SQLite reads in a worker (#34)

## [2.1.4] - 2026-11-02

### Fixed

- **tui:** Skip the needs-input query when no sidebar consumes it (#33)

## [2.1.3] - 2026-11-02

### Fixed

- **tui:** Prevent home sessions from overlapping the composer (#30)

## [2.1.2] - 2026-10-27

### Fixed

- **engines:** Require OpenCode >=2.2.0

## [2.1.1] - 2026-10-22

### Fixed

- Harden pruning, picker concurrency, and TUI lifecycle

## [2.1.0] - 2026-10-20

### Added

- **tui:** Configure sessions sidebar placement

## [2.0.4] - 2026-10-20

### Added

- **tui:** Make the sessions sidebar optional (#24)

## [2.0.3] - 2026-10-17

### Fixed

- **tui:** Support ctrl-n and ctrl-p in the session picker (#11)

## [2.0.2] - 2026-10-10

### Fixed

- **packaging:** Ship precompiled TUI panel for npm installs

## [2.0.1] - 2026-10-10

### Fixed

- **packaging:** Add root export for opencode plugin and broaden opentui peer range

## [2.0.0] - 2026-10-10

### Breaking changes

- Finish V2 session compatibility and prune semantics _(breaking)_

### Fixed

- **tui:** Align sidebar search with Sessions heading

## [1.1.0] - 2026-10-09

### Fixed

- Align database access, fork and writes with the OpenCode V2 CLI

## [1.0.8] - 2026-10-08

### Fixed

- **tui:** Keep sidebar context menu clickable and dismiss preview in one press

## [1.0.7] - 2026-10-08

### Fixed

- **tui:** Omit empty directory filter from session listing query

## [1.0.6] - 2026-10-08

### Fixed

- **tui:** Prevent undefined menuBox dereference during sidebar render

## [1.0.5] - 2026-10-08

### Fixed

- **packaging:** Declare TUI runtime peer dependencies

## [1.0.4] - 2026-10-08

### Fixed

- Restore V2 session store, dialog and fork compatibility

## [1.0.3] - 2026-10-08

### Fixed

- **tui:** Rebind sidebar pins to option keys to stop shadowing composer

## [1.0.2] - 2026-10-08

### Fixed

- **tui:** Release sidebar captures when focus returns to composer

## [1.0.1] - 2026-10-08

### Fixed

- **tui:** Bind delete to option+d, readable selected rows, keep scroll on delete

## [1.0.0] - 2026-10-07

### Breaking changes

- Migrate to OpenCode V2 plugin API with full feature parity _(breaking)_

### Fixed

- **tui:** Adapt V2 theme colors for overlays and markdown previews
- **tui:** Center home recent sessions list horizontally

## [0.14.1] - 2026-10-01

### Fixed

- **tui:** Activate context menu on mouseUp to prevent preview dismissal

## [0.14.0] - 2026-09-30

### Added

- **release:** Generate changelogs from released commit ranges

## [0.13.0] - 2026-09-30

### Changed

- Right-clicking a session in the TUI sidebar opens a floating menu at the click
  with Open, Preview transcript, Open in new cmux workspace (inside cmux), Fork,
  Pin/Unpin and Delete (with confirmation). It stays inside the terminal, moves
  with ↑/↓/Enter, and closes on Esc or a click elsewhere. The home list and
  picker keep the direct cmux action.
## [0.12.0] - 2026-09-30

### Added

- Right-clicking a session in the TUI sidebar, home list or picker opens it in a
  new cmux workspace at its directory; outside cmux it shows a toast.

### Fixed

- Avoid creating `.bak` backup files on install
## [0.11.1] - 2026-09-25

### Fixed

- Confirming a session delete in the TUI picker no longer leaks `y` or `n` into
  the search input; `Enter` and a second `Ctrl-X` commit the armed delete, and
  session deletion is supported on the home screen.
## [0.11.0] - 2026-09-25

### Changed

- OpenCode TUI shortcuts use Option-O for the picker and Option-P for previews;
  Option-S filters pinned sessions, and the Option-W hint now says "input".
- The TUI picker groups sessions in collapsible directory trees, with the
  directory path on a separate heading and branch markers on session rows.
- Mouse-wheel scrolling follows OpenTUI's native per-event speed without moving
  the selection under a stationary pointer. The transcript preview now covers
  the entire picker, with arrow keys to switch sessions while it is open.
## [0.10.0] - 2026-09-25

### Changed

- The TUI session picker is taller (about three quarters of the screen) and
  stays vertically centred; hovering a row moves the selection.
- `ctrl+p` opens the transcript preview as a centred overlay on top of the
  picker that follows the hovered session and closes with Esc.
## [0.9.1] - 2026-09-25

### Changed

- Sidebar rows show state only in the marker column: a running agent animates
  a loading spinner; idle rows and their titles go back to neutral.
- Pin keybinds move from Option-S/Option-D to Ctrl-S/Ctrl-D in the terminal
  picker, the sidebar, and the picker dialog.
- The terminal picker hides child sessions (fork children, spawned subagents)
  like the panel does; `--archived` still opts them back in.
## [0.9.0] - 2026-09-24

### Added

- The TUI picker shows a highlighted excerpt for matching transcript text,
  offers composable project, needs-input and pinned-session filters, and keeps
  the query and filters when reopened during the same opencode run.
- `/sesh-needs` shows how long each session has waited, puts the longest-waiting
  first, and can open the next waiting session with `n`.
## [0.8.0] - 2026-09-24

### Changed

- Sidebar and picker sessions within each directory now sort by last update,
  newest first, even when a session is pinned. Sidebar titles and labels make
  waiting, running, and currently open idle sessions distinguishable at a glance.
## [0.7.3] - 2026-09-24

### Removed

- The cmux bridge, panel and CLI. Click-to-focus, the sidebar's workspace
  renaming, and the `sesh cmux-sync` command (with `bin/sesh-cmux-sync.sh`) are
  gone: cmux already tracks each surface's session and names workspaces, so sesh
  no longer shells out to the `cmux` CLI at all.
## [0.7.2] - 2026-09-24

### Fixed

- Switching to a session from the picker (`ctrl+o` / `/sesh`), the home
  "Recent sessions" list, or the needs-input picker now runs the cmux
  click-to-focus bridge: a session already live in another cmux workspace
  focuses that workspace instead of opening a duplicate here. Previously only
  sidebar rows did this.

### Changed

- Every open path shares one cmux-aware handler, and the cmux surface scan is
  cached briefly so the additional paths add no noticeable delay. Terminals
  outside cmux are unaffected — with no `CMUX_WORKSPACE_ID` no cmux call is
  made, now asserted by a test.
## [0.7.1] - 2026-09-24

### Fixed

- Workspace naming no longer pushes the `ghost-hidden` sentinel that the
  opencode-ghost plugin uses for its internal sessions. The placeholder check
  was also corrected, so `New session - …` titles are skipped as intended
  rather than slipping through.
## [0.7.0] - 2026-09-24

### Added

- The sidebar renames its cmux workspace to the current session title, so the
  workspace list matches the session. Pre-first-turn placeholder titles
  (`New session - …`) are never pushed.
- `sesh cmux-sync [--dry-run] [--json]` names every cmux workspace after the
  opencode session it is running, using cmux's own per-surface resume record.

### Changed

- Click-to-focus now reads cmux's per-surface resume record (`checkpoint_id`)
  instead of heartbeat files, so it also finds background agents and panes
  running an older panel, and has no files to sweep.

## [0.6.0] - 2026-09-24

### Added

- Clicking (or Enter on) a sidebar session now switches to the live cmux
  workspace already showing it, instead of opening a duplicate in the current
  pane. Panes advertise their open session (cmux-only, one heartbeat file per
  session, ~45 s TTL); outside cmux or with no live claimant, the click opens
  the session locally as before.

## [0.5.0] - 2026-09-24

### Added

- `/sesh-costs` opens the per-project cost digest inside the TUI (24h beside
  lifetime, same message-level sums as `sesh costs`).
- `/sesh-needs` opens the sessions waiting on you as an openable list (Enter
  opens, Esc closes). Both new slashes are read-only; prune and retitle stay
  CLI-only.

## [0.4.0] - 2026-09-24

### Added

- `sesh costs [--days N] [--json]` sums assistant-message cost per project, with
  a recent window beside the lifetime total, so a day's work reads as a
  per-project record.
- `sesh retitle [--dry-run] [--yes]` replaces auto-generated placeholder titles
  (`New session - …`) with the start of the session's first user message. Only
  placeholder titles are touched.
- `contrib/cmux/` documents driving sesh from cmux: command-palette entries,
  shortcuts, resuming a session in its own workspace, and a global "resume from
  anywhere" hotkey. The glue is caller-side; sesh stays terminal-agnostic.

### Changed

- Search now weights results: a title match outranks a transcript-only match and
  the current project rises while a query is active. Pins still win outright,
  and the idle list keeps pure pin+recency ordering.
## [0.3.0] - 2026-09-24

### Added

- Needs-input triage: sessions with unanswered agent questions or runs stuck
  mid-tool pin a **Needs input** group above the sidebar directories (count in
  the heading), and `sesh --needs-input [--json]` lists the same set in the
  terminal. Detection reads the opencode store directly, so it works for every
  session, not just ones owned by the current server.
- `sesh prune [--older-than 30d] [--dry-run] [--yes] [--delete]` archives stale
  sessions so the list stays triageable. Pinned sessions, sessions waiting on
  you, fork children and already-archived sessions are never touched;
  archiving is reversible, `--delete` hard-deletes through the opencode CLI,
  and non-TTY runs need `--yes`.
## [0.2.1] - 2026-09-24

### Changed

- The TUI sidebar's Sessions section now lists every session and fills the
  available sidebar height: the fixed 15-row cap is gone, with overflow
  scrolling inside the section.

### Added

- Pin sessions with Option-S or directories with Option-D in both pickers. Pins live
  in a shared XDG data file, appear with a star, and sort ahead of recent
  sessions in the terminal picker, TUI picker, sidebar and home list.

### Fixed

- The sidebar delete confirm no longer disarms when the pointer leaves the
  armed row: the second Ctrl+X (or `y`) commits the visibly armed row wherever
  the pointer is, so deleting works while hovering the sidebar edges.

- Session previews now use Ctrl-P rather than Space in the terminal picker,
  sidebar and home list, so typing cannot accidentally open a preview.
- Hovering a sidebar session while keyboard navigation is active now moves the
  selection to that row, so Option-S/Option-D pin the row under the pointer rather
  than the previously selected (often currently open) session.
- The TUI sidebar's Sessions section now has a working show/hide control,
  separate from clicking the heading to activate keyboard navigation.
- Transcript previews pass OpenTUI's tree-sitter client to the markdown
  renderer, restoring themed Markdown and fenced-code highlighting.
- Preview Markdown now uses the active theme's semantic accents for headings,
  emphasis, code and list markers when the default Markdown colors read like
  body text.

### Changed

- Pin shortcuts are labeled Option-S/Option-D (the macOS key) in both pickers
  and the docs. The terminal picker still binds fzf's `alt-s`/`alt-d`, which is
  fzf's name for Option and unchanged.
- The TUI picker now shows transcript search matches as indexing progresses,
  identifies transcript-only hits, and distinguishes an in-progress search from
  a completed search with no results.
- Session previews identify the selected session and show loading feedback
  while it changes, instead of displaying another session's transcript.
- The TUI picker uses `Ctrl-P` for transcript preview; Space always enters a
  space in the search field, including at the start of a query.
- Sidebar and home searches direct users to the full picker for transcript
  search when no titles or directories match.
## [0.2.0] - 2026-09-21

### Added

- The picker header always names the effective scope, the session count and
  whether the index is fresh or stale (`sesh-list.sh --header`), so a `Ctrl-G`
  scope toggle or a degraded snapshot is no longer invisible.
- `sesh --print --json` emits `{"sessionId","cwd","fork"}` for scripting.
- Archived sessions are tagged `· archived` when included with `--archived`,
  replacing the agent-state colours that could never fire (opencode exposes no
  live agent state, so every row rendered grey either way).
- The TUI picker takes `Ctrl-X` (delete), `Ctrl-F` (fork) and `Ctrl-G` (scope to
  the selected session's project), so both UIs now agree on the same keys.
- The TUI sidebar is capped at the 15 most recent sessions with
  `… N more · ctrl+o for all`, and clicking the **Sessions** heading drives it
  from the keyboard (`↑`/`↓`, Enter, Space, `Ctrl-X`, Esc).
- Empty stores, queries that match nothing, vanished selections and an
  unavailable session list now say so instead of rendering a blank screen.
- Session titles highlight the part of the row the search matched, and the
  sidebar search accepts uppercase and punctuation.

### Changed

- Deleting a session asks first. The picker prompts `[y/N]` before dispatching,
  the TUI arms on the first `Ctrl-X` and commits on a second `Ctrl-X` (or `y`;
  `n`, Esc or moving cancels), and `sesh-delete.sh` refuses a non-terminal stdin
  unless given `--yes` — a piped newline can no longer authorize an irreversible
  delete.
- Resuming no longer stalls silently while the picker waits for a fresh scan: it
  prints a progress line first, and `--print` lookups skip that poll entirely.
- Selecting a directory header or a notice row explains itself with a one-shot
  notice row instead of repainting the same list as if the key had been ignored.
- Reconciled README, AGENTS.md and SECURITY.md with current behavior: the
  terminal UI is described as the full set of scripts (including the refresh
  worker and shortcut help), the extraction cache key documents the latest part
  timestamp, the PTY picker suite (`npm run test:picker`) is listed, and the
  npm distribution and supported-version policy are stated.
## [0.1.7] - 2026-09-13

### Fixed

- Sidebar and home session titles are capped to a consistent width so long
  names no longer run into the timestamp. Removed OpenTUI's `truncate` prop,
  which middle-truncated the already-shortened titles.
- The TUI picker no longer re-selects a session when the list scrolls under the
  cursor, and its preview keeps the current transcript visible while the next
  one loads instead of blanking on every cursor move.

### Changed

- Sidebar rows use muted `├`/`└` tree glyphs and directory headers get a blank
  line, so sessions are grouped clearly: a gap between directories, tight rows
  within one.
- `npm install` and upgrades refresh an already-installed TUI panel
  (`install.sh --sync-panel`), and `sesh --check` reports when the installed
  panel is out of date. Because opencode imports plugins once at startup,
  install now states that a full quit/reopen is required (a window reload reuses
  the running process).

## [0.1.6] - 2026-09-13

### Changed

- The TUI picker pages through the entire global session list instead of a
  fixed 500-session window, indexes transcript text for every session (not just
  the newest 150) in batches, bounds remote transcript fetching, and shows
  indexing progress/coverage in the search header.
- Transcript extraction reads parts in batches and assembles all records in a
  single `jq` pass. A 250-session cold index dropped from about 28 s to about
  7 s locally (warm ~0.3 s).

### Added

- TUI data-layer contract tests (pagination, full index coverage, bounded
  concurrency, progress, and the truncated cap), run on Node 24 in CI.

## [0.1.5] - 2026-09-13

### Fixed

- Transcript indexing no longer puts the whole conversation on the command line,
  so large sessions (over a megabyte of text) are indexed instead of silently
  dropped. A failed extraction now reports the snapshot as `stale` and retries
  on the next refresh rather than certifying an incomplete index as fresh.
- Transcript preview renders text parts even when newer tool parts outnumber
  them, and a long message no longer blanks the preview when the output pipe
  closes early.
- Warm extraction caches are invalidated on any part change (text or timestamp),
  not only when the session timestamp or part count moves.
- The installer refuses to replace a symlinked `sesh` launcher that is not a
  sesh install, and uninstall leaves foreign launcher symlinks untouched.

### Security

- Session ids are validated with the anchored `^ses_[A-Za-z0-9]+$` pattern at
  the preview and deletion boundaries before any SQL, and the local SQLite store
  is opened read-only.

### Added

- Regression coverage for large transcripts, part-only cache invalidation,
  preview text/tool ordering and long previews, malformed session ids, empty
  stores, and installer launcher ownership.

## [0.1.4] - 2026-09-13

### Fixed

- The picker keeps the selected session across automatic refreshes and no
  longer retargets Enter, Ctrl-F, or Ctrl-X when the selected session
  disappears (`--track`/`--id-nth` plus a non-actionable placeholder row).
- Ctrl-F now forks: fzf's `--print-query`/`--expect` output (query, key, row)
  was parsed as key, query, row, so forking resumed the original session.
- Require fzf >= 0.73 in the launcher, installer, README, and AGENTS — the
  `every()` refresh event the picker relies on was added in 0.73.
- Transcript extraction caches are written 0700/0600 regardless of the caller's
  umask, and existing caches are tightened on refresh.

### Changed

- The `sesh-list` agent tool queries the global session store, so it lists
  every project directory (roots, non-archived) instead of only the current
  project; directory filtering now happens before the limit.

### Added

- Real-fzf PTY regressions for selection tracking and fork parsing
  (`npm run test:picker`), an agent-tool contract/SQL suite, and fzf
  version-gate and cache-permission regressions.

## [0.1.3] - 2026-09-12

### Added

- npm distribution: `npm install -g opencode-sesh`, with `sesh install` /
  `sesh uninstall` wrappers and a tag-triggered publish workflow.

## [0.1.2] - 2026-09-12

### Fixed

- The home-screen recent-sessions list had no transcript preview binding, so
  pressing space while hovering a session typed into the prompt instead. It now
  opens the same preview as the sidebar.

## [0.1.1] - 2026-09-12

### Changed

- Transcript previews (terminal picker and TUI panel) now show the newest
  messages first instead of the oldest.

## [0.1.0] - 2026-09-12

### Added

- Fullscreen `fzf` terminal picker (`sesh`) listing every session across every
  project directory, grouped by directory and sorted by recency.
- Full-text search over session titles and text-only conversation parts, with a
  persistent, incrementally refreshed extraction cache.
- Transcript preview, rendered as Markdown via `glow` when available.
- Resume in place (`opencode --session <id>`) and fork (`--fork`) actions.
- Session deletion from the picker.
- `sesh-list` opencode tool so agents can list sessions across all directories.
- OpenTUI sidebar panel and `ctrl+o` / `/sesh` picker plugin, themed by the
  active opencode theme.
- `install.sh` / `--uninstall` installer that links the picker and merges the
  TUI plugin into the opencode config.
- Fixture-database regression suite, TypeScript typechecking, and ShellCheck in
  CI.

[2.11.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.10.0...v2.11.0
[2.10.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.9.2...v2.10.0
[2.9.2]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.9.1...v2.9.2
[2.9.1]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.9.0...v2.9.1
[2.9.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.8.1...v2.9.0
[2.8.1]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.8.0...v2.8.1
[2.8.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.7.0...v2.8.0
[2.7.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.6.1...v2.7.0
[2.6.1]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.6.0...v2.6.1
[2.6.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.5.2...v2.6.0
[2.5.2]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.5.1...v2.5.2
[2.5.1]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.5.0...v2.5.1
[2.5.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.4.6...v2.5.0
[2.4.6]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.4.5...v2.4.6
[2.4.5]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.4.4...v2.4.5
[2.4.4]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.4.3...v2.4.4
[2.4.3]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.4.2...v2.4.3
[2.4.2]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.4.1...v2.4.2
[2.4.1]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.4.0...v2.4.1
[2.4.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.3.8...v2.4.0
[2.3.8]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.3.7...v2.3.8
[2.3.7]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.3.6...v2.3.7
[2.3.6]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.3.5...v2.3.6
[2.3.5]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.3.4...v2.3.5
[2.3.4]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.3.3...v2.3.4
[2.3.3]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.3.2...v2.3.3
[2.3.2]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.3.1...v2.3.2
[2.3.1]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.3.0...v2.3.1
[2.3.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.1.8...v2.2.0
[2.1.8]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.1.7...v2.1.8
[2.1.7]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.1.6...v2.1.7
[2.1.6]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.1.5...v2.1.6
[2.1.5]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.1.4...v2.1.5
[2.1.4]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.1.3...v2.1.4
[2.1.3]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.1.2...v2.1.3
[2.1.2]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.1.1...v2.1.2
[2.1.1]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.1.0...v2.1.1
[2.1.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.0.4...v2.1.0
[2.0.4]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.0.3...v2.0.4
[2.0.3]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.0.2...v2.0.3
[2.0.2]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/ozandogrultan/opencode-sesh/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v1.1.0...v2.0.0
[1.1.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v1.0.8...v1.1.0
[1.0.8]: https://github.com/ozandogrultan/opencode-sesh/compare/v1.0.7...v1.0.8
[1.0.7]: https://github.com/ozandogrultan/opencode-sesh/compare/v1.0.6...v1.0.7
[1.0.6]: https://github.com/ozandogrultan/opencode-sesh/compare/v1.0.5...v1.0.6
[1.0.5]: https://github.com/ozandogrultan/opencode-sesh/compare/v1.0.4...v1.0.5
[1.0.4]: https://github.com/ozandogrultan/opencode-sesh/compare/v1.0.3...v1.0.4
[1.0.3]: https://github.com/ozandogrultan/opencode-sesh/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/ozandogrultan/opencode-sesh/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/ozandogrultan/opencode-sesh/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.14.1...v1.0.0
[0.14.1]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.11.1...v0.12.0
[0.11.1]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.9.1...v0.10.0
[0.9.1]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.7.3...v0.8.0
[0.7.3]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.7.2...v0.7.3
[0.7.2]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.1.7...v0.2.0
[0.1.7]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/ozandogrultan/opencode-sesh/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/ozandogrultan/opencode-sesh/releases/tag/v0.1.0
