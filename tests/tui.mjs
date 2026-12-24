#!/usr/bin/env node
// Contract regressions for the TUI data layer (tui-plugins/sesh-panel/tui.tsx): global
// session pagination, full transcript-index coverage, bounded remote
// concurrency, and progress reporting. The panel is TSX, so the pure data
// functions are extracted and evaluated with stubbed client/readFile.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import stringWidth from "string-width"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")

const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
for (const entry of Object.values(manifest.exports)) {
  const source = readFileSync(join(root, entry), "utf8")
  const imports = [...source.matchAll(/^import (?!type\b).* from "([^"]+)"/gm)].map((match) => match[1])
  const jsxSource = source.match(/@jsxImportSource (\S+)/)?.[1]
  if (jsxSource) imports.push(jsxSource)
  for (const specifier of imports) {
    if (specifier.startsWith("node:") || specifier.startsWith(".")) continue
    const name = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0]
    assert.ok(manifest.peerDependencies?.[name] || manifest.dependencies?.[name], `${entry}: runtime import ${name} must be declared`)
  }
}

let stripTypeScriptTypes
try {
  ;({ stripTypeScriptTypes } = await import("node:module"))
} catch {}
if (typeof stripTypeScriptTypes !== "function") {
  console.log("tui data-layer tests skipped: Node lacks module.stripTypeScriptTypes")
  process.exit(0)
}

function loadDataLayer(readExtraction = async () => { throw new Error("no local cache") }, runtime = {}) {
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  const start = source.indexOf("function shortDir")
  const end = source.indexOf("const TRANSCRIPT_PREVIEW_TURNS")
  assert.ok(start >= 0 && end > start, "could not locate the TUI data layer; update this test")
  const js = stripTypeScriptTypes(source.slice(start, end))
  const factory = new Function(
    "readFile",
    "process",
    "setTimeout",
    "setInterval", "clearInterval", "POLL_MS", "existsSync", "spawnSync", "spawn", "stringWidth",
    `${js}
    return { fetchEntries, buildSearchIndex, buildSearchIndexRemote, createSessionPoll, resolveDbPath, openInWorkspace, workspaceCommand, copyResumeCommand, errorReason, withReason, fitDir, contextMenuWindow, SESSION_PAGE_LIMIT, SESSION_MAX, REMOTE_CONCURRENCY, TRANSCRIPT_BATCH, newestFirst, sidebarMarker, parseSearchQuery, titleHighlightQuery, dirMatches, cutoffLabel, previewFromMatch, queryTranscriptMessages, transcriptMatchExcerpt, filterPickerEntries, queryWaitingDetails, createDbClient, DB_WORKER_SOURCE, costRowsQuery, contextMenuItems, contextMenuBox, createContextMenu, TRANSCRIPT_BATCH_BYTES, transcriptCache, clearTranscriptCache, homeDirLabels, queryRunningIds, createRunningState, isWorkingHere }`,
  )
  return factory(
    readExtraction,
    { env: { HOME: "/nonexistent", SESH_CACHE_DIR: "/nonexistent/cache", ...runtime.env } },
    setTimeout,
    runtime.setInterval ?? setInterval, runtime.clearInterval ?? clearInterval, 15_000,
    runtime.existsSync ?? (() => false), runtime.spawnSync ?? (() => ({ status: 1 })),
    runtime.spawn ?? (() => { throw new Error("unexpected spawn") }),
    stringWidth,
  )
}

function loadPinnedSort() {
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  const start = source.indexOf("function pinnedFirst")
  const end = source.indexOf("// Sessions panel", start)
  assert.ok(start >= 0 && end > start, "could not locate TUI pin sorting")
  return new Function(`${stripTypeScriptTypes(source.slice(start, end))}; return pinnedFirst`)()
}

function loadAdapter(ctx) {
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  const start = source.indexOf("function createApi")
  const end = source.indexOf("export default Plugin.define", start)
  return new Function("createSignal", "runWithOwner", "createRoot", "hostOwner", `${stripTypeScriptTypes(source.slice(start, end))}; return createApi`)(
    (initial) => { let value = initial; return [() => value, (next) => { value = next }] },
    (_owner, fn) => fn(),
    (fn) => fn(() => {}),
    null,
  )(ctx)
}

{
  let closed
  let cleanup = 0
  let forkInput
  const requests = []
  const api = loadAdapter({
    ui: { dialog: {
      show(_render, onClose) { closed?.(); closed = onClose },
      clear() { const callback = closed; closed = undefined; callback?.() },
    } },
    client: { session: {
      async fork(input) { forkInput = input; return { id: "ses_fork" } },
      async list(input) {
        requests.push(input)
        return { data: [{ id: input.cursor ? "ses_b" : "ses_a", time: { updated: 10 } }], cursor: { next: input.cursor ? undefined : "opaque-next" } }
      },
    } },
  })
  assert.deepEqual(await api.client.session.fork({ sessionID: "ses_original", directory: "/a" }), { data: { id: "ses_fork" } })
  assert.deepEqual(forkInput, { sessionID: "ses_original" })
  api.ui.dialog.replace(() => undefined, () => cleanup++)
  const replacedClose = closed
  api.ui.dialog.replace(() => undefined, () => cleanup++)
  assert.equal(cleanup, 1)
  assert.equal(api.ui.dialog.open, true)
  replacedClose()
  assert.equal(cleanup, 1)
  assert.equal(api.ui.dialog.open, true)
  closed()
  closed()
  assert.equal(cleanup, 2)
  assert.equal(api.ui.dialog.open, false)
  api.ui.dialog.clear()
  assert.equal(cleanup, 2)
  assert.equal(api.ui.dialog.open, false)
  const first = await api.client.experimental.session.list({ limit: 200 })
  const second = await api.client.experimental.session.list({ limit: 200, cursor: first.cursor.next })
  assert.equal(second.data[0].id, "ses_b")
  assert.deepEqual(requests, [{ parentID: null, order: "desc", limit: 200, cursor: undefined }, { parentID: null, order: "desc", limit: 200, cursor: "opaque-next" }])
}

{
  const requests = []
  const layers = []
  const slots = []
  const toasts = []
  const api = loadAdapter({
    keymap: { layer(factory) { layers.push(factory()) } },
    ui: { slot(slot) { slots.push(slot) }, toast: { show(toast) { toasts.push(toast) } } },
    client: { message: { async list(input) {
      requests.push(input)
      const page = input.cursor ? 1 : 0
      return {
        data: input.order === "desc" ? [
          { id: "new", type: "user", text: "latest turn" },
          { id: "older", type: "assistant", content: [{ type: "text", text: "older turn" }] },
        ] : Array.from({ length: 100 }, (_, i) => ({
          id: `${page}-${i}`, type: "assistant", content: [
            { type: "text", text: `text ${page}-${i}` },
            { type: "reasoning", text: "private reasoning" },
            { type: "tool", text: "private tool" },
          ],
        })),
        cursor: { next: page ? undefined : "messages-next" },
      }
    } } },
  })
  const indexed = await api.client.session.messages({ sessionID: "ses_large" })
  assert.equal(indexed.data.length, 200)
  assert.equal(indexed.data[199].parts[0].text, "text 1-99")
  assert.ok(indexed.data.every((m) => !m.parts[0].text.includes("private")))
  assert.equal(requests[1].cursor, "messages-next")
  const preview = await api.client.session.messages({ sessionID: "ses_large", preview: true })
  assert.deepEqual(preview.data.map((m) => m.id), ["older", "new"])
  assert.equal(requests.length, 3)
  assert.equal(requests[2].order, "desc")
  api.keymap.registerLayer({ mode: "modal", bindings: [{ key: "escape", cmd() {} }] })
  api.keymap.registerLayer({ bindings: [{ key: "alt+o", cmd() {} }] })
  assert.deepEqual(layers.map((l) => l.mode), ["modal", "base"])
  assert.ok(layers.every((l) => l.commands.every((c) => c.id === undefined)))
  api.slots.register({ slots: { sidebar_content() {} } })
  assert.equal(slots[0].append, "sidebar.content")
  api.slots.register({ slots: { home_bottom() {} } })
  assert.equal(slots.length, 2)
  api.ui.toast({ title: "Costs", message: "Loaded" })
  api.ui.toast({ message: "Loaded" })
  assert.deepEqual(toasts.map((t) => t.title), ["Costs", "Sessions"])
}

{
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  for (const start of ["disposePreviewKeys = api.keymap.registerLayer", "disposeConfirm = api.keymap.registerLayer", "const disposeKeys = api.keymap.registerLayer", "const disposeNav = api.keymap.registerLayer"]) {
    for (const match of source.matchAll(new RegExp(start.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))) {
      assert.match(source.slice(match.index, match.index + 90), /mode: "modal"/)
    }
  }
  assert.match(source, /void openPicker\(true\)/)
  assert.match(source, /void openCosts\(true\)/)
  assert.match(source, /void openNeeds\(true\)/)
  assert.match(source, /if \(!command && api.renderer.currentFocusedEditor === null\) return/)
}

// Plugin disposal releases every slot registration so mounted components stop polling.
{
  const disposed = []
  const api = loadAdapter({ ui: { slot(slot) { const key = slot.append ?? slot.prepend; return () => disposed.push(key) } } })
  api.slots.register({ slots: { sidebar_content() {}, home_bottom() {} } })
  assert.deepEqual(disposed, [])
  api.dispose()
  assert.deepEqual(disposed, ["sidebar.content", "prompt.footer"])
  api.dispose()
  assert.equal(disposed.length, 2, "dispose is idempotent")
}

// Hiding the home list must not register its component; with the sidebar also
// hidden only the picker and commands remain (picker-only mode).
{
  for (const [options, expected] of [
    [{ showHome: true }, ["sidebar.content", "prompt.footer"]],
    [{ showHome: false }, ["sidebar.content"]],
    [{ showHome: false, showSidebar: false }, []],
  ]) {
    const slots = []
    const layers = []
    const api = loadAdapter({
      options,
      ui: { slot(slot) { slots.push(slot) } },
      keymap: { layer(factory) { layers.push(factory()) } },
    })
    api.slots.register({ slots: { sidebar_content() {}, home_bottom() { throw new Error("home must not mount during registration") } } })
    assert.deepEqual(slots.map((slot) => slot.append ?? slot.prepend), expected)
    api.command.register(() => [{ title: "Sessions", value: "sesh", slash: { name: "sesh" }, onSelect() {} }])
    api.keymap.registerLayer({ bindings: [{ key: "alt+o", cmd() {} }] })
    assert.equal(layers[0].commands[0].slash.name, "sesh")
    assert.equal(layers[1].commands[0].bind, "alt+o")
  }
}

// Hiding the session sidebar must not register its component (and therefore
// its polling or keyboard captures), or disable the home list and commands.
{
  for (const [options, visible, placement] of [
    [undefined, true, "append"],
    [{}, true, "append"],
    [{ showSidebar: true }, true, "append"],
    [{ showSidebar: false }, false, "append"],
    [{ sidebarPlacement: "append" }, true, "append"],
    [{ sidebarPlacement: "prepend" }, true, "prepend"],
    [{ showSidebar: false, sidebarPlacement: "append" }, false, "append"],
    [{ showSidebar: false, sidebarPlacement: "prepend" }, false, "prepend"],
    [{ sidebarPlacement: "invalid" }, true, "append"],
  ]) {
    const slots = []
    const layers = []
    const api = loadAdapter({
      options,
      ui: { slot(slot) { slots.push(slot) } },
      keymap: { layer(factory) { layers.push(factory()) } },
    })
    const sidebar = () => { throw new Error("sidebar must not mount during registration") }
    const home = () => {}
    api.slots.register({ slots: { sidebar_content: sidebar, home_bottom: home } })
    assert.deepEqual(slots.map((slot) => slot.append ?? slot.prepend), visible ? ["sidebar.content", "prompt.footer"] : ["prompt.footer"])
    assert.equal(slots.at(-1).append, "prompt.footer")
    assert.equal(slots.at(-1).render, home)
    if (visible) {
      assert.equal(slots[0][placement], "sidebar.content")
      assert.equal(slots[0][placement === "append" ? "prepend" : "append"], undefined)
      assert.equal(slots[0].render, sidebar)
    }

    api.command.register(() => [
      { title: "Sessions", value: "sesh", slash: { name: "sesh" }, onSelect() {} },
      { title: "Costs", value: "sesh-costs", slash: { name: "sesh-costs" }, onSelect() {} },
      { title: "Needs input", value: "sesh-needs", slash: { name: "sesh-needs" }, onSelect() {} },
    ])
    api.keymap.registerLayer({ bindings: [{ key: "alt+o", cmd() {} }] })
    assert.deepEqual(layers[0].commands.map((command) => command.slash.name), ["sesh", "sesh-costs", "sesh-needs"])
    assert.equal(layers[1].commands[0].bind, "alt+o")
  }
}

// Custom session lists must offer the same Ctrl-P/Ctrl-N navigation as OpenCode's
// native dialogs without removing arrows or capturing keys outside the modal.
{
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  for (const [name, markerText, endText] of [
    ["picker", 'desc: "Toggle project scope"', "const cleanup ="],
    ["needs-input dialog", 'desc: "Open next waiting session"', "const home ="],
  ]) {
    const marker = source.indexOf(markerText)
    const start = source.lastIndexOf("const disposeNav = api.keymap.registerLayer", marker)
    const end = source.indexOf(endText, start)
    assert.ok(marker >= 0 && start >= 0 && end > marker, `could not locate ${name} navigation bindings`)
    let layer
    const moves = []
    new Function("api", "moveCursor", "togglePreview", "handleEscape", "pinSelectedSession", "pinSelectedDirectory", source.slice(start, end))(
      { keymap: { registerLayer(value) { layer = value; return () => {} } } },
      (delta) => moves.push(delta),
      () => {},
      () => {},
      () => {},
      () => {},
    )
    assert.equal(layer.mode, "modal")
    for (const [key, delta] of [["up", -1], ["ctrl+p", -1], ["down", 1], ["ctrl+n", 1]]) {
      const binding = layer.bindings.find((binding) => binding.key === key)
      assert.ok(binding, `${name} must bind ${key}`)
      assert.equal(binding.preventDefault, true, `${key} must be consumed by the modal`)
      binding.cmd()
      assert.equal(moves.at(-1), delta, `${key} must move in the expected direction`)
    }
    assert.deepEqual(moves, [-1, -1, 1, 1])
  }
}

{
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  const start = source.indexOf("const rootMouseHandlers")
  const end = source.indexOf("type Entry =", start)
  const createMouse = new Function(`${stripTypeScriptTypes(source.slice(start, end))}; return { ensureRootMouse, subscribe: (fn) => rootMouseHandlers.add(fn), dispose: () => removeRootMouse?.() }`)
  let native = 0
  let first = 0
  let second = 0
  let installs = 0
  let down
  const mouseRoot = { _mouseListeners: { down() { native++ } }, set onMouseDown(handler) { down = handler; installs++ } }
  const old = createMouse()
  old.ensureRootMouse({ root: mouseRoot })
  old.subscribe(() => first++)
  down({})
  old.dispose()
  const current = createMouse()
  current.ensureRootMouse({ root: mouseRoot })
  current.subscribe(() => second++)
  down({})
  assert.deepEqual([native, first, second, installs], [2, 1, 1, 1])
  current.dispose()
}

{
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  const start = source.indexOf("function adaptTheme")
  const end = source.indexOf("function createApi", start)
  assert.ok(start >= 0 && end > start, "could not locate V2 theme adapter")
  const rgba = (r, g, b, a = 1) => ({ r, g, b, a })
  const adapt = new Function("RGBA", `${stripTypeScriptTypes(source.slice(start, end))}; return adaptTheme`)({ fromValues: rgba })
  for (const value of [0.1, 0.9]) {
    const text = rgba(value, value, value)
    const accent = rgba(0.2, 0.7, 0.8)
    const string = rgba(0.3, 0.8, 0.2)
    const theme = {
      text: { base: text, muted: text, action: { secondary: { base: text } }, feedback: Object.fromEntries(["error", "warning", "success", "info"].map((key) => [key, { base: accent }])) },
      background: { base: rgba(0, 0, 0, 0), raised: { base: rgba(value, value, value, 0), high: rgba(value, value, value, 0.5) } },
      border: { base: text },
      hue: { accent: { 200: accent } },
      syntax: Object.fromEntries(["comment", "keyword", "function", "variable", "string", "number", "type", "operator", "punctuation"].map((key) => [key, key === "string" ? string : accent])),
      markdown: { link: accent, linkText: accent, blockQuote: accent },
    }
    const mapped = adapt(theme)
    assert.equal(mapped.backgroundPanel.a, 1)
    assert.equal(mapped.backgroundElement.a, 1)
    assert.equal(mapped.backgroundPanel.r, value)
    assert.equal(theme.background.base.a, 0)
    assert.equal(theme.background.raised.base.a, 0)
    assert.equal(mapped.text, text)
    assert.equal(mapped.accent, accent)
    assert.equal(mapped.syntaxString, string)
    assert.notEqual(mapped.syntaxString, mapped.text)
    assert.ok(Object.values(mapped).every((color) => color !== undefined))
  }
}

function loadPickerWindow() {
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  const start = source.indexOf("type PickerRow =")
  const end = source.indexOf("// Forks `entry` and opens the fork", start)
  assert.ok(start >= 0 && end > start, "could not locate picker viewport logic")
  const truncate = (text, width) => (text.length <= width ? text : text.slice(0, width - 1) + "…")
  return new Function("truncate", `${stripTypeScriptTypes(source.slice(start, end))}; return { pickerWindow, pickerLastStart, pickerHintLines, pickerPlaceholder }`)(truncate)
}

// A wheel step moves a stable window through a directory tree; sticky headings,
// group spacing and excerpts must fit the line budget without dropping rows.
{
  const { pickerWindow, pickerLastStart, pickerHintLines, pickerPlaceholder } = loadPickerWindow()
  for (let width = 10; width <= 110; width++) assert.ok(pickerPlaceholder(width).length <= width, `placeholder fits ${width}`)
  assert.ok(pickerPlaceholder(108).includes("is:pinned"))
  assert.ok(pickerPlaceholder(50).endsWith("before:"), "60-column terminals still list every filter")
  assert.equal(pickerPlaceholder(34), "Search title, transcript")
  // Short terminals: one hint line, and a heading costs one line, not two.
  assert.equal(pickerHintLines(34, 14).length, 1)
  assert.equal(pickerHintLines(72, 24).length, 1)
  assert.ok(pickerHintLines(34, 14)[0].length <= 34)
  assert.ok(pickerHintLines(100, 40).length >= 2, "tall terminals keep the full hint")
  const a = { kind: "group", dir: "/a", label: "a", count: 3, pinned: false }
  const b = { kind: "group", dir: "/b", label: "b", count: 1, pinned: false }
  const item = (id, last = false) => ({ kind: "item", entry: { id }, last })
  const rows = [a, item("a1"), item("a2"), item("a3", true), b, item("b1", true)]
  const names = (window) => window.map((row) => row.kind === "group" ? `${row.dir}${row.continued ? "+" : ""}` : row.entry.id)
  assert.deepEqual(names(pickerWindow(rows, 0, 5, () => false)), ["/a", "a1", "a2", "a3"])
  assert.deepEqual(names(pickerWindow(rows, 2, 5, () => false)), ["/a+", "a2", "a3", "/b"])
  assert.deepEqual(names(pickerWindow(rows, 2, 5, (entry) => entry.id === "a2")), ["/a+", "a2", "a3"])
  assert.equal(pickerLastStart(rows, 5, () => false), 3)
  assert.deepEqual(names(pickerWindow(rows, 3, 5, () => false)), ["/a+", "a3", "/b", "b1"])
  assert.deepEqual(names(pickerWindow(rows, 0, 5, () => false, 1)), ["/a", "a1", "a2", "a3", "/b"])
  assert.equal(pickerLastStart(rows, 5, () => false, 1), 2)
}

const { homeDirLabels, queryRunningIds, createRunningState, isWorkingHere, fetchEntries, buildSearchIndex, SESSION_PAGE_LIMIT, SESSION_MAX, REMOTE_CONCURRENCY, newestFirst, sidebarMarker, transcriptMatchExcerpt, filterPickerEntries, queryWaitingDetails, createDbClient, DB_WORKER_SOURCE, costRowsQuery, contextMenuItems, contextMenuBox, contextMenuWindow, createContextMenu } =
  loadDataLayer()

// Fake worker that runs DB_WORKER_SOURCE against node:sqlite, with the same
// message protocol and handler properties a Bun Worker exposes.
function fakeWorkerFactory(sqlite, log = {}) {
  return () => {
    const worker = { terminated: false }
    log.created = (log.created ?? 0) + 1
    log.workers = [...(log.workers ?? []), worker]
    const inside = { postMessage: (message) => queueMicrotask(() => worker.onmessage?.({ data: message })) }
    const loadSqlite = async () => ({ Database: class { query(sql) { return { all: (...args) => sqlite.prepare(sql).all(...args).map((row) => ({ ...row })) } } } })
    new Function("self", "loadSqlite", DB_WORKER_SOURCE)(inside, loadSqlite)
    worker.postMessage = (message) => { if (!worker.terminated && !log.hang) queueMicrotask(() => inside.onmessage({ data: message })) }
    worker.terminate = () => { worker.terminated = true }
    return worker
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

{
  const sessions = sessionsFor(401).map((s) => ({ ...s, time: { updated: 42 } }))
  const { entries, truncated } = await fetchEntries(makeApi(sessions))
  assert.equal(entries.length, 401)
  assert.equal(new Set(entries.map((e) => e.id)).size, 401)
  assert.equal(truncated, false)
}

// The sidebar lists every session without a row cap: all filtered entries
// reach the tree, and overflow scrolls inside the stretched scrollbox.
{
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  assert.doesNotMatch(source, /slice\(0, SIDEBAR_LIMIT\)/)
  assert.doesNotMatch(source, /sidebarRowBudget/)
  assert.match(source, /const shownEntries = createMemo\(\(\) => filteredEntries\(\)\)/)
}

// The delete confirm targets the armed row wherever the pointer is: leaving
// the armed row (edge-hover flicker) must not disarm the pending delete.
{
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  assert.doesNotMatch(source, /pending !== hovered\(\)/)
  assert.match(source, /const confirmArmed = /)
  assert.match(source, /if \(pendingDelete\(\)\) return\s+menu\.close\(\)\s+setQuery\(value\)/)
}

// Slash subcommands exist as separate registrations (the command API never
// passes arguments), each read-only: costs renders a digest, needs opens the
// waiting set. Destructive actions stay CLI-only.
{
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  assert.match(source, /slash: \{ name: "sesh-costs" \}/)
  assert.match(source, /slash: \{ name: "sesh-needs" \}/)
  assert.match(source, /const openCosts = /)
  assert.match(source, /const openNeeds = /)
  assert.match(source, /=== 1 \? "needs" : "need"\} input/, "the sidebar count pluralises: 1 needs input, N need input")
  assert.match(source, /if \(menuState\(\) \|\| confirmArmed\(\)\) return\s+choose\(\)/, "the search input must not submit while the menu is open")
  assert.match(source, /transcripts indexed/)
  assert.doesNotMatch(source, /`transcripts \$\{/, "the status line reads N transcripts indexed")
  assert.doesNotMatch(source, /time unknown/)
  assert.match(source, /waiting \(start unknown\)/)
  assert.match(source, /right-click menu/)
}

// The sidebar surfaces needs-input triage: a virtual group above the
// directory groups, fed by the shared NEEDS_INPUT_SQL heuristic.
{
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  assert.match(source, /__needs_input__/)
  assert.match(source, /NEEDS_INPUT_SQL/)
  assert.match(source, /need input/)
}

// Live status decides sessions this process ran until the DB agrees they are
// idle; the polled DB set covers sessions running in other processes.
{
  const live = new Map()
  let polled = new Set(["ses_other", "ses_mine"])
  const isRunning = createRunningState((id) => live.get(id), () => polled)
  assert.equal(isRunning("ses_other"), true, "another process's run shows from the DB")
  assert.equal(isRunning("ses_none"), false)
  live.set("ses_mine", "running")
  assert.equal(isRunning("ses_mine"), true)
  live.set("ses_mine", "idle")
  assert.equal(isRunning("ses_mine"), false, "a local finish wins over a stale DB poll")
  polled = new Set(["ses_other"])
  assert.equal(isRunning("ses_mine"), false)
  polled = new Set(["ses_other", "ses_mine"])
  assert.equal(isRunning("ses_mine"), true, "resumed elsewhere after the DB saw it idle")
  live.set("ses_err", "busy")
  const throwing = createRunningState(() => { throw new Error("no store") }, () => new Set(["ses_x"]))
  assert.equal(throwing("ses_x"), true)
  assert.equal(throwing("ses_y"), false)
}

// Both lists read the polled running set through createRunningState.
{
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  assert.equal(source.match(/setPolledRunning\(snapshot\.running \?\? new Set\(\)\)/g)?.length, 2)
  assert.equal(source.match(/createRunningState\(\(id\) => props\.api\.state\.session\.status\(id\), polledRunning\)/g)?.length, 2)
}

// The needs-input query costs worker CPU on every poll, so only the sidebar
// (which renders the result) subscribes with `waiting`; the home list must not.
{
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  assert.equal(source.match(/props\.poll\(/g)?.length, 2)
  assert.equal(source.match(/\{ waiting: true \}/g)?.length, 1)
  const start = source.indexOf("function SidebarSessions(")
  const sidebar = source.slice(start, source.indexOf("\nfunction ", start + 1))
  assert.match(sidebar, /setWaiting\(snapshot\.waiting\)[\s\S]*\}, \{ waiting: true \}\)/)
}

// Space must remain available to both search boxes and the main prompt even
// when a session row is hovered or selected in the sidebar.
{
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  const previewKeys = [...source.matchAll(/key: "([^"]+)",\s*desc: "Preview session transcript"/g)]
  assert.equal(previewKeys.length, 3, "expected hover and sidebar navigation preview bindings")
  assert.ok(previewKeys.every((match) => match[1] === "alt+p"), "Sidebar preview uses Alt/Option-P without stealing Space")
  assert.doesNotMatch(source, /key: "space"/, "no keymap layer may bind Space; search types it through captureSearchInput")
  assert.match(source, /function captureSearchInput\(/)
}

// Home still floats pinned sessions. Within sidebar/picker directory groups,
// updated time wins even over an older pinned session.
{
  const entries = [
    { id: "ses_recent", dir: "/other", updated: 300 },
    { id: "ses_directory", dir: "/pinned", updated: 200 },
    { id: "ses_old", dir: "/other", updated: 100 },
  ]
  const sorted = loadPinnedSort()(entries, { sessions: ["ses_old"], directories: ["/pinned"] })
  assert.deepEqual(sorted.map((entry) => entry.id), ["ses_old", "ses_directory", "ses_recent"])
  assert.equal(sorted[0], entries[2], "sorting must not replace session records")
  const inDirectory = newestFirst(sorted.filter((entry) => entry.dir === "/other"))
  assert.deepEqual(inDirectory.map((entry) => entry.id), ["ses_recent", "ses_old"])
  assert.deepEqual(sorted.map((entry) => entry.id), ["ses_old", "ses_directory", "ses_recent"], "group sorting must not mutate the pinned list")
}

// Sidebar markers: a working agent spins (even when it is the open session),
// the open session keeps its own dot and every other idle row stays neutral.
{
  {
    const labels = homeDirLabels(["/w/a/app", "/w/b/app", "/w/Projects", "/w/Projects", "/h", "/h/x"], "/h")
    assert.equal(labels.get("/w/a/app"), "a/app", "clashing last segments show their parent")
    assert.equal(labels.get("/w/b/app"), "b/app")
    assert.equal(labels.get("/w/Projects"), "Projects", "one directory on several rows stays short")
    assert.equal(labels.get("/h"), "~")
    assert.equal(labels.get("/h/x"), "x")
  }
  assert.equal(sidebarMarker(false, "running"), "running")
  assert.equal(sidebarMarker(false, "busy"), "running")
  assert.equal(sidebarMarker(false, "retry"), "running")
  assert.equal(sidebarMarker(true, "running"), "running")
  assert.equal(sidebarMarker(true, "busy"), "running")
  assert.equal(sidebarMarker(true, "idle"), "current")
  assert.equal(sidebarMarker(false, "idle"), "idle")
  assert.equal(sidebarMarker(false, undefined), "idle")
}

function sessionsFor(count, { spread = 1_000_000 } = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: `ses_${String(i).padStart(5, "0")}`,
    title: `Session ${i}`,
    directory: `/dir/${i % 7}`,
    projectID: undefined,
    parentID: undefined,
    time: { updated: spread - i },
  }))
}

function makeApi(sessions, { latency = 0 } = {}) {
  const calls = { list: [], messages: 0, inFlight: 0, maxInFlight: 0 }
  return {
    calls,
    client: {
      project: { list: async () => ({ data: [] }) },
      experimental: {
        session: {
          list: async ({ limit, cursor }) => {
            calls.list.push({ limit, cursor })
            const start = cursor === undefined ? 0 : Number(cursor)
            return { data: sessions.slice(start, start + limit), cursor: { next: start + limit < sessions.length ? String(start + limit) : undefined } }
          },
        },
      },
      session: {
        messages: async ({ sessionID }) => {
          calls.messages += 1
          calls.inFlight += 1
          calls.maxInFlight = Math.max(calls.maxInFlight, calls.inFlight)
          if (latency) await delay(latency)
          calls.inFlight -= 1
          return { data: [{ parts: [{ type: "text", text: `needle ${sessionID}` }] }] }
        },
      },
    },
  }
}

// Paginates past the old fixed 500-row window and keeps the tail.
{
  const api = makeApi(sessionsFor(501))
  const { entries, truncated } = await fetchEntries(api)
  assert.equal(entries.length, 501)
  assert.equal(truncated, false)
  assert.equal(api.calls.list.length, 3, "expected three pages")
  assert.equal(api.calls.list[0].limit, SESSION_PAGE_LIMIT)
  assert.equal(api.calls.list[0].cursor, undefined)
  assert.equal(api.calls.list[1].cursor, String(SESSION_PAGE_LIMIT))
  assert.equal(api.calls.list[2].cursor, String(2 * SESSION_PAGE_LIMIT))
  assert.ok(entries.some((entry) => entry.id === "ses_00500"), "the 501st session must survive")
}

// Indexes transcripts beyond the old 150-session window.
{
  const api = makeApi(sessionsFor(200))
  const progress = []
  const snapshots = []
  const index = await buildSearchIndex(api, (await fetchEntries(api)).entries, (p, current) => {
    progress.push(p)
    snapshots.push(new Map(current))
  })
  for (const id of ["ses_00150", "ses_00199"]) {
    assert.ok(index.has(id), `${id} must be indexed`)
    assert.match(index.get(id), new RegExp(`needle ${id}`))
  }
  assert.equal(progress.at(-1).complete, true)
  assert.equal(progress.at(-1).indexed, progress.at(-1).total)
  assert.equal(progress.at(-1).total, 200)
  assert.ok(progress.some((p) => p.indexed > 0 && !p.complete), "publish partial transcript coverage")
  assert.ok(snapshots.some((snapshot) => snapshot.get("ses_00000")?.includes("needle ses_00000")))
  assert.ok(!snapshots[0].get("ses_00000")?.includes("needle"), "initial snapshot contains metadata only")
}

// Picker excerpts come only from text parts, never a repeated cached title or
// unrelated metadata. Filters compose rather than discarding transcript hits.
{
  const entry = { id: "ses_excerpt", title: "Title Only", dir: "/project", group: "project", updated: 1 }
  const cached = loadDataLayer(async () => JSON.stringify({
    cacheSchema: 4, cacheSession: "ses_excerpt", cacheUpdated: 1, title: "Title Only", fulltextLower: "title only A genuine transcript mention of widgets here",
  }))
  const index = await cached.buildSearchIndex(
    { client: { session: { messages: async () => { throw new Error("cache was ignored") } } } }, [entry],
  )
  assert.equal(cached.transcriptMatchExcerpt(index.get(entry.id), entry, "title only"), undefined)
  assert.match(cached.transcriptMatchExcerpt(index.get(entry.id), entry, "widgets"), /widgets/)
  assert.equal(transcriptMatchExcerpt("title only /project tool secret", entry, "absent"), undefined)
  const remote = await buildSearchIndex({ client: { session: { messages: async () => ({ data: [{ parts: [
    { type: "tool", text: "SECRET_TOOL" }, { type: "reasoning", text: "SECRET_REASONING" },
    { type: "text", text: "Visible transcript match" },
  ] }] }) } } }, [entry])
  assert.match(transcriptMatchExcerpt(remote.get(entry.id), entry, "visible"), /Visible/)
  assert.equal(transcriptMatchExcerpt(remote.get(entry.id), entry, "SECRET_TOOL"), undefined)
  assert.equal(transcriptMatchExcerpt(remote.get(entry.id), entry, "SECRET_REASONING"), undefined)
  const other = { ...entry, id: "ses_other", group: "elsewhere", title: "Other" }
  const filters = { query: "widgets", scope: "project", waitingOnly: true, pinnedOnly: true }
  assert.deepEqual(filterPickerEntries([entry, other], filters, index, new Set([entry.id]), [entry.id]), [entry])
  assert.deepEqual(filterPickerEntries([entry, other], filters, index, new Set(), [entry.id]), [])
  assert.deepEqual(filterPickerEntries([entry, other], filters, index, new Set([entry.id]), []), [])
}

// Remote fallback: extraction caches are trusted only when schema, session id
// and update time match the live entry; failed reads never count as indexed.
{
  const entry = { id: "ses_fresh", title: "Fresh", dir: "/p", group: "p", updated: 500 }
  const record = (over) => JSON.stringify({ cacheSchema: 4, cacheSession: entry.id, cacheUpdated: 500, title: "Fresh", fulltextLower: "fresh cachedtext", ...over })
  const live = (text) => ({ client: { session: { messages: async () => ({ data: [{ parts: [{ type: "text", text }] }] }) } } })
  const run = async (raw, api, query = async () => { throw new Error("no local") }) => {
    const progress = []
    const index = await loadDataLayer(async () => raw).buildSearchIndex(api, [entry], (p) => progress.push({ ...p }), undefined, query, new Map())
    return { index, last: progress.at(-1) }
  }
  const nolive = { client: { session: { messages: async () => { throw new Error("cache was ignored") } } } }
  assert.match((await run(record(), nolive)).index.get(entry.id), /cachedtext/, "valid cache is reused")
  for (const [label, over] of [["stale", { cacheUpdated: 499 }], ["wrong schema", { cacheSchema: 2 }], ["wrong session", { cacheSession: "ses_other" }], ["missing metadata", { cacheSchema: undefined }], ["missing text", { fulltextLower: undefined }]]) {
    const { index } = await run(record(over), live("Livetext"))
    assert.match(index.get(entry.id), /Livetext/, label + " cache must fall back to live messages")
    assert.ok(!index.get(entry.id).includes("cachedtext"), label + " cache text must not be indexed")
  }
  const signatureOnly = async (sql) => {
    if (sql.includes("octet_length")) return [{ sid: entry.id, n: 2, m: 501, bytes: 42 }]
    throw new Error("local extraction failed")
  }
  for (const fields of [{ cacheParts: 1, cacheMax: 501 }, { cacheParts: 2, cacheMax: 499 }]) {
    const result = await run(record(fields), live("Livetext"), signatureOnly)
    assert.match(result.index.get(entry.id), /Livetext/, "message changes invalidate a cache even when session time is unchanged")
  }
  const failing = { client: { session: { messages: async () => { throw new Error("boom") } } } }
  assert.equal((await run(record({ cacheUpdated: 1 }), failing)).last.indexed, 0, "thrown read is not indexed")
  const errored = { client: { session: { messages: async () => ({ error: { message: "nope" } }) } } }
  assert.equal((await run("not json", errored)).last.indexed, 0, "error result is not indexed")
  const invalid = { client: { session: { messages: async () => ({ data: "garbage" }) } } }
  assert.equal((await run("not json", invalid)).last.indexed, 0, "invalid data is not indexed")
  const malformed = { client: { session: { messages: async () => ({ data: [{}] }) } } }
  assert.equal((await run("not json", malformed)).last.indexed, 0, "missing message parts are not indexed")
  const empty = await run("not json", { client: { session: { messages: async () => ({ data: [] }) } } })
  assert.equal(empty.last.indexed, 1, "successful empty read is indexed")
}

// Triage timestamps come from the oldest unresolved question/running tool,
// not the last update of a session or a question already answered by a user.
{
  const sqlite = new DatabaseSync(":memory:")
  try {
    sqlite.exec(`CREATE TABLE session_v2 (id TEXT, time_archived INTEGER, parent_id TEXT, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER, time_suspended INTEGER);
      CREATE TABLE session_message (id INTEGER PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);`)
    const addSession = sqlite.prepare("INSERT INTO session_v2 VALUES (?, 0, NULL, ?, ?, NULL, ?)")
    const addChildSession = sqlite.prepare("INSERT INTO session_v2 VALUES (?, 0, ?, ?, 1, NULL, 1)")
    const addMessage = sqlite.prepare("INSERT INTO session_message (session_id, seq, type, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)")
    const now = Date.now()
    for (const id of ["ses_question", "ses_stuck", "ses_answered", "ses_fresh", "ses_stuck_active", "ses_stuck_parent"]) {
      addSession.run(id, now, 1, 1)
    }
    addSession.run("ses_idlequestion", now, 5, null)
    addSession.run("ses_idlestuck", now, 5, null)
    addChildSession.run("ses_stuck_child", "ses_stuck_parent", now)
    const question = (created) => JSON.stringify({
      content: [{ type: "tool", name: "question", state: { status: "running" }, time: { created } }]
    })
    const running = (created) => JSON.stringify({
      content: [{ type: "tool", name: "shell", state: { status: "running" }, time: { created } }]
    })
    const msg = (session, seq, type, created, data) => addMessage.run(session, seq, type, created, created, data)
    msg("ses_question", 1, "assistant", now - 3_600_000, question(now - 3_600_000))
    msg("ses_question", 2, "assistant", now - 1_800_000, question(now - 1_800_000))
    msg("ses_stuck", 1, "assistant", now - 7_200_000, running(now - 7_200_000))
    msg("ses_answered", 1, "assistant", now - 8_000_000, question(now - 8_000_000))
    msg("ses_answered", 2, "user", now - 100_000, JSON.stringify({}))
    msg("ses_fresh", 1, "assistant", now - 1_000, running(now - 1_000))
    msg("ses_stuck_active", 1, "assistant", now - 7_200_000, running(now - 7_200_000))
    msg("ses_stuck_active", 2, "user", now - 200_000, JSON.stringify({}))
    msg("ses_stuck_parent", 1, "assistant", now - 7_200_000, running(now - 7_200_000))
    msg("ses_stuck_child", 1, "user", now - 200_000, JSON.stringify({}))
    sqlite.prepare("INSERT INTO session_v2 VALUES (?, ?, NULL, ?, 1, NULL, 1)").run("ses_archived", now, now)
    sqlite.prepare("UPDATE session_v2 SET time_idle = 9 WHERE id = ?").run("ses_idlequestion")
    sqlite.prepare("UPDATE session_v2 SET time_idle = 9 WHERE id = ?").run("ses_idlestuck")
    msg("ses_idlequestion", 1, "assistant", now - 3_600_000, question(now - 3_600_000))
    msg("ses_idlestuck", 1, "assistant", now - 7_200_000, running(now - 7_200_000))
    msg("ses_archived", 1, "assistant", now - 3_600_000, question(now - 3_600_000))
    addChildSession.run("ses_subagent_question", "ses_fresh", now)
    msg("ses_subagent_question", 1, "assistant", now - 3_600_000, question(now - 3_600_000))
    const client = createDbClient(fakeWorkerFactory(sqlite))
    const details = await queryWaitingDetails(client.run)
    client.close()
    assert.equal(details.has("ses_idlequestion"), false)
    assert.equal(details.has("ses_idlestuck"), false)
    assert.equal(details.get("ses_question")?.reason, "question")
    assert.equal(details.get("ses_question")?.since, now - 3_600_000)
    assert.equal(details.get("ses_stuck")?.reason, "stuck")
    assert.equal(details.get("ses_stuck")?.since, now - 7_200_000)
    assert.equal(details.has("ses_answered"), false)
    assert.equal(details.has("ses_fresh"), false)
    assert.equal(details.has("ses_stuck_active"), false)
    assert.equal(details.has("ses_stuck_parent"), false)
    assert.equal(details.has("ses_archived"), false)
    assert.equal(details.has("ses_subagent_question"), false)

    // A long quiet tool call in a run the host reports as working is not
    // waiting; questions, and runs blocked on a permission or form, still are.
    {
      const pending = { permission: {}, form: {} }
      const statuses = { ses_stuck: "running", ses_question: "running" }
      const store = (kind) => ({ sync: async () => {}, list: (id) => pending[kind][id] })
      const session = {
        status: (id) => statuses[id] ?? "idle",
        family: (id) => (id === "ses_stuck" ? [id, "ses_stuckchild"] : [id]),
        permission: store("permission"),
        form: store("form"),
      }
      const liveClient = createDbClient(fakeWorkerFactory(sqlite))
      const waitingNow = () => queryWaitingDetails(liveClient.run, (id) => isWorkingHere(session, id))
      let found = await waitingNow()
      assert.equal(found.has("ses_stuck"), false, "a working run is not stuck")
      assert.equal(found.get("ses_question")?.reason, "question", "a running session's question still waits")
      pending.permission.ses_stuck = [{ id: "per_1" }]
      assert.equal((await waitingNow()).get("ses_stuck")?.reason, "stuck", "a pending permission waits")
      pending.permission = { ses_stuckchild: [{ id: "per_2" }] }
      assert.ok((await waitingNow()).has("ses_stuck"), "a subagent's pending permission waits")
      pending.permission = {}
      pending.form.ses_stuck = [{ id: "frm_1" }]
      assert.ok((await waitingNow()).has("ses_stuck"), "a pending form waits")
      pending.form = {}
      session.permission.sync = async () => { throw new Error("offline") }
      assert.ok((await waitingNow()).has("ses_stuck"), "an unknown permission state keeps the row")
      session.permission.sync = async () => {}
      statuses.ses_stuck = "idle"
      assert.ok((await waitingNow()).has("ses_stuck"), "a run the host does not own keeps the DB verdict")
      liveClient.close()
    }

    // Running = root turn in flight with activity in it or a child within
    // STUCK_AFTER_MS; quiet in-flight sessions are left to needs-input.
    // (IDs must pass SESSION_ID_PATTERN, so these sessions avoid inner underscores.)
    addSession.run("ses_runrecent", now, 1, 1)
    msg("ses_runrecent", 1, "user", now - 200_000, JSON.stringify({}))
    addSession.run("ses_runchild", now, 1, 1)
    addChildSession.run("ses_runchildsub", "ses_runchild", now)
    msg("ses_runchildsub", 1, "assistant", now - 60_000, JSON.stringify({}))
    addSession.run("ses_runquiet", now, 1, 1)
    msg("ses_runquiet", 1, "assistant", now - 3_600_000, running(now - 3_600_000))
    addSession.run("ses_runstarted", now, now, null)
    addSession.run("ses_runidle", now, 5, null)
    sqlite.prepare("UPDATE session_v2 SET time_idle = 9 WHERE id = ?").run("ses_runidle")
    msg("ses_runidle", 1, "user", now - 1_000, JSON.stringify({}))
    const runningClient = createDbClient(fakeWorkerFactory(sqlite))
    const runningIds = await queryRunningIds(runningClient.run)
    runningClient.close()
    for (const id of ["ses_runrecent", "ses_runchild", "ses_runstarted"]) assert.ok(runningIds.has(id), `${id} is running`)
    for (const id of ["ses_runquiet", "ses_runidle", "ses_runchildsub"]) assert.ok(!runningIds.has(id), `${id} is not running`)

    // Without the in-flight columns the query scans every assistant message.
    for (const column of ["time_busy", "time_idle", "time_suspended"]) sqlite.exec(`ALTER TABLE session_v2 DROP COLUMN ${column}`)
    const legacyClient = createDbClient(fakeWorkerFactory(sqlite))
    const legacy = await queryWaitingDetails(legacyClient.run)
    assert.equal((await queryRunningIds(legacyClient.run)).size, 0, "no in-flight columns: no polled running set")
    legacyClient.close()
    assert.equal(legacy.get("ses_question")?.reason, "question")
    assert.equal(legacy.get("ses_stuck")?.reason, "stuck")
    assert.equal(legacy.get("ses_idlequestion")?.reason, "question")
    assert.equal(legacy.get("ses_idlestuck")?.reason, "stuck")
    assert.equal(legacy.has("ses_answered"), false)

    // Tool parts stored in session_part give the same details.
    sqlite.exec(readFileSync(join(root, "tests/fixture-parts.sql"), "utf8"))
    const partsClient = createDbClient(fakeWorkerFactory(sqlite))
    assert.deepEqual(await queryWaitingDetails(partsClient.run), legacy)
    sqlite.exec("INSERT INTO session_part SELECT message_id, session_id, -1, 'tool', NULL, 1, 1, '{bad' FROM session_part LIMIT 1")
    assert.deepEqual(await queryWaitingDetails(partsClient.run), legacy, "a malformed part hides only itself")
    partsClient.close()
  } finally {
    sqlite.close()
  }
}

// createDbClient: round trip, errors, worker failure, timeout recovery, close.
{
  const sqlite = new DatabaseSync(":memory:")
  try {
    sqlite.exec("CREATE TABLE t (a INTEGER, b TEXT); INSERT INTO t VALUES (1, 'x'), (2, 'y');")
    const log = {}
    const client = createDbClient(fakeWorkerFactory(sqlite, log))
    assert.equal(log.created, undefined, "worker starts lazily")
    assert.deepEqual(await client.run("SELECT b FROM t WHERE a = ?", [2]), [{ b: "y" }])
    assert.deepEqual(await Promise.all([client.run("SELECT 1 AS n"), client.run("SELECT 2 AS n")]), [[{ n: 1 }], [{ n: 2 }]])
    assert.equal(log.created, 1, "one worker serves every request")
    await assert.rejects(client.run("SELECT * FROM missing"), /missing/)
    assert.deepEqual(await client.run("SELECT 3 AS n"), [{ n: 3 }], "query errors keep the worker")
    client.close()
    assert.equal(log.workers[0].terminated, true)
    await assert.rejects(client.run("SELECT 4 AS n"), /local store closed/)
    assert.equal(log.created, 1, "a closed client never starts another worker")
    client.close()
    await assert.rejects(client.run("SELECT 5 AS n"), /local store closed/)
    assert.equal(log.created, 1)

    const failing = createDbClient(() => { throw new Error("no worker") })
    await assert.rejects(failing.run("SELECT 1"), /no worker/)

    const hungLog = { hang: true }
    const hung = createDbClient(fakeWorkerFactory(sqlite, hungLog))
    const pendingA = hung.run("SELECT 1")
    const pendingB = hung.run("SELECT 2")
    hungLog.workers[0].onerror({ message: "boom", preventDefault() {} })
    await assert.rejects(pendingA, /boom/)
    await assert.rejects(pendingB, /boom/)
    assert.equal(hungLog.workers[0].terminated, true)
    hungLog.hang = false
    assert.deepEqual(await hung.run("SELECT 5 AS n"), [{ n: 5 }])
    assert.equal(hungLog.created, 2)
    hung.close()

    const slowLog = { hang: true }
    const slow = createDbClient(fakeWorkerFactory(sqlite, slowLog), 20)
    const keepAlive = setInterval(() => {}, 5) // the client's timer is unref'd
    await assert.rejects(slow.run("SELECT 1"), /timed out/)
    clearInterval(keepAlive)
    assert.equal(slowLog.workers[0].terminated, true)
    slowLog.hang = false
    assert.deepEqual(await slow.run("SELECT 6 AS n"), [{ n: 6 }])
    assert.equal(slowLog.created, 2, "a timeout recreates the worker")
    slow.close()
  } finally {
    sqlite.close()
  }
}

{
  const db = new DatabaseSync(":memory:")
  try {
    db.exec(`CREATE TABLE session_v2 (id TEXT, directory TEXT);
      CREATE TABLE session_message (session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
      INSERT INTO session_v2 VALUES ('ses_new', '/project');
      INSERT INTO session_message VALUES ('ses_new', 'assistant', 2000, '{"cost":3}');`)
    const row = (legacy) => db.prepare(costRowsQuery(1000, legacy)).get()
    assert.equal(row(false).lifetime_cost, 3)
    db.exec(`CREATE TABLE session (id TEXT, directory TEXT);
      CREATE TABLE message (session_id TEXT, time_created INTEGER, data TEXT);
      INSERT INTO session VALUES ('ses_new', '/project'), ('ses_old', '/project');
      INSERT INTO message VALUES ('ses_old', 2000, '{"role":"assistant","cost":4}'),
        ('ses_old', 500, '{"role":"assistant","cost":6}'),
        ('ses_new', 2000, '{"role":"assistant","cost":100}'),
        ('ses_old', 2000, '{"role":"user","cost":100}');`)
    assert.equal(row(true).lifetime_cost, 13)
    assert.equal(row(true).window_cost, 7)
    assert.equal(row(true).sessions, 2)
  } finally {
    db.close()
  }
}

{
  const labels = (items) => items.map((item) => item.label)
  // A menu taller than its bounds scrolls so the selection is always shown.
  assert.deepEqual(contextMenuWindow(6, 0, 10), { start: 0, size: 6 })
  assert.deepEqual(contextMenuWindow(6, 3, 5, 0), { start: 0, size: 5 })
  assert.deepEqual(contextMenuWindow(6, 5, 5, 0), { start: 1, size: 5 })
  assert.deepEqual(contextMenuWindow(6, 0, 5, 1), { start: 0, size: 5 })
  for (const rows of [1, 2, 3, 5]) {
    for (let index = 0; index < 6; index++) {
      const { start, size } = contextMenuWindow(6, index, rows)
      assert.equal(size, Math.min(6, rows))
      assert.ok(index >= start && index < start + size, `index ${index} in ${rows} rows: ${start}+${size}`)
      assert.ok(start >= 0 && start + size <= 6)
    }
  }
  assert.deepEqual(labels(contextMenuItems(false, false)), ["Open", "Preview transcript", "Copy resume command", "Fork", "Rename", "Pin", "Archive", "Delete"])
  assert.deepEqual(labels(contextMenuItems(true, true)), [
    "Open", "Preview transcript", "Open in new workspace", "Fork", "Rename", "Unpin", "Archive", "Delete",
  ])

  const box = (x, y, width, height, cols = 80, rows = 24) => contextMenuBox({ x, y, width, height }, cols, rows)
  assert.deepEqual(box(10, 5, 20, 7), { left: 10, top: 6, width: 20, height: 7 })
  assert.deepEqual(box(70, 5, 20, 7), { left: 60, top: 6, width: 20, height: 7 })
  assert.deepEqual(box(10, 22, 20, 7), { left: 10, top: 15, width: 20, height: 7 })
  assert.deepEqual(box(0, 0, 200, 7), { left: 0, top: 1, width: 80, height: 7 })
  assert.deepEqual(box(3, 2, 20, 40), { left: 3, top: 0, width: 20, height: 24 })
  // Dialog bounds: the menu never leaves them, flipping above or shrinking to fit.
  const bounded = (x, y, width, height, bounds) => contextMenuBox({ x, y, width, height }, 80, 24, bounds)
  assert.deepEqual(bounded(10, 8, 20, 7, { top: 6, bottom: 14 }), { left: 10, top: 6, width: 20, height: 7 })
  assert.deepEqual(bounded(10, 6, 20, 7, { top: 6, bottom: 14 }), { left: 10, top: 7, width: 20, height: 7 })
  assert.deepEqual(bounded(10, 12, 20, 5, { top: 6, bottom: 14 }), { left: 10, top: 7, width: 20, height: 5 })
  assert.deepEqual(bounded(10, 7, 20, 9, { top: 6, bottom: 12 }), { left: 10, top: 6, width: 20, height: 6 })

  const entry = { id: "ses_menu", title: "Menu", dir: "/p", group: "p", updated: 1 }
  const harness = ({ pinned = false, workspace = false } = {}) => {
    const block = { on: false }
    const layers = new Set()
    const calls = []
    const states = []
    let registered = 0
    const actions = Object.fromEntries(
      ["open", "preview", "fork", "rename", "pin", "archive", "workspace", "copy", "delete"].map((name) => [name, (e) => calls.push([name, e.id])]),
    )
    const menu = createContextMenu({
      registerLayer: (layer) => {
        registered += 1
        layers.add(layer)
        return () => layers.delete(layer)
      },
      actions,
      pinned: () => pinned,
      workspace: () => workspace,
      blocked: () => block.on,
      onChange: (state) => states.push(state),
    })
    const press = (key) => {
      assert.equal(layers.size, 1, `keymap layer must be live to receive ${key}`)
      const [layer] = layers
      layer.bindings.find((binding) => binding.key === key).cmd()
    }
    return { menu, layers, calls, states, press, block, registered: () => registered }
  }

  {
    const h = harness()
    assert.equal(h.layers.size, 0, "no keymap layer before the menu opens")
    h.menu.open(entry, 12, 4)
    assert.equal(h.layers.size, 1)
    assert.deepEqual([h.menu.current().x, h.menu.current().y, h.menu.current().index], [12, 4, 0])
    h.press("down")
    h.press("down")
    assert.equal(h.menu.current().items[h.menu.current().index].id, "copy")
    h.press("up")
    assert.equal(h.menu.current().items[h.menu.current().index].id, "preview")
    h.press("up")
    h.press("up")
    assert.equal(h.menu.current().items[h.menu.current().index].id, "delete", "navigation wraps")
    h.press("down")
    h.press("down")
    h.press("enter")
    assert.deepEqual(h.calls, [["preview", "ses_menu"]])
    assert.equal(h.menu.current(), undefined)
    assert.equal(h.layers.size, 0, "activating an action releases the keymap layer")
    assert.equal(h.states.at(-1), undefined)
  }

  {
    const h = harness()
    h.menu.open(entry, 1, 1)
    h.press("escape")
    assert.equal(h.menu.current(), undefined)
    assert.equal(h.layers.size, 0)
    assert.deepEqual(h.calls, [])
    h.menu.close()
    h.menu.open(entry, 1, 1)
    h.menu.open(entry, 5, 5)
    assert.equal(h.layers.size, 1, "reopening never stacks keymap layers")
    assert.equal(h.registered(), 2)
    assert.deepEqual([h.menu.current().x, h.menu.current().y], [5, 5])
    h.menu.close()
    h.menu.close()
    assert.equal(h.layers.size, 0)
  }

  {
    const h = harness({ pinned: true, workspace: true })
    h.menu.open(entry, 1, 1)
    h.menu.select(2)
    assert.equal(h.menu.current().index, 2)
    h.menu.activate()
    h.menu.open(entry, 1, 1)
    h.menu.select(5)
    h.menu.activate()
    h.menu.open(entry, 1, 1)
    h.menu.activate(0)
    assert.deepEqual(h.calls, [["workspace", "ses_menu"], ["pin", "ses_menu"], ["open", "ses_menu"]])
    assert.equal(h.layers.size, 0)
  }

  {
    const h = harness()
    h.menu.open(entry, 1, 1)
    h.menu.click(0, 2)
    h.menu.click(0, 1)
    assert.deepEqual(h.calls, [], "only the left button activates an item")
    assert.ok(h.menu.current(), "ignored buttons leave the menu open")
    h.menu.click(1, 0)
    assert.deepEqual(h.calls, [["preview", "ses_menu"]])
    assert.equal(h.layers.size, 0)
    h.menu.open(entry, 1, 1)
    h.menu.click(0)
    assert.deepEqual(h.calls.at(-1), ["open", "ses_menu"])
  }

  {
    // A still pointer re-fires hover; republishing an identical selection
    // would needlessly republish menu state on every frame.
    const h = harness()
    h.menu.open(entry, 1, 1)
    const published = h.states.length
    h.menu.select(0)
    h.menu.select(0)
    assert.equal(h.states.length, published, "redundant hover must not republish")
    assert.equal(h.menu.current().index, 0)
    h.menu.select(2)
    assert.equal(h.states.length, published + 1, "genuine hover moves still publish")
    assert.equal(h.menu.current().index, 2)
    h.menu.select(2)
    assert.equal(h.states.length, published + 1)
  }

  {
    const h = harness()
    h.block.on = true
    h.menu.open(entry, 1, 1)
    assert.equal(h.menu.current(), undefined, "no menu while a dialog is open")
    assert.equal(h.layers.size, 0)
    h.block.on = false
    h.menu.open(entry, 1, 1)
    h.block.on = true
    const [layer] = h.layers
    layer.bindings.find((binding) => binding.key === "enter").cmd()
    assert.deepEqual(h.calls, [], "a blocked menu never runs an action")
    assert.equal(h.menu.current(), undefined)
    assert.equal(h.layers.size, 0, "a dialog opening releases the menu layer")
    h.block.on = false
    h.menu.open(entry, 1, 1)
    h.block.on = true
    ;[...h.layers][0].bindings.find((binding) => binding.key === "down").cmd()
    assert.equal(h.layers.size, 0)
  }

  {
    const h = harness()
    h.menu.open(entry, 1, 1)
    h.menu.select(7)
    h.menu.activate()
    assert.equal(h.menu.current().confirming, true)
    assert.deepEqual(h.calls, [], "delete waits for confirmation")
    assert.equal(h.layers.size, 1)
    h.press("enter")
    assert.deepEqual(h.calls, [], "the confirmation defaults to cancel")
    assert.equal(h.menu.current(), undefined)
    assert.equal(h.layers.size, 0)

    h.menu.open(entry, 1, 1)
    h.menu.select(7)
    h.menu.activate()
    h.press("escape")
    assert.deepEqual(h.calls, [])
    assert.equal(h.layers.size, 0)

    h.menu.open(entry, 1, 1)
    h.menu.select(7)
    h.menu.activate()
    h.press("up")
    h.press("enter")
    assert.deepEqual(h.calls, [["delete", "ses_menu"]])
    assert.equal(h.layers.size, 0)
  }
}

{
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  const sidebar = source.slice(source.indexOf("function SidebarSessions"), source.indexOf("function HomeSessions"))
  assert.ok(sidebar.length > 1000, "could not locate the sidebar component")
  const overlay = source.slice(source.indexOf("function ContextMenuOverlay"), source.indexOf("type PinProps ="))
  assert.ok(overlay.length > 500, "could not locate the shared context menu overlay")
  assert.match(sidebar, /const menuView = createMenuView\(props\.api, menuState\)/)
  assert.match(sidebar, /<ContextMenuOverlay api=\{props\.api\} menu=\{menu\} view=\{menuView\} \/>/)
  assert.match(sidebar, /fork: \(entry\) => void forkSession\(props\.api, entry\)/)
  assert.match(sidebar, /event\.button === RIGHT_BUTTON[\s\S]{0,120}menu\.open\(row\.entry, event\.x, event\.y\)/)
  assert.match(
    sidebar,
    /onMouseDown=\{\(event: \{ button\?: number; stopPropagation: \(\) => void \}\) => \{\s*event\.stopPropagation\(\)\s*if \(event\.button === RIGHT_BUTTON\) return\s*toggleGroup\(row\.dir\)/,
    "right-clicking a group header must not collapse the group",
  )
  assert.doesNotMatch(sidebar, /openInWorkspace\(props\.api, row\.entry\)/)
  assert.match(sidebar, /const onRootMouseDown = \(\) => \{\s+menu\.close\(\)/)
  assert.match(sidebar, /preview\.closeIfOpen\(\)/, "one outside press must close an open preview")
  assert.match(overlay, /<Portal\s+mount=/)
  assert.match(overlay, /<Portal[\s\S]*?<Show when=\{props\.view\(\)\}>[\s\S]*?<\/Show>\s*<\/Portal>/)
  assert.doesNotMatch(overlay, /<Show when=\{props\.view\(\)\} keyed>/, "hover must retain mouse targets")
  assert.doesNotMatch(overlay, /<Show when=\{props\.view\(\)\}>\s*<Portal/)
  assert.match(overlay, /process\.nextTick\(\(\) => container\?\.destroyRecursively\?\.\(\)\)/)
  assert.match(sidebar, /on\(routeKey, \(\) => menu\.close\(\), \{ defer: true \}\)/)
  assert.match(sidebar, /itemRows\(\)\.some\(\(entry\) => entry\.id === state\.entry\.id\)\) menu\.close\(\)/)
  assert.match(sidebar, /if \(props\.api\.ui\.dialog\.open \|\| props\.api\.mode\.current\(\) !== BASE_MODE\) \{\s*menu\.close\(\)/)
  assert.match(sidebar, /blocked: \(\) => props\.api\.ui\.dialog\.open \|\| props\.api\.mode\.current\(\) !== BASE_MODE/)
  assert.match(sidebar, /renderer\.on\("resize", closeMenu\)[\s\S]*renderer\.off\("resize", closeMenu\)/)
  assert.match(sidebar, /onMouseScroll=\{\(\) => menu\.close\(\)\}/)
  assert.match(overlay, /props\.menu\.click\(view\(\)\.start \+ shown\(\), event\.button\)/)
  assert.match(
    overlay,
    /onMouseUp=\{\(event: \{ button\?: number; stopPropagation: \(\) => void \}\) => \{\s*event\.stopPropagation\(\)\s*props\.menu\.click\(view\(\)\.start \+ shown\(\), event\.button\)/,
    "context menu items must activate on mouseUp so the trailing mouse release does not hit the dialog backdrop",
  )
  assert.doesNotMatch(overlay, /menu\.activate\(index\(\)\)/)
  assert.match(sidebar, /onCleanup\(\(\) => \{[\s\S]{0,120}menu\.close\(\)/)
  assert.match(
    sidebar,
    /releaseHoverOnTyping\(props\.api\.renderer, \(\) => setHovered\(undefined\)\)/,
    "composer typing must release sidebar hover shortcuts back to the composer",
  )
  const hover = sidebar.slice(sidebar.indexOf("const hoveredEntry"), sidebar.indexOf("// Keyboard navigation is opt-in"))
  assert.doesNotMatch(hover, /key: "\/"/, "hovering a sidebar row must not capture slash commands")
  assert.match(hover, /key: "alt\+d"/, "Option-D remains available while hovering a sidebar row")
  assert.match(sidebar, /onMouseMove=\{\(\) => \{\s*setHovered\(row\.entry\.id\)/)
}

// Transcript preview esc label allows closing on click
{
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  assert.match(source, /<text style=\{\{ fg: api\.theme\.current\.textMuted \}\} onMouseUp=\{close\}>esc<\/text>/)
}

// Remote transcript fetches run in a bounded pool, not all at once.
{
  const api = makeApi(sessionsFor(64), { latency: 2 })
  await buildSearchIndex(api, (await fetchEntries(api)).entries)
  assert.ok(api.calls.messages >= 64, "every session should be fetched")
  assert.ok(
    api.calls.maxInFlight <= REMOTE_CONCURRENCY,
    `concurrency ${api.calls.maxInFlight} exceeded ${REMOTE_CONCURRENCY}`,
  )
}

// The metadata walk stops at its cap and reports the result as truncated.
{
  const huge = sessionsFor(SESSION_MAX + 10_000, { spread: 10_000_000 })
  const api = makeApi(huge)
  const { entries, truncated } = await fetchEntries(api)
  assert.equal(entries.length, SESSION_MAX)
  assert.equal(truncated, true)
}

// Cancellation stops new pages/workers, including message pagination inside a
// single remote transcript. Search must still walk all pages while active.
{
  let active = true
  const requests = []
  const api = loadAdapter({ client: { message: { async list(input) {
    requests.push(input)
    active = false
    return { data: [{ id: "one", type: "user", text: "Original Case" }], cursor: { next: "next" } }
  } } } })
  await api.client.session.messages({ sessionID: "ses_cancel", active: () => active })
  assert.equal(requests.length, 1)

  active = true
  const sessions = makeApi(sessionsFor(401))
  const list = sessions.client.experimental.session.list
  sessions.client.experimental.session.list = async (input) => {
    const page = await list(input)
    active = false
    return page
  }
  await fetchEntries(sessions, () => active)
  assert.equal(sessions.calls.list.length, 1)

  active = true
  const entries = (await fetchEntries(makeApi(sessionsFor(64)))).entries
  let remoteCalls = 0
  const progress = []
  await buildSearchIndex({ client: { session: { async messages(input) {
    assert.equal(input.preview, undefined, "transcript search must not request a truncated preview")
    assert.equal(typeof input.active, "function")
    remoteCalls++
    active = false
    return { data: [] }
  } } } }, entries, (value) => progress.push(value), () => active)
  assert.equal(remoteCalls, 1, "cancelled workers must not claim more sessions")
  assert.ok(progress.every((value) => !value.complete))
  const cancelled = loadDataLayer(async () => { active = false; throw new Error("cache unavailable") })
  active = true
  await cancelled.buildSearchIndex({ client: { session: { messages() { throw new Error("must not request after cancellation") } } } }, entries, undefined, () => active)
}

// Original text survives both local extraction and remote indexing; matching
// remains case-insensitive and ignores metadata when selecting an excerpt.
{
  const data = loadDataLayer()
  const entry = { id: "ses_case", title: "Original Title", dir: "/Case", group: "Case" }
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec("CREATE TABLE session_message (session_id TEXT, seq INTEGER, type TEXT, data TEXT, time_updated INTEGER DEFAULT 0)")
  sqlite.prepare("INSERT INTO session_message (session_id, seq, type, data) VALUES (?, 1, 'user', ?)").run(entry.id, JSON.stringify({ text: "Read README.md and Use GitHub" }))
  const index = await data.buildSearchIndex({}, [entry], undefined, undefined, async (sql, params = []) => sqlite.prepare(sql).all(...params), new Map())
  sqlite.close()
  assert.match(data.transcriptMatchExcerpt(index.get(entry.id), entry, "readme"), /README\.md/)
  assert.deepEqual(data.filterPickerEntries([entry], { query: "GITHUB" }, index, new Set(), []), [entry])
  const toasts = []
  data.openInWorkspace({ ui: { toast: (value) => toasts.push(value) } }, { ...entry, id: "ses_bad;touch injected" })
  assert.equal(toasts[0].message, "Invalid session ID")
}

// Cost rows shorten leading segments first and never cut the last segment
// while room remains; an overlong last segment ends in an ellipsis.
{
  const { fitDir } = loadDataLayer()
  const home = "/Users/me"
  assert.equal(fitDir("/Users/me/work/app", home, 40), "~/work/app")
  assert.equal(fitDir("/srv/team/work/app", home, 40), "…/work/app")
  assert.equal(fitDir("/srv/team/work/app", home, 9), "…/app")
  assert.equal(fitDir("/srv/team/work/app", home, 4), "app")
  assert.equal(fitDir("/srv/team/work/application", home, 8), "applica…")
  assert.equal(fitDir("/srv/team/work/application", home, 13), "…/application")
  assert.equal(fitDir("/srv/team/work/application", home, 12), "application")
  assert.equal(fitDir("/Users/me", home, 20), "~")
  assert.equal(fitDir("", home, 20), "other")
  assert.equal(fitDir("/work/项目应用程序项目应用程序", home, 16), "项目应用程序项…")
  for (const last of ["项目应用程序项目应用程序", "e\u0301".repeat(12), "👩‍💻".repeat(8), "🇹🇷".repeat(8)]) {
    const segments = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(last)].map(({ segment }) => segment)
    const prefixes = new Set(segments.map((_, index) => segments.slice(0, index + 1).join("")))
    prefixes.add("")
    for (const width of [0, 1, 2, 3, 8, 16, 24]) {
      const fitted = fitDir(`/work/${last}`, home, width)
      assert.ok(stringWidth(fitted) <= width, `${JSON.stringify(fitted)} exceeds ${width} cells`)
      const tail = fitted.replace(/^.*\//, "").replace(/…$/, "")
      assert.ok(prefixes.has(tail), `${JSON.stringify(fitted)} splits a grapheme`)
    }
  }
  for (const width of [3, 6, 10, 17, 25]) {
    const fitted = fitDir("/srv/a-very-long-team-name/another-long-segment/final-segment-name", home, width)
    assert.ok(fitted.length <= width, `${width}: ${fitted}`)
  }
}

// The dialog z-index and host layout were verified against a specific OpenCode
// release. A newer pinned @opencode/* means they must be re-checked.
{
  const version = (text) => text.split(".").map(Number)
  const newer = (a, b) => version(a).some((part, i) => part !== version(b)[i] && part > version(b)[i] && version(a).slice(0, i).every((p, j) => p === version(b)[j]))
  const pinned = manifest.devDependencies["@opencode/plugin"]
  for (const file of ["tui-plugins/sesh-panel/tui.tsx", "tests/dialog-harness.mjs"]) {
    const recorded = readFileSync(join(root, file), "utf8").match(/OpenCode v(\d+\.\d+\.\d+)/)?.[1]
    assert.ok(recorded, `${file}: record the OpenCode version the dialog z-index was verified against ("OpenCode vX.Y.Z")`)
    assert.ok(
      !newer(pinned, recorded),
      `@opencode/plugin is pinned to ${pinned} but ${file} was verified against v${recorded}: re-check the dialog zIndex in packages/tui/src/ui/dialog.tsx, then update CONTEXT_MENU_Z_INDEX, DialogHost and the recorded version`,
    )
  }
}

// Failure toasts carry the cause when there is one and keep the plain text otherwise.
{
  const { withReason, errorReason } = loadDataLayer()
  assert.equal(withReason("Could not delete session", new Error("database is locked")), "Could not delete session: database is locked")
  assert.equal(withReason("Could not delete session", { data: { message: "not found" } }), "Could not delete session: not found")
  assert.equal(withReason("Could not delete session", { error: { message: "nested" } }), "Could not delete session: nested")
  assert.equal(withReason("Could not delete session", "plain\nmulti   line"), "Could not delete session: plain multi line")
  for (const empty of [undefined, null, {}, new Error(""), 42, { message: 7 }]) {
    assert.equal(withReason("Could not fork session", empty), "Could not fork session", String(empty))
  }
  assert.equal(withReason("Could not load sessions", "<html><body>502 Bad Gateway</body></html>"), "Could not load sessions")
  assert.equal(withReason("Could not load sessions", "<!DOCTYPE html><title>x</title>"), "Could not load sessions")
  assert.equal(withReason("Could not load sessions", "  <p>oops</p>"), "Could not load sessions")
  assert.equal(withReason("Could not load sessions", { data: "<html>proxy</html>" }), "Could not load sessions")
  assert.equal(withReason("Could not load sessions", { message: "readable", data: "<html>x</html>" }), "Could not load sessions: readable")
  assert.equal(withReason("Could not load sessions", { data: { message: "typed" }, error: "ignored" }), "Could not load sessions: typed")
  const cycle = { }
  cycle.data = cycle
  assert.equal(errorReason(cycle), undefined, "cyclic error bodies terminate")
  assert.ok(errorReason("x".repeat(500)).length <= 80)
}

// The adapter passes through the plugin options and the renderer's clipboard.
{
  const written = []
  const options = { workspaceCommand: ["x"] }
  const api = loadAdapter({ options, renderer: { copyToClipboardOSC52(text) { written.push(text); return false } } })
  assert.equal(api.options, options)
  assert.equal(api.renderer.copyToClipboard("text"), false)
  assert.deepEqual(written, ["text"])
}

// Workspace commands: the option, then Herdr, then cmux, resolved at use time.
{
  const entry = { id: "ses_ok123", title: "T", dir: "/p" }
  const template = ["tmux", "new-window", "-c", "{dir}", "-n", "{title}", "opencode", "--session", "{id}"]
  const open = ({ env = {}, option, target = entry, spawn } = {}) => {
    const spawned = []
    const toasts = []
    const handlers = {}
    const data = loadDataLayer(undefined, { env, spawn: spawn ?? ((...args) => {
      spawned.push(args)
      return { on(event, handler) { handlers[event] = handler } }
    }) })
    data.openInWorkspace({
      options: { workspaceCommand: option },
      state: { path: { directory: "/tui cwd" } },
      ui: { toast: (value) => toasts.push(value) },
    }, target)
    return { spawned, toasts, handlers, data, argv: spawned.map(([program, args]) => [program, ...args]) }
  }
  const herdr = { HC_TERMINAL_ID: "t1" }
  const cmux = { CMUX_WORKSPACE_ID: "workspace:1" }
  const cmuxArgv = ["cmux", "new-workspace", "--name", "T", "--command", "opencode --session ses_ok123", "--focus", "true", "--cwd", "/p"]
  const herdrArgv = ["herdr-app", "do", "space.new", '{"name":"T","folder":"/p","argv":["opencode","--session","ses_ok123"]}']

  assert.equal(open().data.workspaceCommand(undefined), undefined)
  assert.deepEqual(open().argv, [])
  assert.deepEqual(open({ env: cmux }).argv, [cmuxArgv])
  assert.deepEqual(open({ env: herdr }).argv, [herdrArgv])
  assert.deepEqual(open({ env: { ...cmux, ...herdr } }).argv, [herdrArgv], "Herdr wins over inherited cmux variables")
  assert.deepEqual(open({ env: { ...cmux, ...herdr }, option: template }).argv, [
    ["tmux", "new-window", "-c", "/p", "-n", "T", "opencode", "--session", "ses_ok123"],
  ])
  assert.deepEqual(open({ env: cmux }).spawned[0][2], { stdio: "ignore" }, "no shell")
  for (const option of [[], [""], "tmux {id}", ["tmux", 1], { 0: "tmux" }, null]) {
    assert.deepEqual(open({ env: cmux, option }).argv, [cmuxArgv], JSON.stringify(option))
    assert.deepEqual(open({ option }).argv, [], JSON.stringify(option))
  }

  const title = 'a "b" \\ $(touch x); {dir} {id} $& \n end'
  const dir = "/it's a {title} $(dir);"
  const hostile = { ...entry, title, dir }
  assert.deepEqual(open({ option: ["x", "{title}|{dir}|{id}", "{title}", "{other}"], target: hostile }).argv, [
    ["x", `${title}|${dir}|ses_ok123`, title, "{other}"],
  ])
  assert.deepEqual(JSON.parse(open({ env: herdr, target: hostile }).argv[0][3]), {
    name: title, folder: dir, argv: ["opencode", "--session", "ses_ok123"],
  })
  assert.deepEqual(open({ env: cmux, target: hostile }).argv[0], [
    "cmux", "new-workspace", "--name", title, "--command", "opencode --session ses_ok123", "--focus", "true", "--cwd", dir,
  ])

  const bare = { ...entry, title: "", dir: "" }
  assert.deepEqual(open({ env: cmux, target: bare }).argv[0], [
    "cmux", "new-workspace", "--name", "ses_ok123", "--command", "opencode --session ses_ok123", "--focus", "true",
  ])
  assert.deepEqual(JSON.parse(open({ env: herdr, target: bare }).argv[0][3]), {
    name: "ses_ok123", argv: ["opencode", "--session", "ses_ok123"],
  })
  assert.deepEqual(open({ option: ["x", "{dir}", "{title}"], target: bare }).argv, [["x", "/tui cwd", "ses_ok123"]])

  const invalid = open({ env: herdr, option: template, target: { ...entry, id: "ses_bad;touch injected" } })
  assert.deepEqual(invalid.argv, [])
  assert.deepEqual(invalid.toasts, [{ message: "Invalid session ID", variant: "error" }])

  const run = open({ env: herdr })
  run.handlers.exit(0)
  run.handlers.exit(null)
  assert.deepEqual(run.toasts, [])
  run.handlers.exit(1)
  run.handlers.error(new Error("spawn herdr-app ENOENT"))
  assert.deepEqual(run.toasts.map((toast) => toast.message), [
    "Could not open a workspace: herdr-app exited with code 1",
    "Could not open a workspace with herdr-app: spawn herdr-app ENOENT",
  ])
  const thrown = open({ option: ["x"], spawn: () => { throw new Error("bad argument") } })
  assert.deepEqual(thrown.toasts, [{ message: "Could not open a workspace with x: bad argument", variant: "error" }])
}

// The copied command is safe to paste into a POSIX shell.
{
  const { copyResumeCommand } = loadDataLayer()
  const copy = (entry, copied = true) => {
    const texts = []
    const toasts = []
    copyResumeCommand({
      renderer: { copyToClipboard: (text) => { texts.push(text); return copied } },
      ui: { toast: (value) => toasts.push(value) },
    }, entry)
    return { texts, toasts }
  }
  assert.deepEqual(copy({ id: "ses_ok123", dir: "/it's here" }), {
    texts: ["cd '/it'\\''s here' && opencode --session ses_ok123"],
    toasts: [{ message: "Copied resume command", variant: "success" }],
  })
  assert.deepEqual(copy({ id: "ses_ok123", dir: "" }).texts, ["opencode --session ses_ok123"])
  assert.equal(copy({ id: "ses_ok123", dir: "/p" }, false).toasts[0].variant, "error")
  assert.deepEqual(copy({ id: "ses_bad;x", dir: "/p" }), { texts: [], toasts: [{ message: "Invalid session ID", variant: "error" }] })

  const base = realpathSync(mkdtempSync(join(tmpdir(), "sesh-copy-")))
  try {
    const dir = join(base, "a 'b' \"c\" $(touch pwned); `id` {dir}\nend")
    mkdirSync(dir)
    const [text] = copy({ id: "ses_ok123", dir }).texts
    const result = spawnSync("sh", ["-c", `opencode() { printf '%s|%s' "$PWD" "$*"; }\n${text}`], { cwd: base, encoding: "utf8" })
    assert.equal(result.stdout, `${dir}|--session ses_ok123`, result.stderr)
    assert.deepEqual(readdirSync(base).length, 1, "nothing in the directory name was executed")
  } finally { rmSync(base, { recursive: true, force: true }) }
}

// Local extraction returns text only, equals the old JSON.parse extraction, and
// survives malformed rows. The oracle below is the pre-SQL reference.
{
  const data = loadDataLayer()
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec("CREATE TABLE session_message (session_id TEXT, seq INTEGER, type TEXT, data TEXT, time_updated INTEGER DEFAULT 0)")
  const add = sqlite.prepare("INSERT INTO session_message (session_id, seq, type, data) VALUES (?, ?, ?, ?)")
  const j = JSON.stringify
  const total = data.TRANSCRIPT_BATCH * 2 + 3
  const entries = Array.from({ length: total }, (_, n) => ({
    id: `ses_idx${String(n).padStart(4, "0")}`, title: `Title ${n}`, dir: "/proj", group: "proj", updated: n,
  }))
  for (const [n, entry] of entries.entries()) {
    add.run(entry.id, 3, "assistant", j({ content: [
      { type: "text", text: `answer-a ${n}` }, { type: "tool", text: `SECRET_TOOL_${n}`, state: { output: "SECRET_OUT" } },
      { type: "reasoning", text: `SECRET_REASONING_${n}` }, { type: "text", text: `answer-b ${n}` },
    ] }))
    add.run(entry.id, 1, "user", j({ text: `question ${n}` }))
    add.run(entry.id, 2, "tool", j({ text: "SECRET_TOOL_MESSAGE" }))
    add.run(entry.id, 4, "assistant", "{ not json")
    add.run(entry.id, 5, "assistant", j({ content: "SECRET_STRING_CONTENT", text: 42 }))
    add.run(entry.id, 6, "assistant", j({ content: { type: "text", text: "SECRET_OBJECT_CONTENT" } }))
    add.run(entry.id, 7, "assistant", j({ content: ["bare string", 7, null, { type: "text", text: 9 }, { type: "text", text: `tail ${n}` }] }))
    add.run(entry.id, 8, "assistant", j("scalar json string"))
  }
  const run = async (sql, params = []) => sqlite.prepare(sql).all(...params)
  const oracle = (sid, base) => {
    let value = base
    const rows = sqlite.prepare("SELECT data FROM session_message WHERE session_id = ? AND type IN ('user','assistant') ORDER BY seq").all(sid)
    for (const row of rows) {
      try {
        const message = JSON.parse(row.data)
        const texts = []
        if (typeof message?.text === "string") texts.push(message.text)
        if (Array.isArray(message?.content)) for (const part of message.content) if (part?.type === "text" && typeof part.text === "string") texts.push(part.text)
        for (const text of texts) value = `${value} ${text}`.trim()
      } catch {}
    }
    return value
  }

  const progress = []
  const index = await data.buildSearchIndex({}, entries, (p) => progress.push({ ...p }), undefined, run, new Map())
  for (const [n, entry] of entries.entries()) {
    assert.equal(index.get(entry.id), oracle(entry.id, `${entry.title} ${entry.dir}`), entry.id)
    assert.equal(index.get(entry.id), `Title ${n} /proj question ${n} answer-a ${n} answer-b ${n} tail ${n}`)
  }
  assert.ok(![...index.values()].some((text) => text.includes("SECRET")), "tool/reasoning/non-text payloads must not be indexed")
  assert.equal(progress.at(-1).total, total)
  assert.equal(progress.at(-1).indexed, total)
  assert.equal(progress.at(-1).complete, true)
  assert.deepEqual(progress.filter((p) => !p.complete).map((p) => p.indexed), [0, data.TRANSCRIPT_BATCH, data.TRANSCRIPT_BATCH * 2, total])

  // Cancellation after the first batch stops further queries.
  let active = true
  let queries = 0
  const cancelled = await data.buildSearchIndex({ client: { session: { messages() { throw new Error("must not go remote") } } } }, entries, undefined, () => active, async (sql, params) => {
    const rows = await run(sql, params)
    if (sql.startsWith("WITH msg")) { queries++; active = false }
    return rows
  }, new Map())
  assert.equal(queries, 1)
  assert.equal(cancelled.get(entries[0].id), `${entries[0].title} ${entries[0].dir}`, "a cancelled batch must not publish")

  // A rejecting run mid-walk sends only the unindexed sessions to the remote path.
  let calls = 0
  const remoteIds = []
  const partial = await data.buildSearchIndex({ client: { session: { async messages(input) {
    remoteIds.push(input.sessionID)
    return { data: [{ parts: [{ type: "text", text: "from remote" }] }] }
  } } } }, entries, undefined, undefined, async (sql, params) => {
    if (!sql.includes("pragma_table_info") && ++calls === 3) throw new Error("worker died")
    return run(sql, params)
  }, new Map())
  assert.equal(calls, 3)
  assert.deepEqual(remoteIds.sort(), entries.slice(data.TRANSCRIPT_BATCH).map((entry) => entry.id))
  assert.match(partial.get(entries[0].id), /answer-a 0/)
  assert.doesNotMatch(partial.get(entries[0].id), /from remote/)
  assert.match(partial.get(entries.at(-1).id), /from remote/)
  sqlite.close()
}

// Assistant text stored in session_part is indexed like inline content, in
// order, without tool or reasoning payloads, and counts toward batch bytes.
{
  const data = loadDataLayer()
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec("CREATE TABLE session_message (id INTEGER PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, data TEXT, time_created INTEGER DEFAULT 1, time_updated INTEGER DEFAULT 1)")
  const add = (sid, seq, type, body) => sqlite.prepare("INSERT INTO session_message (session_id, seq, type, data) VALUES (?, ?, ?, ?)").run(sid, seq, type, JSON.stringify(body))
  const entries = ["ses_p1", "ses_p2"].map((id) => ({ id, title: id, dir: "/p", group: "p", updated: 5 }))
  const never = { client: { session: { messages() { throw new Error("must stay local") } } } }
  const filler = "x".repeat(Math.floor(data.TRANSCRIPT_BATCH_BYTES * 0.6))
  for (const { id } of entries) {
    add(id, 1, "user", { text: "ask" })
    add(id, 2, "assistant", { content: [
      { type: "reasoning", text: "SECRET" }, { type: "text", text: "first" },
      { type: "tool", name: "shell", text: "SECRET", state: { output: "SECRET" } }, { type: "text", text: "second" },
    ] })
    add(id, 3, "user", { text: "again" })
    add(id, 4, "assistant", { content: [{ type: "text", text: filler }] })
  }
  let batches = 0
  const run = async (sql, params = []) => {
    if (sql.startsWith("WITH msg")) batches++
    return sqlite.prepare(sql).all(...params)
  }
  const inline = await data.buildSearchIndex(never, entries, undefined, undefined, run, new Map())
  assert.equal(inline.get("ses_p1"), `ses_p1 /p ask first second again ${filler}`)
  assert.equal(batches, 2)
  const previewMessages = await data.queryTranscriptMessages(run, "ses_p1")
  assert.deepEqual(previewMessages, [
    { role: "user", text: "ask" }, { role: "assistant", text: "first\nsecond" }, { role: "user", text: "again" }, { role: "assistant", text: filler },
  ])
  sqlite.exec(readFileSync(join(root, "tests/fixture-parts.sql"), "utf8"))
  batches = 0
  const partsRun = (sql, params) => run(sql, params)
  assert.deepEqual(await data.buildSearchIndex(never, entries, undefined, undefined, partsRun, new Map()), inline)
  assert.equal(batches, 2, "session_part text bounds batches")
  assert.deepEqual(await data.queryTranscriptMessages(partsRun, "ses_p1"), previewMessages, "previews read both layouts alike")
  assert.deepEqual(await data.queryTranscriptMessages(partsRun, "bad id"), [])
  sqlite.close()
}

// Unchanged sessions reuse in-memory transcript text; changed ones re-extract,
// vanished ones are pruned, and batches are bounded by payload bytes.
{
  const data = loadDataLayer()
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec("CREATE TABLE session_message (session_id TEXT, seq INTEGER, type TEXT, data TEXT, time_updated INTEGER DEFAULT 0)")
  const add = (sid, seq, text, updated = 1) =>
    sqlite.prepare("INSERT INTO session_message (session_id, seq, type, data, time_updated) VALUES (?, ?, 'user', ?, ?)").run(sid, seq, JSON.stringify({ text }), updated)
  const entries = ["ses_c1", "ses_c2", "ses_c3"].map((id, n) => ({ id, title: `T${n}`, dir: "/p", group: "p", updated: 5 }))
  for (const entry of entries) add(entry.id, 1, `hello ${entry.id}`)
  const calls = { signature: 0, extract: 0 }
  const run = async (sql, params = []) => {
    if (!sql.includes("pragma_table_info")) calls[sql.startsWith("WITH msg") ? "extract" : "signature"]++
    return sqlite.prepare(sql).all(...params)
  }
  const never = { client: { session: { messages() { throw new Error("must stay local") } } } }
  const cache = new Map()

  const first = await data.buildSearchIndex(never, entries, undefined, undefined, run, cache)
  assert.deepEqual(calls, { signature: 1, extract: 1 })
  assert.equal(first.get("ses_c2"), "T1 /p hello ses_c2")

  const progress = []
  const second = await data.buildSearchIndex(never, entries, (p) => progress.push({ ...p }), undefined, run, cache)
  assert.deepEqual(calls, { signature: 2, extract: 1 }, "unchanged sessions issue no extraction query")
  assert.deepEqual([...second], [...first])
  assert.deepEqual(progress.map((p) => p.indexed), [0, 3, 3])
  assert.equal(progress.at(-1).complete, true)

  add("ses_c2", 2, "appended", 2)
  const third = await data.buildSearchIndex(never, entries, undefined, undefined, run, cache)
  assert.equal(calls.extract, 2)
  assert.equal(third.get("ses_c2"), "T1 /p hello ses_c2 appended")
  assert.equal(third.get("ses_c1"), first.get("ses_c1"))

  const bumped = entries.map((entry) => entry.id === "ses_c3" ? { ...entry, updated: 6 } : entry)
  await data.buildSearchIndex(never, bumped, undefined, undefined, run, cache)
  assert.equal(calls.extract, 3, "a newer session timestamp re-extracts")

  await data.buildSearchIndex(never, entries.slice(0, 1), undefined, undefined, run, cache)
  assert.deepEqual([...cache.keys()], ["ses_c1"], "deleted sessions are pruned")

  // Remote fallback results are never cached.
  const remoteCache = new Map()
  await data.buildSearchIndex({ client: { session: { async messages() { return { data: [{ parts: [{ type: "text", text: "r" }] }] } } } } },
    entries, undefined, undefined, async () => { throw new Error("no store") }, remoteCache)
  assert.equal(remoteCache.size, 0)

  // A failing signature query (SQLite without octet_length) still extracts
  // locally, but caches nothing.
  const noSigCache = new Map()
  const noSig = await data.buildSearchIndex(never, entries, undefined, undefined, async (sql, params = []) => {
    if (!sql.startsWith("WITH msg")) throw new Error("no such function: octet_length")
    return sqlite.prepare(sql).all(...params)
  }, noSigCache)
  assert.equal(noSig.get("ses_c2"), third.get("ses_c2"))
  assert.equal(noSigCache.size, 0)

  // Cancellation during signature lookup issues no extraction.
  let active = true
  const before = calls.extract
  await data.buildSearchIndex(never, entries, undefined, () => active, async (sql, params) => { active = false; return run(sql, params) }, new Map())
  assert.equal(calls.extract, before)

  // The plugin-lifetime cache can be cleared.
  data.transcriptCache.set("ses_x", { sig: "s", text: "t" })
  data.clearTranscriptCache()
  assert.equal(data.transcriptCache.size, 0)

  // Batches are bounded by bytes; one oversized session forms its own batch.
  const big = (n) => "x".repeat(Math.floor(data.TRANSCRIPT_BATCH_BYTES * n))
  const sizes = [["ses_b1", 0.6], ["ses_b2", 0.6], ["ses_b3", 1.5], ["ses_b4", 0.01], ["ses_b5", 0.01]]
  const bigEntries = sizes.map(([id]) => ({ id, title: id, dir: "/p", group: "p", updated: 1 }))
  for (const [id, n] of sizes) add(id, 1, big(n))
  const batches = []
  const index = await data.buildSearchIndex(never, bigEntries, undefined, undefined, async (sql, params = []) => {
    if (sql.startsWith("WITH msg")) batches.push(params)
    return sqlite.prepare(sql).all(...params)
  }, new Map())
  assert.deepEqual(batches, [["ses_b1"], ["ses_b2"], ["ses_b3"], ["ses_b4", "ses_b5"]])
  assert.equal(index.get("ses_b3").length, "ses_b3 /p ".length + big(1.5).length)
  sqlite.close()
}

// A successful fallback path is resolved once; unsuccessful resolution retries.
{
  let calls = 0
  const data = loadDataLayer(undefined, {
    existsSync: (path) => path === "/resolved/opencode.db",
    spawnSync: () => { calls++; return { status: 0, stdout: "db /resolved/opencode.db\n" } },
  })
  assert.equal(data.resolveDbPath(), "/resolved/opencode.db")
  assert.equal(data.resolveDbPath(), "/resolved/opencode.db")
  assert.equal(calls, 1)
}

// Sidebar/home share a single flight and timer. Unchanged rows retain identity,
// and the last unsubscribe stops polling without affecting other subscribers.
{
  let tick
  let timers = 0
  let clears = 0
  const data = loadDataLayer(undefined, {
    setInterval: (callback) => { tick = callback; timers++; return 1 },
    clearInterval: () => { clears++ },
  })
  const api = makeApi(sessionsFor(2))
  const list = api.client.experimental.session.list
  let release
  api.client.experimental.session.list = async (input) => {
    await new Promise((resolve) => { release = resolve })
    return list(input)
  }
  let refreshes = 0
  const subscribe = data.createSessionPoll(api, () => refreshes++)
  const seen = []
  const first = subscribe((snapshot) => seen.push(snapshot))
  const second = subscribe(() => {})
  await delay(0)
  tick()
  assert.equal(refreshes, 1)
  assert.equal(timers, 1)
  release()
  await delay(10)
  const entries = seen.at(-1).entries
  assert.equal(entries.length, 2)
  tick()
  await delay(0)
  release()
  await delay(10)
  assert.equal(seen.at(-1).entries, entries)
  tick()
  await delay(0)
  subscribe.forget(entries[0].id)
  assert.deepEqual(seen.at(-1).entries, entries.slice(1))
  release()
  await delay(10)
  assert.deepEqual(seen.at(-1).entries, entries.slice(1), "an earlier poll cannot restore a deleted row")
  // A rename shows at once, and an earlier poll cannot bring the old title back.
  tick()
  await delay(0)
  const target = entries[1].id
  subscribe.rename(target, "renamed")
  const titleOf = () => seen.at(-1).entries.find((entry) => entry.id === target).title
  assert.equal(titleOf(), "renamed")
  release()
  await delay(10)
  assert.equal(titleOf(), "renamed")
  first()
  assert.equal(clears, 0)
  second()
  assert.equal(clears, 1)
  tick()
  assert.equal(refreshes, 4)
}

// A failed second page must never replace a complete list with a partial one.
{
  let tick
  const data = loadDataLayer(undefined, {
    setInterval: (callback) => { tick = callback; return 1 },
    clearInterval: () => {},
  })
  const api = makeApi(sessionsFor(2))
  const warnings = []
  api.ui = { toast: (toast) => warnings.push(toast) }
  let latest
  const stop = data.createSessionPoll(api, () => {})((snapshot) => { latest = snapshot })
  await delay(10)
  const previous = latest.entries
  assert.equal(previous.length, 2)
  api.client.experimental.session.list = async ({ cursor }) => cursor
    ? { error: { message: "offline" } }
    : { data: sessionsFor(1), cursor: { next: "second" } }
  for (let i = 0; i < 2; i++) {
    tick()
    await delay(10)
    assert.equal(latest.failed, true)
    assert.equal(latest.entries, previous)
  }
  assert.equal(warnings.length, 1)
  api.client.experimental.session.list = async () => ({ data: [] })
  tick()
  await delay(10)
  assert.equal(latest.failed, false)
  assert.deepEqual(latest.entries, [])
  stop()
}

// A running poll reloads for a new `waiting` subscriber that has no needs-input
// result yet, never for a subscriber that does not read it.
{
  let tick
  const data = loadDataLayer(undefined, { setInterval: (callback) => { tick = callback; return 1 }, clearInterval: () => {} })
  let refreshes = 0
  const subscribe = data.createSessionPoll(makeApi(sessionsFor(1)), () => refreshes++)
  const home = subscribe(() => {})
  await delay(10)
  assert.equal(refreshes, 1)
  subscribe(() => {})
  await delay(10)
  assert.equal(refreshes, 1)
  subscribe(() => {}, { waiting: true })
  await delay(10)
  assert.equal(refreshes, 2)
  home()
  tick()
  await delay(10)
  assert.equal(refreshes, 3)
}

// Mutation fails closed for corrupt/unreadable existing pins; only an absent
// file starts empty. Use real files so failed toggles prove bytes are preserved.
{
  const dir = await fs.mkdtemp(join(tmpdir(), "sesh-tui-pins-"))
  const file = join(dir, "pins.json")
  try {
    const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
    const code = source.slice(source.indexOf("type Pins ="), source.indexOf("function pinnedFirst"))
    const names = ["lstat", "mkdir", "readFile", "rename", "rmdir", "unlink", "writeFile"]
    const pins = new Function(...names, "join", "dirname", "process", `${stripTypeScriptTypes(code)}; return { readPins, togglePin }`)(
      ...names.map((name) => fs[name]), join, dirname, { env: { SESH_PINS_FILE: file }, pid: process.pid, kill: process.kill.bind(process) },
    )
    assert.deepEqual(await pins.togglePin("sessions", "ses_first"), { sessions: ["ses_first"], directories: [] })
    for (const malformed of ["not json", "null", "[]", '{}', '{"sessions":null,"directories":[]}', '{"sessions":[]}', '{"sessions":[7],"directories":[]}', '{"sessions":[],"directories":"bad"}']) {
      await fs.writeFile(file, malformed)
      assert.deepEqual(await pins.readPins(), { sessions: [], directories: [] })
      await assert.rejects(pins.togglePin("sessions", "ses_second"))
      assert.equal(await fs.readFile(file, "utf8"), malformed)
      await assert.rejects(fs.stat(`${file}.lock`), { code: "ENOENT" })
    }
    await fs.unlink(file)
    await fs.symlink(join(dir, "missing"), file)
    await assert.rejects(pins.togglePin("sessions", "ses_second"))
    assert.ok((await fs.lstat(file)).isSymbolicLink())
    await fs.unlink(file)
    await fs.writeFile(file, '{"sessions":[],"directories":[]}\n')
    await fs.mkdir(`${file}.lock`)
    await fs.writeFile(`${file}.lock/pid`, "99999999\n")
    const contenders = await Promise.allSettled([
      pins.togglePin("sessions", "ses_second"), pins.togglePin("sessions", "ses_third"),
    ])
    assert.ok(contenders.every((result) => result.status === "rejected" && /stop all sesh/.test(result.reason.message)))
    assert.equal(await fs.readFile(`${file}.lock/pid`, "utf8"), "99999999\n")
    assert.deepEqual(await pins.readPins(true), { sessions: [], directories: [] })
    await fs.unlink(`${file}.lock/pid`)
    await fs.rmdir(`${file}.lock`)
    await Promise.all([pins.togglePin("sessions", "ses_second"), pins.togglePin("sessions", "ses_third")])
    assert.deepEqual((await pins.readPins(true)).sessions.sort(), ["ses_second", "ses_third"])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

// Fractional wheel deltas accumulate instead of disappearing. Internal search
// clicks stop propagation, so no stale flag may swallow the next outside click.
{
  const source = readFileSync(join(root, "tui-plugins/sesh-panel/tui.tsx"), "utf8")
  const start = source.indexOf("let scrollRemainder =")
  const end = source.indexOf("// Delete confirmation lives", start)
  let viewport = 10
  const scroll = new Function("showPreview", "setViewportStart", "maxViewportStart", `${stripTypeScriptTypes(source.slice(start, end))}; return scrollPicker`)(
    () => false, (update) => { viewport = update(viewport) }, () => 100,
  )
  for (let i = 0; i < 4; i++) scroll({ direction: "down", delta: 0.25 })
  assert.equal(viewport, 11)
  scroll({ direction: "up", delta: 1.5 })
  scroll({ direction: "up", delta: 0.5 })
  assert.equal(viewport, 9)
  assert.doesNotMatch(source, /insideSearchBox|remaining\(\)/)
  const sidebar = source.slice(source.indexOf("function SidebarSessions"), source.indexOf("const HOME_SESSION_LIMIT"))
  const nav = sidebar.slice(sidebar.indexOf("if (!navActive()) return"))
  assert.doesNotMatch(nav.slice(0, nav.indexOf("onCleanup")), /key: "[yn]"/)
  assert.match(sidebar, /if \(navActive\(\)\) return\s+const entry = hoveredEntry\(\)/)
  for (const [from, to] of [["function SidebarSessions", "const HOME_SESSION_LIMIT"], ["function HomeSessions", "const tui:"], ["const cleanup = () => {\n      if (!alive)", "api.ui.dialog.replace"]]) {
    const segment = source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)))
    assert.match(segment, /if \(confirmTimer\) clearTimeout\(confirmTimer\)/)
  }
  assert.match(source, /onCleanup\(disposePickerKey\)/)
}

// Structured search filter parser and matcher regressions.
{
  const data = loadDataLayer()
  const now = Date.UTC(2026, 11, 21, 12, 0, 0) // 2026-12-21T12:00:00Z
  const parse = (q) => data.parseSearchQuery(q, now)

  // Empty and whitespace queries remain inactive.
  assert.deepEqual(parse(""), { raw: "", active: false, hasFilters: false, text: "", dirs: [], titles: [], after: [], before: [], pinned: false })
  assert.equal(parse("   ").active, false)
  assert.equal(parse('""').active, false)

  // Queries without filters preserve internal whitespace and inner quotes.
  assert.deepEqual(parse("Hello   World"), { raw: "Hello   World", active: true, hasFilters: false, text: "hello   world", dirs: [], titles: [], after: [], before: [], pinned: false })
  assert.equal(parse('alpha  "Beta Gamma"  delta').text, 'alpha  "beta gamma"  delta')
  assert.equal(parse('"dir:my project"').text, "dir:my project")
  assert.equal(parse('"dir:my project"').hasFilters, false)

  // Quotes and \" / \\ escapes inside quoted operator values.
  const escaped = parse('DIR:"My \\"App\\" \\\\ src" TITLE:"Fix Bug" IS:PINNED')
  assert.deepEqual(escaped.dirs, ['my "app" \\ src'])
  assert.deepEqual(escaped.titles, ["fix bug"])
  assert.equal(escaped.pinned, true)
  assert.equal(escaped.text, "")
  assert.equal(escaped.hasFilters, true)
  assert.equal(escaped.active, true)
  assert.deepEqual(parse('dir:"trail\\\\"').dirs, ["trail\\"])

  // Unclosed quotes fall back to literal bare text from the token start.
  const unclosedOp = parse('dir:"unclosed phrase')
  assert.equal(unclosedOp.hasFilters, false)
  assert.deepEqual(unclosedOp.dirs, [])
  assert.equal(unclosedOp.text, 'dir:"unclosed phrase')
  const unclosedTail = parse('first "second third')
  assert.equal(unclosedTail.hasFilters, false)
  assert.equal(unclosedTail.text, 'first "second third')

  // Relative and ISO dates with real calendar validation.
  assert.deepEqual(parse("AFTER:30m BEFORE:2H").after, [now - 30 * 60_000])
  assert.deepEqual(parse("AFTER:30m BEFORE:2H").before, [now - 2 * 3_600_000])
  assert.deepEqual(parse("after:3d before:1w").after, [now - 3 * 86_400_000])
  assert.deepEqual(parse("after:3d before:1w").before, [now - 7 * 86_400_000])
  assert.deepEqual(parse("after:2024-02-29").after, [Date.UTC(2024, 1, 29)])
  assert.deepEqual(parse("before:2026-12-21").before, [Date.UTC(2026, 11, 21)])

  // Invalid or unknown tokens remain literal bare text.
  for (const literal of ["foo:bar", "dir:", 'dir:""', 'dir:"  "', "title:", "is:other", "after:bad", "before:2026-02-29", "after:2026-04-31", "after:2026-13-01", "before:2026-00-10", "after:-1d"]) {
    const parsed = parse(literal)
    assert.equal(parsed.hasFilters, false, literal)
    assert.equal(parsed.text, literal.toLowerCase(), literal)
  }

  // Matcher semantics: dir vs title, pinned session vs directory pin, AND,
  // after inclusive (>=), before exclusive (<), filter-only and composition.
  const tOld = Date.UTC(2026, 11, 10, 0, 0, 0)
  const tMid = Date.UTC(2026, 11, 15, 0, 0, 0)
  const tNew = Date.UTC(2026, 11, 20, 0, 0, 0)
  const entries = [
    { id: "ses_a", title: "Auth flow", dir: "/work/api-service", group: "api-service", updated: tMid },
    { id: "ses_b", title: "api-service notes", dir: "/work/docs", group: "docs", updated: tNew },
    { id: "ses_c", title: "Auth cleanup", dir: "/work/my app", group: "my app", updated: tOld },
    { id: "ses_d", title: "UI polish", dir: "/work/web", group: "web", updated: tMid },
  ]
  const index = new Map([
    ["ses_a", "Auth flow /work/api-service mentioned widgets and auth token"],
    ["ses_b", "api-service notes /work/docs mentioned auth flow inside transcript"],
    ["ses_c", "Auth cleanup /work/my app mentioned widgets"],
    ["ses_d", "UI polish /work/web mentioned unrelated text"],
  ])
  const filter = (filters, waiting = new Set(), pinned = []) =>
    data.filterPickerEntries(entries, { waitingOnly: false, pinnedOnly: false, ...filters }, index, waiting, pinned, now).map((e) => e.id)

  assert.deepEqual(filter({ query: "dir:api-service" }), ["ses_a"])
  assert.deepEqual(filter({ query: "title:api-service" }), ["ses_b"])
  assert.deepEqual(filter({ query: 'dir:"my app"' }), ["ses_c"])
  // Pinned filter checks session pins only, never directory pins.
  assert.deepEqual(filter({ query: "is:pinned" }, new Set(), ["ses_a"]), ["ses_a"])
  assert.deepEqual(filter({ query: "is:pinned" }, new Set(), []), [])
  // after is inclusive (>=), before is exclusive (<).
  assert.deepEqual(filter({ query: "after:2026-12-15" }), ["ses_a", "ses_b", "ses_d"])
  assert.deepEqual(filter({ query: "before:2026-12-15" }), ["ses_c"])
  assert.deepEqual(filter({ query: "after:2026-12-15 before:2026-12-20" }), ["ses_a", "ses_d"])
  assert.deepEqual(filter({ query: "after:6d before:24h" }), ["ses_b"])
  // Multiple filters AND together with free text and Option-W/K/scope.
  assert.deepEqual(filter({ query: "dir:api title:auth widgets" }), ["ses_a"])
  assert.deepEqual(filter({ query: "dir:api dir:service title:auth title:flow" }), ["ses_a"])
  assert.deepEqual(filter({ query: "dir:api title:cleanup" }), [])
  assert.deepEqual(filter({ query: "title:auth", scope: "api-service" }), ["ses_a"])
  assert.deepEqual(filter({ query: "title:auth", waitingOnly: true }, new Set(["ses_c"])), ["ses_c"])
  assert.deepEqual(filter({ query: "title:auth", pinnedOnly: true }, new Set(), ["ses_a"]), ["ses_a"])
  assert.deepEqual(filter({ query: "title:auth is:pinned", waitingOnly: true }, new Set(["ses_a"]), ["ses_c"]), [])

  // Excerpts stay disabled for filter-only queries, even when text appears in transcript.
  assert.equal(data.transcriptMatchExcerpt(index.get("ses_b"), entries[1], "title:auth"), undefined)
  assert.equal(data.transcriptMatchExcerpt(index.get("ses_a"), entries[0], "dir:api"), undefined)
  assert.equal(data.transcriptMatchExcerpt(index.get("ses_a"), entries[0], "is:pinned"), undefined)
  assert.equal(data.transcriptMatchExcerpt(index.get("ses_a"), entries[0], "after:2026-12-01"), undefined)
  assert.equal(data.transcriptMatchExcerpt(index.get("ses_a"), entries[0], "before:2026-12-31"), undefined)
  // Mixed filter + free text still extracts excerpt for the free text phrase only.
  assert.match(data.transcriptMatchExcerpt(index.get("ses_a"), entries[0], "title:auth widgets"), /widgets/)

  // Title highlighting picks free text or a title filter term, never raw operator syntax.
  assert.equal(data.titleHighlightQuery("Auth flow", parse("dir:api auth")), "auth")
  assert.equal(data.titleHighlightQuery("Auth flow", parse("title:auth")), "auth")
  assert.equal(data.titleHighlightQuery("Auth flow", parse("dir:api")), "")
  assert.equal(data.titleHighlightQuery("dir:api literal", parse("dir:api")), "")
  assert.equal(data.titleHighlightQuery("Auth flow", parse("is:pinned")), "")
}

// The terminal (jq) and TUI parsers implement one grammar. Run the real
// sources over the same queries: fixed expectations first, then generated mixes.
{
  const data = loadDataLayer()
  const now = Date.UTC(2026, 11, 21, 12)
  const shell = readFileSync(new URL("../bin/sesh-list.sh", import.meta.url), "utf8")
  const jqSource = shell.match(/QUERY_JQ <<'JQ' \|\| true\n([\s\S]*?)\nJQ\n/)?.[1]
  assert.ok(jqSource, "QUERY_JQ not found in sesh-list.sh")
  const viaJq = (queries) => {
    const run = spawnSync(process.env.SESH_JQ || "jq", ["-c", "--argjson", "now", String(now),
      `${jqSource}\nmap(parse_query($now) | {text: .free, dirs, titles, after: .afters, before: .befores, pinned})`],
      { input: JSON.stringify(queries), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    assert.equal(run.status, 0, run.stderr)
    const parsed = JSON.parse(run.stdout)
    assert.equal(parsed.length, queries.length, "jq dropped a query")
    return parsed
  }
  const viaTui = (query) => {
    const { text, dirs, titles, after, before, pinned } = data.parseSearchQuery(query, now)
    return { text, dirs, titles, after, before, pinned }
  }
  const day = 86_400_000
  const cases = [
    // Quotes inside a word are searched as typed.
    ['console.log("x")', { text: 'console.log("x")' }],
    ['console.log("a  b")', { text: 'console.log("a  b")' }],
    ['"type":"text"', { text: '"type":"text"' }],
    ['{"type"', { text: '{"type"' }],
    ['x="1"', { text: 'x="1"' }],
    ['"a"b"c"', { text: '"a"b"c"' }],
    ['C\\D  e', { text: "c\\d  e" }],
    // Quotes inside a phrase are searched as typed.
    ['"type": "text"', { text: '"type": "text"' }],
    ['commit -m "fix bug"', { text: 'commit -m "fix bug"' }],
    ['dir:beta from "react"', { dirs: ["beta"], text: 'from "react"' }],
    // Quotes around the entire free text or a filter value are removed.
    ['dir:beta "fix  bug"', { dirs: ["beta"], text: "fix  bug" }],
    ['"dir:foo"', { text: "dir:foo" }],
    ['foo ""', { text: 'foo ""' }],
    ['""', { text: "" }],
    ['a  "B  c"  d', { text: 'a  "b  c"  d' }],
    ['"a \\"b\\" \\\\ c"', { text: 'a "b" \\ c' }],
    ['dir:"a \\"b\\""', { dirs: ['a "b"'] }],
    ['dir:"a\nb"', { dirs: ["a\nb"] }],
    ['is:"pinned"', { pinned: true }],
    ['after:"7d"', { after: [now - 7 * day] }],
    // Values with quotes elsewhere keep them.
    ['dir:"a"b', { dirs: ['"a"b'] }],
    ['dir:a"b c"', { dirs: ['a"b c"'] }],
    // Unclosed quotes make the rest literal.
    ['"foo\\"', { text: '"foo\\"' }],
    ['dir:a"b', { text: 'dir:a"b' }],
    ['dir:beta "x  title:y ', { dirs: ["beta"], text: '"x  title:y' }],
    // Incomplete or invalid dates never disturb other filters.
    ["dir:beta after:", { dirs: ["beta"], text: "after:" }],
    ["dir:beta after:7", { dirs: ["beta"], text: "after:7" }],
    ["after:7 dir:beta", { dirs: ["beta"], text: "after:7" }],
    ["dir:beta after:2026-13-01", { dirs: ["beta"], text: "after:2026-13-01" }],
    ["title:x before:2026-02-29", { titles: ["x"], text: "before:2026-02-29" }],
    ["after:1899-01-01", { text: "after:1899-01-01" }],
    ["after:1970-01-01", { after: [0] }],
    ["after:9999999999d", { text: "after:9999999999d" }],
    ["before:0D", { before: [now] }],
    ["\t foo\u00a0bar \n", { text: "foo\u00a0bar" }],
    ["title:école 日本", { titles: ["école"], text: "日本" }],
  ]
  const expected = cases.map(([, want]) => ({ text: "", dirs: [], titles: [], after: [], before: [], pinned: false, ...want }))
  const fixed = viaJq(cases.map(([query]) => query))
  cases.forEach(([query], i) => {
    assert.deepEqual(viaTui(query), expected[i], `TUI: ${JSON.stringify(query)}`)
    assert.deepEqual(fixed[i], expected[i], `jq: ${JSON.stringify(query)}`)
  })

  const parts = ['"', '"', "\\", " ", "  ", "\t", "\n", "a", "B", "é", "\u00a0", "\ufeff", "\u0085", ":", "dir:", "TITLE:", "is:", "pinned", "after:", "before:", "7d", "3", "W", "2024-02-29", "2026-02-30", "0001-01-01", "(", "$", "'", "🙂"]
  let seed = 1
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n
  const generated = Array.from({ length: 3000 }, () => Array.from({ length: 1 + random(9) }, () => parts[random(parts.length)]).join(""))
  const parsed = viaJq(generated)
  generated.forEach((query, i) => assert.deepEqual(parsed[i], viaTui(query), `parity: ${JSON.stringify(query)}`))

  // Previews start at the newest matching message.
  const { previewFromMatch } = data
  const talk = [{ role: "user", text: "old Needle" }, { role: "assistant", text: "reply" }, { role: "user", text: "new needle here" }, { role: "assistant", text: "latest" }]
  const found = previewFromMatch(talk, "needle")
  assert.deepEqual(found, { messages: talk.slice(0, 3), excerpt: "new needle here", count: 2 })
  assert.equal(previewFromMatch(talk, "absent"), undefined)
  assert.equal(previewFromMatch(talk, ""), undefined)
  const cut = (text) => previewFromMatch([{ text }], "needle").messages[0].text
  assert.equal(cut("needle " + "é🙂 ".repeat(200) + "line one\nneedle end"), "…\n\nneedle end")
  assert.equal(cut("x".repeat(400) + "\n```js\n" + "const a = 1\n".repeat(30) + "needle()\n```").split("\n").slice(0, 4).join("|"), "…||```js|const a = 1")
  assert.ok(cut("y".repeat(900) + "needle").endsWith("yneedle"))
  assert.equal(cut("a\nb\nc\nneedle"), "a\nb\nc\nneedle")
  assert.equal(cut("a\nb\nc\nd\ne\nneedle"), "…\n\nc\nd\ne\nneedle")

  assert.equal(cut("İ".repeat(400) + " needle end"), "…\n\nneedle end")
  assert.match(data.transcriptMatchExcerpt("T /w " + "İ".repeat(200) + " needle", { title: "T", dir: "/w" }, "needle"), /needle$/)

  // The terminal preview cuts at the same places.
  const cutFilter = readFileSync(join(root, "bin/sesh-preview.sh"), "utf8").match(/  def from_match:[\s\S]*?\n      end;\n/)?.[0]
  assert.ok(cutFilter, "from_match not found in sesh-preview.sh")
  const pieces = ["\n", " ", "é🙂", "word", "needle", "Needle", "\n```js\n", "\n~~~\n", "x".repeat(90), "\n\n"]
  let cutSeed = 7
  const pick = (n) => (cutSeed = (cutSeed * 48271) % 2147483647) % n
  const texts = Array.from({ length: 2000 }, () => `${Array.from({ length: pick(40) }, () => pieces[pick(pieces.length)]).join("")}needle tail`)
  const cutRun = spawnSync(process.env.SESH_JQ || "jq", ["-c", "--arg", "needle", "needle", `${cutFilter} map(from_match)`],
    { input: JSON.stringify(texts), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  assert.equal(cutRun.status, 0, cutRun.stderr)
  const points = (text) => [...text].length
  JSON.parse(cutRun.stdout).forEach((text, i) => {
    // 160 counts characters in jq and UTF-16 units here, so only plain text must agree exactly.
    if (points(texts[i]) === texts[i].length) assert.equal(text, cut(texts[i]), JSON.stringify(texts[i]))
    assert.ok(text.endsWith("needle tail"))
  })
  assert.equal(data.transcriptMatchExcerpt("T /w needle first " + "z ".repeat(80) + "needle last", { title: "T", dir: "/w" }, "needle").endsWith("needle last"), true, "the excerpt shows the newest match")

  // Home paths match the same directories in both pickers.
  const dirCases = [
    ["/Users/Me", "~", "/Users/Me", true], ["/Users/Me/work", "~", "/Users/Me", true], ["/Users/Me2/work", "~", "/Users/Me", false],
    ["/Users/Me/Work/app", "~/work", "/Users/Me", true], ["/Users/Me/wo", "~/work", "/Users/Me", false],
    ["/srv/Users/Me/work", "~/work", "/Users/Me", false], ["/Users/Me/work", "~/", "/Users/Me/", true],
    ["/Users/Me/work", "~work", "/Users/Me", false], ["/srv/old~/work", "~/work", "/Users/Me", true],
    ["/srv/work", "~", "", false], ["/srv/work", "~/work", "/", false], ["/Users/Me/work", "me/work", "/Users/Me", true],
  ]
  const dirRun = spawnSync(process.env.SESH_JQ || "jq", ["-c", `${jqSource}\nmap(. as [$dir, $pattern, $home] | $dir | dir_matches($pattern; $home))`],
    { input: JSON.stringify(dirCases), encoding: "utf8" })
  assert.equal(dirRun.status, 0, dirRun.stderr)
  assert.deepEqual(JSON.parse(dirRun.stdout), dirCases.map((c) => c[3]), "jq home paths")
  for (const [dir, pattern, home, want] of dirCases) assert.equal(data.dirMatches(dir, pattern, home), want, `TUI ${pattern} in ${dir}`)

  const homeData = loadDataLayer(undefined, { env: { HOME: "/Users/Me" } })
  const homeEntries = ["/Users/Me/work/app", "/srv/work"].map((dir, n) => ({ id: `ses_h${n}`, title: "T", dir, group: dir, updated: now }))
  assert.deepEqual(homeData.filterPickerEntries(homeEntries, { query: "dir:~/work", waitingOnly: false, pinnedOnly: false }, new Map(), new Set(), [], now).map((e) => e.id), ["ses_h0"])

  assert.equal(data.cutoffLabel(viaTui("after:2026-12-01").after[0]), "2026-12-01")
  assert.equal(data.cutoffLabel(viaTui("after:7d").after[0]), "2026-12-14 12:00 UTC")
  assert.equal(data.cutoffLabel(viaTui("after:999999999w").after[0]), "1970-01-01", "out-of-range dates never throw")

  // Code snippets with quotes still find their transcript.
  const entry = { id: "ses_code", title: "Code", dir: "/w", group: "w", updated: now }
  const index = new Map([[entry.id, 'Code /w run console.log("x") with "type":"text" and "type": "text"']])
  for (const query of ['console.log("x")', '"type":"text"', '"type": "text"', 'log("x") with']) {
    assert.equal(data.filterPickerEntries([entry], { query, waitingOnly: false, pinnedOnly: false }, index, new Set(), [], now).length, 1, query)
    assert.ok(data.transcriptMatchExcerpt(index.get(entry.id), entry, query)?.includes(query), query)
  }
}

console.log("tui data-layer tests passed")
