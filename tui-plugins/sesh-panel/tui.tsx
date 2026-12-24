/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import type { Project, SessionInfo as Session } from "@opencode/client"
import type { Accessor } from "solid-js"

type TuiPluginApi = ReturnType<typeof createApi>
type TuiPlugin = (api: TuiPluginApi) => Promise<void>
import { createEffect, createMemo, createRoot, createSignal, For, getOwner, on, onCleanup, onMount, runWithOwner, Show } from "solid-js"
import { lstat, mkdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { getTreeSitterClient, RGBA, SyntaxStyle, TextAttributes } from "@opentui/core"
import { Portal } from "@opentui/solid"
import stringWidth from "string-width"

type ThemeColors = TuiPluginApi["theme"]["current"]

let markdownStyleCache: { theme: ThemeColors; owner: unknown; style: SyntaxStyle } | undefined

function buildMarkdownStyle(theme: ThemeColors, owner?: unknown): SyntaxStyle {
  return (SyntaxStyle as any).fromTheme([
    { scope: ["default"], style: { foreground: theme.text } },
    { scope: ["comment", "comment.documentation"], style: { foreground: theme.syntaxComment, italic: true } },
    { scope: ["string", "symbol", "character"], style: { foreground: theme.syntaxString } },
    { scope: ["number", "boolean", "constant", "float"], style: { foreground: theme.syntaxNumber } },
    {
      scope: ["keyword", "keyword.import", "keyword.directive", "keyword.modifier", "keyword.exception"],
      style: { foreground: theme.syntaxKeyword, italic: true },
    },
    {
      scope: ["keyword.return", "keyword.conditional", "keyword.repeat", "keyword.coroutine"],
      style: { foreground: theme.syntaxKeyword, italic: true },
    },
    { scope: ["keyword.type"], style: { foreground: theme.syntaxType, bold: true, italic: true } },
    {
      scope: ["keyword.function", "function.method", "function", "constructor", "variable.member"],
      style: { foreground: theme.syntaxFunction },
    },
    {
      scope: ["operator", "keyword.operator", "punctuation.delimiter", "punctuation.special"],
      style: { foreground: theme.syntaxOperator },
    },
    {
      scope: ["variable", "variable.parameter", "function.method.call", "function.call", "property", "parameter"],
      style: { foreground: theme.syntaxVariable },
    },
    { scope: ["type", "module", "class"], style: { foreground: theme.syntaxType } },
    { scope: ["punctuation", "punctuation.bracket"], style: { foreground: theme.syntaxPunctuation } },
    {
      scope: [
        "variable.builtin",
        "type.builtin",
        "function.builtin",
        "module.builtin",
        "constant.builtin",
        "variable.super",
      ],
      style: { foreground: theme.error },
    },
    // Some opencode themes give Markdown roles the same foreground as body
    // text. Use their semantic accents here so transcript structure remains
    // legible without recoloring the surrounding TUI or ordinary prose.
    { scope: ["markup.heading"], style: { foreground: theme.accent, bold: true } },
    {
      scope: ["markup.heading.1"],
      style: { foreground: theme.primary, bold: true, underline: true },
    },
    {
      scope: ["markup.heading.2", "markup.heading.3", "markup.heading.4", "markup.heading.5", "markup.heading.6"],
      style: { foreground: theme.accent, bold: true },
    },
    { scope: ["markup.bold", "markup.strong"], style: { foreground: theme.accent, bold: true } },
    { scope: ["markup.italic"], style: { foreground: theme.syntaxString, italic: true } },
    { scope: ["markup.list"], style: { foreground: theme.syntaxKeyword } },
    { scope: ["markup.quote"], style: { foreground: theme.markdownBlockQuote, italic: true } },
    { scope: ["markup.raw", "markup.raw.block"], style: { foreground: theme.syntaxString } },
    { scope: ["markup.raw.inline"], style: { foreground: theme.syntaxString, background: theme.backgroundElement } },
    {
      scope: ["markup.link", "markup.link.url", "string.special", "string.special.url"],
      style: { foreground: theme.markdownLink, underline: true },
    },
    { scope: ["markup.link.label", "label"], style: { foreground: theme.markdownLinkText, underline: true } },
    { scope: ["conceal"], style: { foreground: theme.textMuted } },
  ], owner)
}

function getMarkdownStyle(theme: ThemeColors, owner?: unknown): SyntaxStyle | undefined {
  if (markdownStyleCache?.theme === theme && markdownStyleCache.owner === owner) return markdownStyleCache?.style
  try {
    markdownStyleCache = { theme, owner, style: buildMarkdownStyle(theme, owner) }
    return markdownStyleCache?.style
  } catch {
    try {
      return (SyntaxStyle as any).create(owner)
    } catch {
      return undefined
    }
  }
}

type Pins = { sessions: string[]; directories: string[] }
const emptyPins = (): Pins => ({ sessions: [], directories: [] })
const pinsPath = () =>
  process.env.SESH_PINS_FILE ?? join(process.env.XDG_DATA_HOME ?? join(process.env.HOME ?? "", ".local/share"), "sesh/pins.json")

async function readPins(strict = false): Promise<Pins> {
  try {
    const data = JSON.parse(await readFile(pinsPath(), "utf8")) as Partial<Pins>
    if (!data || !Array.isArray(data.sessions) || !Array.isArray(data.directories) ||
      !data.sessions.every((id) => typeof id === "string") || !data.directories.every((dir) => typeof dir === "string")) {
      throw new Error("invalid pins file")
    }
    return { sessions: data.sessions, directories: data.directories }
  } catch (error) {
    if (strict) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      let absent = false
      try {
        await lstat(pinsPath())
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError
        absent = true
      }
      if (!absent) throw error
    }
    return emptyPins()
  }
}

async function togglePin(kind: keyof Pins, value: string): Promise<Pins> {
  const file = pinsPath()
  await mkdir(dirname(file), { recursive: true })
  const lock = `${file}.lock`
  let locked = false
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      await mkdir(lock)
      locked = true
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      // Only the owner removes a lock; stale reclamation can race a new owner.
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  if (!locked) throw new Error(`pins lock is busy: ${lock}; if it persists, stop all sesh pickers and OpenCode instances before removing this lock directory`)
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`
  try {
    await writeFile(join(lock, "pid"), `${process.pid}\n`)
    const next = await readPins(true)
    next[kind] = next[kind].includes(value) ? next[kind].filter((item) => item !== value) : [...next[kind], value]
    await writeFile(tmp, JSON.stringify(next) + "\n", { mode: 0o600 })
    await rename(tmp, file)
    return next
  } finally {
    await unlink(tmp).catch(() => {})
    await unlink(join(lock, "pid")).catch(() => {})
    await rmdir(lock).catch(() => {})
  }
}

function pinnedFirst(entries: Entry[], pins: Pins): Entry[] {
  const sessions = new Set(pins.sessions)
  const directories = new Set(pins.directories)
  return [...entries].sort((a, b) => {
    const aRank = sessions.has(a.id) ? 2 : directories.has(a.dir) ? 1 : 0
    const bRank = sessions.has(b.id) ? 2 : directories.has(b.dir) ? 1 : 0
    return bRank - aRank || b.updated - a.updated
  })
}

// Sessions panel: an opencode-native session switcher in two parts.
//
// 1. Sidebar (always visible): a compact recent-sessions section appended to
//    the native sidebar via the `sidebar_content` slot. Native session_list
//    (<leader>l) is left untouched; this complements it with a cross-project
//    view. Rows are display-only; option+o opens the full picker.
// 2. Picker (option+o, `/sesh`, command palette): an xlarge grouped picker over
//    every session across all project directories, newest first.
//
// `/sesh` is registered by this plugin (a markdown command cannot open the
// dialog). Native `/sessions` and session_list (<leader>l) stay untouched.
const BASE_MODE = "base"
const POLL_MS = 15_000

function shortDir(dir: string, home: string): string {
  if (!dir || dir === "/") return "other"
  const pretty = home && dir.startsWith(home + "/") ? "~" + dir.slice(home.length) : dir
  return pretty.replace(/\/+$/, "").split("/").pop() || "other"
}

function prettyDir(dir: string, home: string): string {
  if (!dir) return "other"
  if (home && dir === home) return "~"
  const pretty = home && dir.startsWith(home + "/") ? "~" + dir.slice(home.length) : dir.replace(/\/+$/, "")
  const parts = pretty.split("/").filter(Boolean)
  if (parts.length <= 3) return pretty
  return "…/" + parts.slice(-2).join("/")
}

function truncateCells(text: string, width: number): string {
  if (width <= 0) return ""
  if (stringWidth(text) <= width) return text
  let fitted = ""
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
    if (stringWidth(fitted + segment + "…") > width) break
    fitted += segment
  }
  return fitted + "…"
}

// A directory shortened to `width` columns without ever cutting its last
// segment short while any room remains: leading segments go first ("…/a/b",
// then "…/b"), and only a last segment wider than the column ends in "…".
function fitDir(dir: string, home: string, width: number): string {
  if (width <= 0) return ""
  const pretty = prettyDir(dir, home)
  if (stringWidth(pretty) <= width) return pretty
  const parts = pretty.split("/").filter((part) => part && part !== "…")
  const last = parts.at(-1) ?? pretty
  for (let keep = parts.length - 1; keep >= 2; keep--) {
    const candidate = `…/${parts.slice(-keep).join("/")}`
    if (stringWidth(candidate) <= width) return candidate
  }
  if (stringWidth(last) + 2 <= width) return `…/${last}`
  return truncateCells(last, width)
}

// Home rows show a directory's last segment; distinct directories that share
// one also show their parent (`a/app`, `b/app`).
function homeDirLabels(dirs: string[], home: string): Map<string, string> {
  const unique = [...new Set(dirs)]
  const short = (dir: string) => (home && dir === home ? "~" : shortDir(dir, home))
  return new Map(unique.map((dir) => {
    const label = short(dir)
    const clash = unique.some((other) => other !== dir && short(other) === label)
    const parts = dir.replace(/\/+$/, "").split("/").filter(Boolean)
    return [dir, clash && parts.length >= 2 ? parts.slice(-2).join("/") : label]
  }))
}

function ago(ms: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000))
  if (s < 60) return "now"
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

function truncate(text: string, width: number): string {
  if (width <= 0) return ""
  if (text.length <= width) return text
  return text.slice(0, width - 1) + "…"
}

// Sidebar and home rows should read at a similar length. The sidebar title
// column is ~2 chars narrower than the group column (status dot + timestamp),
// so cap it a bit lower to guarantee separation.
const SIDEBAR_TITLE_WIDTH = 27
const SIDEBAR_GROUP_WIDTH = 30
const HOME_TITLE_MIN = 20
const HOME_DIR_MIN = 8
const HOME_TITLE = "Recent sessions"
const HOME_HINT = " (option+o all)"
const HOME_SEARCH_LABEL = "search…"
const HOME_DIR_MAX = 23
const HOME_AGE_WIDTH = 4
const HOME_ARMED_LABEL = "option+d again"
const HOME_ARMED_SHORT = "delete?"
// An armed row must still say which session it deletes.
const HOME_ARMED_TITLE_MIN = 10

function armedLabel(width: number): string {
  return truncate(width > HOME_ARMED_LABEL.length ? HOME_ARMED_LABEL : HOME_ARMED_SHORT, width)
}

// Typing appends, so a query wider than its box shows its end.
function queryTail(query: string, width: number): string {
  if (width <= 0) return ""
  return query.length <= width ? query : "…" + query.slice(query.length - width + 1)
}

// The sidebar lists every session (newest first, pins ahead) and fills
// whatever vertical space it gets: overflow scrolls inside the stretched
// scrollbox. The picker (option+o) remains the place for transcript search.

type TypedKey = {
  sequence: string
  ctrl: boolean
  meta: boolean
  super?: boolean
  capsLock?: boolean
  preventDefault(): void
  stopPropagation(): void
}

// The event's `sequence` is the typed text in every keyboard mode and layout,
// which per-key bindings cannot match (the keymap normalizes names, kitty
// reports shifted symbols as base key + shift, OpenCode splits bindings on ",").
function typedText(event: TypedKey): string | undefined {
  if (event.ctrl || event.meta || event.super) return undefined
  const text = event.sequence
  if (!text || /[\u0000-\u001f\u007f]/.test(text)) return undefined
  // Kitty with Caps Lock reports the lowercase letter and only flags the lock.
  return event.capsLock && /^[a-z]$/.test(text) ? text.toUpperCase() : text
}

// Prepended so printable keys never reach the keymap (stopPropagation) or the
// focused composer (preventDefault); control keys stay in the keymap layer.
// While a delete is armed, y/n go to the keymap to answer it and other text is
// dropped, so it neither edits the query nor leaks into the composer.
function captureSearchInput(renderer: TuiPluginApi["renderer"], append: (input: string) => void, armed?: () => boolean): () => void {
  const listener = (event: TypedKey) => {
    const text = typedText(event)
    if (text === undefined) return
    const confirming = armed?.()
    if (confirming && (text === "y" || text === "n")) return
    event.preventDefault()
    event.stopPropagation()
    if (!confirming) append(text)
  }
  renderer.keyInput.prependListener("keypress", listener)
  return () => renderer.keyInput.off("keypress", listener)
}

function searchBindings(append: (input: string) => void, exit: () => void) {
  return [
    { key: "backspace", preventDefault: true, cmd: () => append("\b") },
    { key: "escape", preventDefault: true, cmd: exit },
  ]
}

const rootMouseHandlers = new Set<() => void>()
let rootMouseInstalled = false
let removeRootMouse: (() => void) | undefined
const ROOT_MOUSE = Symbol.for("opencode-sesh.root-mouse")

function ensureRootMouse(renderer: TuiPluginApi["renderer"]) {
  if (rootMouseInstalled || !renderer?.root) return
  rootMouseInstalled = true
  const root = renderer.root as unknown as {
    onMouseDown?: (event: unknown) => void
    _mouseListeners?: { down?: (event: unknown) => void }
    [ROOT_MOUSE]?: Set<() => void>
  }
  if (!root[ROOT_MOUSE]) {
    const handlers = new Set<() => void>()
    root[ROOT_MOUSE] = handlers
    const previous = root._mouseListeners?.down
    root.onMouseDown = (event) => {
      previous?.(event)
      for (const handler of [...handlers]) handler()
    }
  }
  const dispatch = () => {
    for (const handler of [...rootMouseHandlers]) handler()
  }
  root[ROOT_MOUSE].add(dispatch)
  removeRootMouse = () => {
    root[ROOT_MOUSE]?.delete(dispatch)
    rootMouseHandlers.clear()
    rootMouseInstalled = false
  }
}

type Entry = { id: string; title: string; dir: string; group: string; updated: number }
type EntryResult = { entries: Entry[]; truncated: boolean }
type SidebarMarker = "current" | "running" | "idle"

const LEFT_BUTTON = 0
const RIGHT_BUTTON = 2

// Keymap layers consume their keys before this listener runs, so an unhandled
// keypress is composer typing: drop hover shortcuts so a pointer resting on a
// row stops shadowing composer keys such as Option-D.
function releaseHoverOnTyping(renderer: TuiPluginApi["renderer"], release: () => void) {
  const listener = (event: { defaultPrevented: boolean }) => {
    if (!event.defaultPrevented) release()
  }
  renderer.keyInput.on("keypress", listener)
  onCleanup(() => renderer.keyInput.off("keypress", listener))
}

// The message carried by a thrown value or an API error body, as one short line.
function errorReason(error: unknown, depth = 0): string | undefined {
  if (typeof error === "string") {
    const text = error.replace(/\s+/g, " ").trim()
    // A proxy or gateway error page is markup, not a reason.
    if (!text || text.startsWith("<") || /<html|<!doctype/i.test(text)) return undefined
    return truncate(text, 80)
  }
  if (!error || typeof error !== "object" || depth > 3) return undefined
  const body = error as { message?: unknown; data?: unknown; error?: unknown }
  return errorReason(body.message, depth + 1) ?? errorReason(body.data, depth + 1) ?? errorReason(body.error, depth + 1)
}

// A failure toast with the cause appended when there is one.
function withReason(message: string, error: unknown): string {
  const reason = errorReason(error)
  return reason ? `${message}: ${reason}` : message
}

type WorkspaceSession = { id: string; dir: string; title: string }
type WorkspaceCommand = (session: WorkspaceSession) => string[]

// First match wins. Herdr precedes cmux because either can inherit the other's
// variables when one is launched from the other.
const WORKSPACE_BUILTINS: { env: string; argv: WorkspaceCommand }[] = [
  {
    env: "HC_TERMINAL_ID",
    argv: ({ id, dir, title }) => [
      "herdr-app", "do", "space.new",
      JSON.stringify({ name: title, folder: dir || undefined, argv: ["opencode", "--session", id] }),
    ],
  },
  {
    env: "CMUX_WORKSPACE_ID",
    // cmux runs --command through a shell: only the validated id may appear in it.
    argv: ({ id, dir, title }) => [
      "cmux", "new-workspace", "--name", title, "--command", `opencode --session ${id}`, "--focus", "true",
      ...(dir ? ["--cwd", dir] : []),
    ],
  },
]

function isWorkspaceTemplate(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((part) => typeof part === "string") && Boolean(value[0])
}

// The `workspaceCommand` option, else the built-in for the surrounding
// terminal; read at use, never cached. An invalid option counts as unset.
function workspaceCommand(option: unknown): WorkspaceCommand | undefined {
  if (!isWorkspaceTemplate(option)) return WORKSPACE_BUILTINS.find((builtin) => process.env[builtin.env])?.argv
  // One pass per argument, so placeholders inside a value stay literal.
  return (session) => option.map((part) => part.replace(/\{(id|dir|title)\}/g, (_, key: keyof WorkspaceSession) => session[key]))
}

function openInWorkspace(api: TuiPluginApi, entry: Entry) {
  if (!SESSION_ID_PATTERN.test(entry.id)) {
    api.ui.toast({ message: "Invalid session ID", variant: "error" })
    return
  }
  const option = api.options?.workspaceCommand
  const command = workspaceCommand(option)
  if (!command) return
  // A template's {dir} must name a directory; the built-ins omit a missing one.
  const dir = entry.dir || (isWorkspaceTemplate(option) ? api.state.path.directory : "")
  const [program, ...args] = command({ id: entry.id, dir, title: entry.title || entry.id })
  const failed = (error: unknown) => api.ui.toast({ message: withReason(`Could not open a workspace with ${program}`, error), variant: "error" })
  try {
    const child = spawn(program, args, { stdio: "ignore" })
    child.on("error", failed)
    child.on("exit", (code) => {
      if (code) api.ui.toast({ message: `Could not open a workspace: ${program} exited with code ${code}`, variant: "error" })
    })
  } catch (error) {
    failed(error)
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

function copyResumeCommand(api: TuiPluginApi, entry: Entry) {
  if (!SESSION_ID_PATTERN.test(entry.id)) {
    api.ui.toast({ message: "Invalid session ID", variant: "error" })
    return
  }
  const resume = `opencode --session ${entry.id}`
  const copied = api.renderer.copyToClipboard(entry.dir ? `cd ${shellQuote(entry.dir)} && ${resume}` : resume)
  api.ui.toast(copied
    ? { message: "Copied resume command", variant: "success" }
    : { message: "Could not copy: the terminal does not support clipboard writes", variant: "error" })
}

type MenuAction = "open" | "preview" | "workspace" | "copy" | "fork" | "rename" | "pin" | "archive" | "delete" | "confirm" | "cancel"
type MenuItem = { id: MenuAction; label: string }
type MenuState = { entry: Entry; x: number; y: number; items: MenuItem[]; index: number; confirming: boolean }
type MenuLayer = {
  mode: "base" | "modal"
  priority: number
  bindings: { key: string; desc: string; preventDefault: boolean; cmd: () => void }[]
}
type ContextMenuHost = {
  // Dialogs own input in modal mode, so the picker's menu registers there.
  mode?: MenuLayer["mode"]
  registerLayer: (layer: MenuLayer) => () => void
  actions: Record<"open" | "preview" | "workspace" | "copy" | "fork" | "rename" | "pin" | "archive" | "delete", (entry: Entry) => void>
  pinned: (entry: Entry) => boolean
  workspace: () => boolean
  blocked: () => boolean
  onChange: (state: MenuState | undefined) => void
}

const CONTEXT_MENU_LAYER_PRIORITY = 30
// Verified against OpenCode v2.6.6: the dialog layer is zIndex={3000}
// (packages/tui/src/ui/dialog.tsx#L98,
// https://github.com/anomalyco/opencode/blob/v2.6.6/packages/tui/src/ui/dialog.tsx#L98)
// and OpenCode's own context menus use 2500/2600. The menu must clear the
// dialog (the picker's menu opens over it); toasts set no zIndex. Re-check on
// every OpenCode bump, together with DialogHost in tests/dialog-harness.mjs.
const CONTEXT_MENU_Z_INDEX = 3500

function contextMenuItems(pinned: boolean, workspace: boolean): MenuItem[] {
  return [
    { id: "open", label: "Open" },
    { id: "preview", label: "Preview transcript" },
    workspace
      ? { id: "workspace", label: "Open in new workspace" }
      : { id: "copy", label: "Copy resume command" },
    { id: "fork", label: "Fork" },
    { id: "rename", label: "Rename" },
    { id: "pin", label: pinned ? "Unpin" : "Pin" },
    { id: "archive", label: "Archive" },
    { id: "delete", label: "Delete" },
  ]
}

function contextMenuSize(items: MenuItem[]): { width: number; height: number } {
  return { width: Math.max(...items.map((item) => item.label.length)) + 4, height: items.length + 2 }
}

function contextMenuBox(
  anchor: { x: number; y: number; width: number; height: number },
  cols: number,
  rows: number,
  bounds: { top: number; bottom: number } = { top: 0, bottom: rows },
): { left: number; top: number; width: number; height: number } {
  const width = Math.max(1, Math.min(anchor.width, cols))
  const height = Math.max(1, Math.min(anchor.height, bounds.bottom - bounds.top))
  const left = Math.max(0, Math.min(anchor.x, cols - width))
  const below = anchor.y + 1
  const top = below + height <= bounds.bottom ? below : Math.max(bounds.top, anchor.y - height)
  return { left, top, width, height }
}

// Renderer dimensions as a signal, so dialog layouts re-derive on resize.
// The caller must run `dispose` when its dialog closes.
function trackSize(api: TuiPluginApi) {
  const read = () => ({ width: api.renderer.width, height: api.renderer.height })
  const [size, setSize] = createSignal(read())
  const onResize = () => setSize(read())
  api.renderer.on("resize", onResize)
  return { size, dispose: () => api.renderer.off("resize", onResize) }
}

// The slice of `count` items that fits `rows` lines while keeping `index` in
// view; the whole list when it fits.
function contextMenuWindow(count: number, index: number, rows: number, previousStart = 0): { start: number; size: number } {
  const size = Math.max(1, Math.min(count, rows))
  let start = Math.max(0, Math.min(count - size, previousStart))
  if (index < start) start = index
  else if (index >= start + size) start = index - size + 1
  return { start, size }
}

// The menu's position, kept inside `bounds` (default: the whole terminal). A
// menu squeezed below its bordered height renders borderless.
function createMenuView(
  api: TuiPluginApi,
  state: Accessor<MenuState | undefined>,
  bounds?: () => { top: number; bottom: number } | undefined,
) {
  let previousItems: MenuItem[] | undefined
  let windowStart = 0
  return createMemo(() => {
    const current = state()
    if (!current) {
      previousItems = undefined
      windowStart = 0
      return undefined
    }
    if (current.items !== previousItems) windowStart = 0
    previousItems = current.items
    const { width: cols, height: rows } = api.renderer
    const limit = bounds?.()
    const box = contextMenuBox(
      { x: current.x, y: current.y, ...contextMenuSize(current.items) },
      cols,
      rows,
      limit && { top: Math.max(0, limit.top), bottom: Math.min(rows, limit.bottom) },
    )
    const bordered = box.height >= current.items.length + 2
    // A menu taller than its bounds scrolls its items so the selection stays visible.
    const { start, size } = contextMenuWindow(current.items.length, current.index, bordered ? box.height - 2 : box.height, windowStart)
    windowStart = start
    const hidden = size < current.items.length
    // Scrolled menus widen by two columns for the ▲/▼ hint on their edge rows.
    const wide = hidden ? { ...box, width: Math.min(cols, box.width + 2) } : box
    const placed = { ...wide, left: Math.max(0, Math.min(wide.left, cols - wide.width)) }
    const labelWidth = Math.max(...current.items.map((item) => item.label.length))
    const hint = (shown: number) => {
      const more = (shown === 0 && start > 0 ? 1 : 0) + (shown === size - 1 && start + size < current.items.length ? 2 : 0)
      return more === 3 ? " ↕" : more === 1 ? " ▲" : more === 2 ? " ▼" : hidden ? "  " : ""
    }
    return {
      state: current, box: placed, bordered, start, items: current.items.slice(start, start + size),
      label: (item: MenuItem, shown: number) => (hidden ? item.label.padEnd(labelWidth) : item.label) + hint(shown),
    }
  })
}

function createContextMenu(host: ContextMenuHost) {
  let state: MenuState | undefined
  let dispose: (() => void) | undefined

  const publish = (next: MenuState | undefined) => {
    state = next
    host.onChange(next)
  }

  const close = () => {
    dispose?.()
    dispose = undefined
    if (state) publish(undefined)
  }

  const select = (index: number) => {
    if (!state) return
    const next = Math.max(0, Math.min(state.items.length - 1, index))
    // A still pointer re-fires over events; avoid publishing unchanged selection.
    if (next === state.index) return
    publish({ ...state, index: next })
  }

  const move = (delta: number) => {
    if (!state) return
    const count = state.items.length
    const next = (state.index + delta + count) % count
    if (next === state.index) return
    publish({ ...state, index: next })
  }

  const activate = (index?: number) => {
    if (!state) return
    const current = state
    const item = current.items[index ?? current.index]
    if (!item) return
    if (item.id === "delete") {
      publish({
        ...current,
        confirming: true,
        items: [
          { id: "confirm", label: "Confirm delete" },
          { id: "cancel", label: "Cancel" },
        ],
        index: 1,
      })
      return
    }
    close()
    if (item.id === "confirm") host.actions.delete(current.entry)
    else if (item.id !== "cancel") host.actions[item.id](current.entry)
  }

  const click = (index: number, button?: number) => {
    if ((button ?? LEFT_BUTTON) === LEFT_BUTTON) activate(index)
  }

  const guarded = (run: () => void) => () => {
    if (host.blocked()) close()
    else run()
  }

  const open = (entry: Entry, x: number, y: number) => {
    if (host.blocked()) return
    publish({ entry, x, y, items: contextMenuItems(host.pinned(entry), host.workspace()), index: 0, confirming: false })
    if (dispose) return
    dispose = host.registerLayer({
      mode: host.mode ?? "base",
      priority: CONTEXT_MENU_LAYER_PRIORITY,
      bindings: [
        { key: "up", desc: "Previous menu item", preventDefault: true, cmd: guarded(() => move(-1)) },
        { key: "down", desc: "Next menu item", preventDefault: true, cmd: guarded(() => move(1)) },
        { key: "enter", desc: "Choose menu item", preventDefault: true, cmd: guarded(() => activate()) },
        { key: "escape", desc: "Close menu", preventDefault: true, cmd: close },
      ],
    })
  }

  return { open, close, select, activate, click, current: () => state }
}

type PortalContainer = {
  position?: string
  left?: number
  top?: number
  zIndex?: number
  destroyRecursively?: () => void
}

// Loading-spinner frames for the marker of a session whose agent is working.
const SIDEBAR_SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

// The spinner animates only while a listed session is actually running, so
// an idle list costs no timer and only running rows re-render per frame.
function createSpinner(spinning: () => boolean): () => number {
  const [frame, setFrame] = createSignal(0)
  let timer: ReturnType<typeof setInterval> | undefined
  createEffect(() => {
    if (spinning() && !timer) {
      timer = setInterval(() => setFrame((value) => (value + 1) % SIDEBAR_SPINNER.length), 120)
    } else if (!spinning() && timer) {
      clearInterval(timer)
      timer = undefined
      setFrame(0)
    }
  })
  onCleanup(() => {
    if (timer) clearInterval(timer)
  })
  return frame
}

function newestFirst(entries: Entry[]): Entry[] {
  return [...entries].sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id))
}

// A working agent is the only state the marker displays: everything that
// finished goes back to the neutral row, with the open session marked inside.
function sidebarMarker(current: boolean, live?: string): SidebarMarker {
  if (live === "running" || live === "busy" || live === "retry") return "running"
  return current ? "current" : "idle"
}

const SESSION_PAGE_LIMIT = 200
const SESSION_MAX = 5000

async function fetchEntries(api: TuiPluginApi, active = () => true): Promise<EntryResult> {
  const home = process.env.HOME ?? ""
  if (!active()) return { entries: [], truncated: false }
  const projectResult = await api.client.project.list()
  if ((projectResult as any)?.error) throw (projectResult as any).error
  const projects = ((projectResult?.data ?? projectResult) as Project[]) ?? []
  if (!Array.isArray(projects)) throw new Error("Invalid project list response")
  const projectName = new Map<string, string>(
    projects.map((p) => [p.id, p.name?.trim() || shortDir(p.canonical, home)]),
  )
  const sessions: Session[] = []
  let cursor: string | undefined
  let truncated = false
  for (;;) {
    if (!active()) break
    const result = await api.client.experimental.session.list({
      limit: SESSION_PAGE_LIMIT,
      roots: true,
      ...(cursor === undefined ? {} : { cursor }),
    })
    if ((result as any)?.error) throw (result as any).error
    const page = ((result?.data ?? result) as Session[]) ?? []
    if (!Array.isArray(page)) throw new Error("Invalid session list response")
    if (page.length === 0) break
    sessions.push(...page)
    if (!result.cursor?.next) break
    if (sessions.length >= SESSION_MAX) {
      truncated = true
      break
    }
    const next = result.cursor.next
    if (next === cursor) {
      truncated = true
      break
    }
    cursor = next
  }
  const entries = sessions
    .filter((s) => !s.time?.archived && !s.parentID)
    .sort((a, b) => b.time.updated - a.time.updated)
    .map((s) => {
      const projectLabel = s.projectID ? projectName.get(s.projectID) : undefined
      const sDir = (s as any).directory ?? s.location?.directory ?? ""
      return {
        id: s.id,
        title: s.title?.trim() || "(untitled)",
        dir: sDir,
        group:
          (projectLabel && projectLabel !== "other" ? projectLabel : shortDir(sDir, home)) ||
          "other",
        updated: s.time.updated,
      }
    })
  return { entries, truncated }
}

const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]+$/
const TRANSCRIPT_BATCH = 64
const TRANSCRIPT_BATCH_BYTES = 8 * 1024 * 1024
const SIGNATURE_CHUNK = 500
const REMOTE_CONCURRENCY = 8

type IndexProgress = { indexed: number; total: number; complete: boolean }

const nextTick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

let resolvedDbPath: string | undefined

function resolveDbPath(): string {
  if (process.env.SESH_DB) return process.env.SESH_DB
  if (resolvedDbPath) return resolvedDbPath
  const home = process.env.HOME ?? ""
  const dataHome = process.env.XDG_DATA_HOME ?? `${home}/.local/share`
  const xdgPath = `${dataHome}/opencode/opencode.db`
  if (existsSync(xdgPath)) return resolvedDbPath = xdgPath
  try {
    const result = spawnSync(process.env.SESH_OPENCODE ?? "opencode", ["debug", "paths"], { encoding: "utf8" })
    const match = result.stdout?.match(/^db\s+(.+)$/m)
    if (result.status === 0 && match && existsSync(match[1].trimEnd())) return resolvedDbPath = match[1].trimEnd()
  } catch {}
  return xdgPath
}

async function openTranscriptDb(): Promise<any | undefined> {
  try {
    // @ts-ignore - bun:sqlite ships with the Bun runtime (verified); no type package installed
    const sqlite: any = await import("bun:sqlite")
    if (typeof sqlite?.Database !== "function") return undefined
    return new sqlite.Database(resolveDbPath(), { readonly: true })
  } catch {
    return undefined
  }
}

// Runs in a blob Worker so slow queries never block the TUI thread. The
// connection opens on the first request and stays open; `loadSqlite` is
// injected only by tests.
const DB_WORKER_SOURCE = `
let opening
const load = typeof loadSqlite === "function" ? loadSqlite : () => import("bun:sqlite")
const open = (path) => opening ??= load().then((sqlite) => new sqlite.Database(path, { readonly: true }), (error) => { opening = undefined; throw error })
self.onmessage = async (event) => {
  const { id, path, sql, params } = event.data
  try {
    const db = await open(path)
    self.postMessage({ id, rows: db.query(sql).all(...(params ?? [])) })
  } catch (error) {
    self.postMessage({ id, error: String(error?.message ?? error) })
  }
}`

const DB_QUERY_TIMEOUT_MS = 30000

type DbRun = (sql: string, params?: unknown[]) => Promise<unknown[]>

function createDbWorker(): any {
  return new (globalThis as any).Worker(URL.createObjectURL(new Blob([DB_WORKER_SOURCE], { type: "text/javascript" })))
}

// Read-only queries against the local store, served by one lazily started
// worker. Any failure (no worker, no bun:sqlite, query error, timeout) rejects;
// a timeout or worker error discards the worker so the next call starts afresh.
// `close` is final: later calls reject and never start a worker.
function createDbClient(createWorker: () => any = createDbWorker, timeoutMs = DB_QUERY_TIMEOUT_MS) {
  type Pending = { resolve: (rows: unknown[]) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  let worker: any
  let nextId = 0
  let closed = false
  const pending = new Map<number, Pending>()
  const reset = (error: Error) => {
    const dead = worker
    worker = undefined
    try { dead?.terminate() } catch {}
    const requests = [...pending.values()]
    pending.clear()
    for (const request of requests) {
      clearTimeout(request.timer)
      request.reject(error)
    }
  }
  const start = () => {
    const created = createWorker()
    created.onmessage = (event: any) => {
      const { id, rows, error } = event?.data ?? {}
      const request = pending.get(id)
      if (!request) return
      pending.delete(id)
      clearTimeout(request.timer)
      if (typeof error === "string") request.reject(new Error(error))
      else request.resolve(Array.isArray(rows) ? rows : [])
    }
    created.onerror = (event: any) => {
      event?.preventDefault?.()
      if (worker === created) reset(new Error(String(event?.message ?? "local store worker failed")))
    }
    created.unref?.()
    return created
  }
  const run: DbRun = (sql, params = []) =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error("local store closed"))
        return
      }
      try {
        worker ??= start()
      } catch (error) {
        reject(error)
        return
      }
      const id = ++nextId
      const timer = setTimeout(() => reset(new Error("local store query timed out")), timeoutMs)
      ;(timer as any).unref?.()
      pending.set(id, { resolve, reject, timer })
      try {
        worker.postMessage({ id, path: resolveDbPath(), sql, params })
      } catch (error) {
        reset(error as Error)
      }
    })
  return { run, close: () => { closed = true; reset(new Error("local store closed")) } }
}

// Each plugin setup installs its own client and closes only that one on
// dispose: a reload reuses this module instance.
let dbClient = createDbClient()

type SessionSnapshot = { entries: Entry[]; waiting: Map<string, string>; running: Set<string>; failed: boolean }

function createSessionPoll(api: TuiPluginApi, refreshPins: () => void) {
  // Listener -> whether it reads `snapshot.waiting`. The needs-input query
  // costs worker CPU on every poll, so it only runs while such a listener exists.
  const listeners = new Map<(snapshot: SessionSnapshot) => void, boolean>()
  let snapshot: SessionSnapshot = { entries: [], waiting: new Map(), running: new Set(), failed: false }
  let clock: ReturnType<typeof setInterval> | undefined
  let inFlight: Promise<void> | undefined
  // Whether `snapshot.waiting` came from a poll that ran the query; a poll
  // without waiting listeners clears it so a later subscriber never sees a stale set.
  let waitingLoaded = false
  // Only an already-running poll can carry a pre-delete or pre-rename snapshot.
  const deleted = new Set<string>()
  const renamed = new Map<string, string>()
  const active = () => listeners.size > 0
  const wantsWaiting = () => [...listeners.values()].some(Boolean)
  const load = () => {
    if (inFlight || !active()) return
    inFlight = (async () => {
      refreshPins()
      try {
        const result = await fetchEntries(api, active)
        if (!active()) return
        const previous = new Map(snapshot.entries.map((entry) => [entry.id, entry]))
        const visible = deleted.size ? result.entries.filter((entry) => !deleted.has(entry.id)) : result.entries
        const entries = visible.map((listed) => {
          const title = renamed.get(listed.id)
          const entry = title === undefined ? listed : { ...listed, title }
          const old = previous.get(entry.id)
          return old && old.title === entry.title && old.dir === entry.dir && old.group === entry.group && old.updated === entry.updated ? old : entry
        })
        const unchanged = entries.length === snapshot.entries.length && entries.every((entry, i) => entry === snapshot.entries[i])
        snapshot = { ...snapshot, entries: unchanged ? snapshot.entries : entries, failed: false }
      } catch (error) {
        if (!snapshot.failed && snapshot.entries.length > 0) {
          api.ui.toast({ message: withReason("Could not refresh sessions; showing the last known list", error), variant: "warning" })
        }
        snapshot = { ...snapshot, failed: true }
      }
      if (!active()) return
      try {
        const running = await queryRunningIds(dbClient.run)
        const same = running.size === snapshot.running.size && [...running].every((id) => snapshot.running.has(id))
        if (!same) snapshot = { ...snapshot, running }
      } catch {
        // Keep the previous running set when the local store is unavailable.
      }
      if (!active()) return
      if (wantsWaiting()) {
        try {
          const waiting = await queryWaitingIds(dbClient.run, api.state.session.isWorking)
          if (wantsWaiting()) {
            snapshot = { ...snapshot, waiting }
            waitingLoaded = true
          }
        } catch {
          // Keep the previous waiting set when the local store is unavailable.
        }
      } else if (!wantsWaiting()) {
        snapshot = { ...snapshot, waiting: new Map() }
        waitingLoaded = false
      }
      for (const listener of [...listeners.keys()]) listener(snapshot)
    })().finally(() => { deleted.clear(); renamed.clear(); inFlight = undefined })
  }
  const subscribe = (listener: (snapshot: SessionSnapshot) => void, options: { waiting?: boolean } = {}) => {
    const needsWaiting = options.waiting === true
    listeners.set(listener, needsWaiting)
    listener(snapshot)
    if (!clock) {
      load()
      clock = setInterval(load, POLL_MS)
    } else if (needsWaiting && !waitingLoaded) {
      load()
    }
    return () => {
      listeners.delete(listener)
      if (!active() && clock) {
        clearInterval(clock)
        clock = undefined
      }
    }
  }
  subscribe.forget = (id: string) => {
    if (inFlight) deleted.add(id)
    if (!snapshot.entries.some((entry) => entry.id === id)) return
    snapshot = { ...snapshot, entries: snapshot.entries.filter((entry) => entry.id !== id) }
    for (const listener of [...listeners.keys()]) listener(snapshot)
  }
  subscribe.rename = (id: string, title: string) => {
    if (inFlight) renamed.set(id, title)
    snapshot = { ...snapshot, entries: snapshot.entries.map((entry) => entry.id === id ? { ...entry, title } : entry) }
    for (const listener of [...listeners.keys()]) listener(snapshot)
  }
  return subscribe
}

function costRowsQuery(cutoff: number, includeLegacy: boolean): string {
  const legacy = includeLegacy ? `UNION ALL
SELECT s.directory, s.id AS session_id, m.time_created, m.data
FROM message m JOIN session s ON s.id = m.session_id
WHERE json_extract(m.data, '$.role') = 'assistant'
  AND NOT EXISTS (SELECT 1 FROM session_v2 v WHERE v.id = s.id)` : ""
  return `WITH costs AS (
SELECT s.directory, s.id AS session_id, m.time_created, m.data
FROM session_message m JOIN session_v2 s ON s.id = m.session_id
WHERE m.type = 'assistant'
${legacy}
)
SELECT m.directory AS directory,
  ROUND(SUM(CASE WHEN m.time_created >= ${cutoff} THEN COALESCE(json_extract(m.data, '$.cost'), 0) ELSE 0 END), 4) AS window_cost,
  ROUND(SUM(COALESCE(json_extract(m.data, '$.cost'), 0)), 4) AS lifetime_cost,
  COUNT(DISTINCT m.session_id) AS sessions
FROM costs m
WHERE json_extract(m.data, '$.cost') IS NOT NULL
GROUP BY m.directory
ORDER BY lifetime_cost DESC`
}

// NEEDS_INPUT_SQL: sessions waiting on the user (shared heuristic — keep in
// sync with bin/sesh-waiting.sh). A session waits when it is not archived,
// is not a child (subagent) session, and either has an unanswered `question`
// tool part or a `tool` part still marked running older than STUCK_AFTER_MS
// with no message activity in the session or its direct children since then (a
// long-running subagent/shell tool with recent activity is not stuck; V2
// resumes interrupted runs server-side, so `running` with no activity means
// orphaned or awaiting approval). Server-independent on purpose: the TUI
// sync layer only sees permission/question state for sessions owned by the
// current server, which is invisible cross-project.
// Only a turn in flight can be waiting (time_suspended is set while a turn runs
// and a question/permission prompt keeps it running), so message payloads are
// scanned only for those candidate sessions. Databases without the in-flight
// columns scan every assistant message.
const STUCK_AFTER_MS = 600000
const IN_FLIGHT_COLUMNS = ["time_busy", "time_idle", "time_suspended"]
const CANDIDATES_CTE = `cand AS (
  SELECT id FROM session_v2
  WHERE time_suspended IS NOT NULL AND parent_id IS NULL AND COALESCE(time_archived, 0) = 0
    AND time_busy > COALESCE(time_idle, 0)
), `
// Newer databases keep assistant content in session_part, older ones inline in
// data.content. With `parts`, `sessionFilter` (and its parameters) appears twice.
const LIVE_TOOLS_CTE = (sessionFilter: string, prefilter: boolean, parts: boolean) => `
WITH ${prefilter ? CANDIDATES_CTE : ""}live AS (
  SELECT m.session_id AS session_id, m.seq AS seq,
    json_extract(c.value, '$.name') AS name,
    json_extract(c.value, '$.state.status') AS status,
    COALESCE(json_extract(c.value, '$.time.created'), m.time_created) AS created
  FROM session_message m, json_each(m.data, '$.content') c
  WHERE m.type = 'assistant'
    AND (m.data LIKE '%"status":"running"%' OR m.data LIKE '%"status":"pending"%')
    AND json_extract(c.value, '$.type') = 'tool'
    AND json_extract(c.value, '$.state.status') IN ('pending', 'running')${sessionFilter}${
      prefilter ? "\n    AND m.session_id IN (SELECT id FROM cand)" : ""
    }${parts ? `
  UNION ALL
  SELECT m.session_id, m.seq,
    json_extract(p.data, '$.name'),
    json_extract(p.data, '$.state.status'),
    COALESCE(json_extract(p.data, '$.time.created'), p.time_created)
  FROM session_message m JOIN session_part p ON p.message_id = m.id
  WHERE m.type = 'assistant' AND p.type = 'tool'
    AND CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.state.status') END IN ('pending', 'running')${sessionFilter}${
      prefilter ? "\n    AND m.session_id IN (SELECT id FROM cand)" : ""
    }` : ""}
)`
const QUESTION_OPEN = `live.name = 'question'
  AND NOT EXISTS (
    SELECT 1 FROM session_message u
    WHERE u.session_id = live.session_id AND u.type = 'user' AND u.seq > live.seq)`
const NO_RECENT_ACTIVITY = (sessionIdExpr: string, stuckBefore: number) => `NOT EXISTS (
      SELECT 1 FROM session_message r JOIN session_v2 f ON f.id = r.session_id
      WHERE (f.id = ${sessionIdExpr} OR f.parent_id = ${sessionIdExpr}) AND r.time_updated >= ${stuckBefore})`
const NEEDS_INPUT_SQL = (stuckBefore: number, prefilter: boolean, parts: boolean) => `${LIVE_TOOLS_CTE("", prefilter, parts)}
SELECT s.id AS id,
  CASE WHEN EXISTS (SELECT 1 FROM live WHERE live.session_id = s.id AND ${QUESTION_OPEN})
    THEN 'question' ELSE 'stuck' END AS reason
FROM session_v2 s
WHERE COALESCE(s.time_archived, 0) = 0
  AND s.parent_id IS NULL
  AND (EXISTS (SELECT 1 FROM live WHERE live.session_id = s.id AND ${QUESTION_OPEN})
    OR (EXISTS (
      SELECT 1 FROM live
      WHERE live.session_id = s.id AND live.status = 'running' AND live.created < ${stuckBefore})
      AND ${NO_RECENT_ACTIVITY("s.id", stuckBefore)}))
ORDER BY s.time_updated DESC`

function columnProbe(table: string, columns: string[]): (run: DbRun) => Promise<boolean> {
  const support = new WeakMap<DbRun, Promise<boolean>>()
  return (run) => {
    let known = support.get(run)
    if (!known) {
      known = run(`SELECT name FROM pragma_table_info('${table}')`).then(
        (rows) => {
          const names = new Set((rows as { name?: unknown }[]).map((row) => row?.name))
          return columns.every((name) => names.has(name))
        },
        () => {
          support.delete(run)
          return false
        },
      )
      support.set(run, known)
    }
    return known
  }
}
const hasInFlightColumns = columnProbe("session_v2", IN_FLIGHT_COLUMNS)
const hasSessionParts = columnProbe("session_part", ["message_id", "ordinal", "type", "data"])

type SessionData = Pick<Plugin.Context["data"]["session"], "status" | "family" | "permission" | "form">

// The database cannot tell a long, quiet tool call from an orphaned one. The
// host can: its run is live and nothing in the session's family awaits a reply.
// Any doubt (another process's run, a failed lookup) returns false.
async function isWorkingHere(data: SessionData, id: string): Promise<boolean> {
  try {
    if (data.status(id) !== "running") return false
    const pending = await Promise.all([...new Set([id, ...data.family(id)])].map(async (member) => {
      await Promise.all([data.permission.sync(member), data.form.sync(member)])
      return Boolean(data.permission.list(member)?.length || data.form.list(member)?.length)
    }))
    return !pending.includes(true) && data.status(id) === "running"
  } catch {
    return false
  }
}

async function queryWaitingIds(run: DbRun, isWorking?: (id: string) => Promise<boolean>): Promise<Map<string, string>> {
  const rows = (await run(NEEDS_INPUT_SQL(Date.now() - STUCK_AFTER_MS, await hasInFlightColumns(run), await hasSessionParts(run)))) as {
    id: unknown
    reason: unknown
  }[]
  const out = new Map<string, string>()
  for (const row of rows) {
    if (
      typeof row?.id === "string" &&
      SESSION_ID_PATTERN.test(row.id) &&
      (row.reason === "question" || row.reason === "stuck")
    ) {
      if (row.reason === "stuck" && (await isWorking?.(row.id))) continue
      out.set(row.id, row.reason)
    }
  }
  return out
}

// Root sessions with a turn in flight and activity (in them or their direct
// children) within STUCK_AFTER_MS. Covers sessions run by other OpenCode
// processes, which the host's live store never sees; a crashed run stops
// counting once it goes quiet, where the needs-input heuristic takes over.
const RUNNING_SQL = (activeAfter: number) => `WITH cand AS (
  SELECT id, time_busy FROM session_v2
  WHERE parent_id IS NULL AND COALESCE(time_archived, 0) = 0
    AND time_busy > COALESCE(time_idle, 0)
)
SELECT c.id AS id FROM cand c
WHERE c.time_busy >= ${activeAfter} OR NOT ${NO_RECENT_ACTIVITY("c.id", activeAfter)}`

async function queryRunningIds(run: DbRun): Promise<Set<string>> {
  if (!(await hasInFlightColumns(run))) return new Set()
  const rows = (await run(RUNNING_SQL(Date.now() - STUCK_AFTER_MS))) as { id: unknown }[]
  return new Set(rows.flatMap((row) => (typeof row?.id === "string" && SESSION_ID_PATTERN.test(row.id) ? [row.id] : [])))
}

// The live store is authoritative (and instant) for a session this process ran
// until the polled DB set also reports it idle; the DB set covers the rest,
// including a session later resumed in another process.
function createRunningState(status: (id: string) => string | undefined, polled: () => Set<string>) {
  const ownedHere = new Set<string>()
  return (id: string): boolean => {
    let live: string | undefined
    try {
      live = status(id)
    } catch {}
    if (sidebarMarker(false, live) === "running") {
      ownedHere.add(id)
      return true
    }
    const inDb = polled().has(id)
    if (!inDb) ownedHere.delete(id)
    return inDb && !ownedHere.has(id)
  }
}

type WaitingDetail = { reason: "question" | "stuck"; since?: number }

// The shared needs-input query decides *which* sessions are waiting. Read the
// oldest still-unanswered question or stuck tool for each result so triage can
// show how long it has waited, rather than its last (unrelated) update time.
async function queryWaitingDetails(run: DbRun, isWorking?: (id: string) => Promise<boolean>): Promise<Map<string, WaitingDetail>> {
  const reasons = await queryWaitingIds(run, isWorking)
  const details = new Map<string, WaitingDetail>(
    [...reasons].map(([id, reason]) => [id, { reason: reason as WaitingDetail["reason"] }]),
  )
  const ids = [...details.keys()]
  const cutoff = Date.now() - STUCK_AFTER_MS
  const parts = await hasSessionParts(run)
  for (let i = 0; i < ids.length; i += 200) {
    const batch = ids.slice(i, i + 200)
    const rows = (await run(`${LIVE_TOOLS_CTE(` AND m.session_id IN (${batch.map(() => "?").join(",")})`, false, parts)}
SELECT live.session_id AS id,
  MIN(CASE WHEN ${QUESTION_OPEN} THEN live.created END) AS question_since,
  MIN(CASE WHEN live.status = 'running' AND live.created < ${cutoff} THEN live.created END) AS stuck_since
FROM live
GROUP BY live.session_id`, parts ? [...batch, ...batch] : batch)) as { id: string; question_since: number | null; stuck_since: number | null }[]
    for (const row of rows) {
      const detail = details.get(row.id)
      if (!detail) continue
      const since = detail.reason === "question" ? row.question_since : row.stuck_since
      if (typeof since === "number") detail.since = since
    }
  }
  return details
}

// Text parts only, extracted inside SQLite so tool and reasoning payloads never
// reach the caller. The CASE guards keep json_extract away from malformed rows
// and non-object parts, which SQL AND ordering alone would not.
// `messages` adds the message id and role, for previews.
function transcriptTextQuery(count: number, parts: boolean, messages = false): string {
  const placeholders = Array.from({ length: count }, () => "?").join(",")
  return `WITH msg AS (
  SELECT session_id AS sid, seq, rowid AS rid, type,${parts ? " id," : ""} CASE WHEN json_valid(data) THEN data END AS doc
  FROM session_message
  WHERE session_id IN (${placeholders}) AND type IN ('user', 'assistant')
), parts AS (
  SELECT sid, seq, rid, type, 0 AS part,
    CASE WHEN json_type(doc, '$.text') = 'text' THEN json_extract(doc, '$.text') END AS text
  FROM msg
  UNION ALL
  SELECT msg.sid, msg.seq, msg.rid, msg.type, 1 + item.key AS part,
    CASE WHEN item.type = 'object' THEN
      CASE WHEN json_extract(item.value, '$.type') = 'text' AND json_type(item.value, '$.text') = 'text'
        THEN json_extract(item.value, '$.text') END
    END AS text
  FROM msg, json_each(msg.doc, '$.content') AS item
  WHERE json_type(msg.doc, '$.content') = 'array'${parts ? `
  UNION ALL
  SELECT msg.sid, msg.seq, msg.rid, msg.type, 1 + p.ordinal AS part,
    CASE WHEN json_valid(p.data) THEN
      CASE WHEN json_type(p.data, '$.text') = 'text' THEN json_extract(p.data, '$.text') END
    END AS text
  FROM msg JOIN session_part p ON p.message_id = msg.id
  WHERE msg.type = 'assistant' AND p.type = 'text'` : ""}
)
SELECT sid,${messages ? " rid, type AS role," : ""} text FROM parts WHERE text IS NOT NULL AND text <> '' ORDER BY sid, seq, rid, part`
}

// Transcript text per session for the plugin lifetime; memory only, so
// conversation text is never written anywhere. `sig` identifies the extracted
// state of the session (see transcriptSignatureQuery).
const transcriptCache = new Map<string, { sig: string; text: string }>()
const clearTranscriptCache = () => transcriptCache.clear()

// Cheap change detector mirroring the fzf extraction cache: message count and
// latest message timestamp, plus the payload size that bounds extraction
// batches. octet_length() reads the stored size, never the payload; length()
// would read every payload to count characters.
function transcriptSignatureQuery(count: number, parts: boolean): string {
  const placeholders = Array.from({ length: count }, () => "?").join(",")
  return `SELECT session_id AS sid, COUNT(*) AS n, MAX(time_updated) AS m, SUM(octet_length(data))${parts ? ` + COALESCE((
  SELECT SUM(octet_length(p.data)) FROM session_part p
  WHERE p.session_id = session_message.session_id AND p.type = 'text'), 0)` : ""} AS bytes
FROM session_message
WHERE session_id IN (${placeholders}) AND type IN ('user', 'assistant')
GROUP BY session_id`
}

type TranscriptSignature = { n: number; m: number; bytes: number }

// Index titles/directories immediately, then add transcript text progressively
// in batches so the render thread can breathe. Covers every entry, not a fixed
// newest window; `onProgress` lets the picker show coverage. Local extraction
// runs through `run` (the worker client) and returns text only; sessions whose
// signature is unchanged reuse their cached text, and extraction batches are
// bounded by session count and payload bytes.
async function buildSearchIndex(
  api: TuiPluginApi,
  entries: Entry[],
  onProgress?: (progress: IndexProgress, index: Map<string, string>) => void,
  active = () => true,
  run: DbRun = dbClient.run,
  cache = transcriptCache,
): Promise<Map<string, string>> {
  const index = new Map<string, string>()
  for (const entry of entries) {
    index.set(entry.id, `${entry.title} ${entry.dir}`)
  }
  const ids = entries.map((entry) => entry.id).filter((id) => SESSION_ID_PATTERN.test(id))
  const remaining = new Set(ids)
  const total = ids.length
  let indexed = 0
  const report = (complete: boolean) => { if (active()) onProgress?.({ indexed, total, complete }, index) }
  report(false)

  if (!active()) return index
  let signatures: Map<string, TranscriptSignature> | undefined = new Map()
  try {
    const parts = await hasSessionParts(run)
    if (!active()) return index
    // `entries` must be the full session list: sessions missing from it are pruned.
    const idSet = new Set(ids)
    for (const sid of cache.keys()) if (!idSet.has(sid)) cache.delete(sid)
    // Undefined when the signature query fails (octet_length needs SQLite
    // >= 3.43, and macOS Bun uses the system SQLite): extract everything
    // locally, batched by count only, and cache nothing.
    try {
      for (let i = 0; i < ids.length; i += SIGNATURE_CHUNK) {
        const chunk = ids.slice(i, i + SIGNATURE_CHUNK)
        const rows = (await run(transcriptSignatureQuery(chunk.length, parts), chunk)) as (TranscriptSignature & { sid: string })[]
        if (!active()) return index
        for (const row of rows) signatures.set(row.sid, row)
      }
    } catch {
      if (!active()) return index
      signatures = undefined
    }
    const sigs = signatures && new Map(entries.map((entry) => {
      const row = signatures?.get(entry.id)
      return [entry.id, `${entry.updated}:${row?.n ?? 0}:${row?.m ?? 0}:${row?.bytes ?? 0}:${parts}`]
    }))
    const stale: string[] = []
    for (const id of ids) {
      const hit = cache.get(id)
      if (hit && sigs && hit.sig === sigs.get(id)) {
        if (hit.text) index.set(id, `${index.get(id) ?? ""} ${hit.text}`.trim())
        remaining.delete(id)
        indexed += 1
      } else stale.push(id)
    }
    if (indexed > 0) report(false)

    const batches: string[][] = []
    let current: string[] = []
    let currentBytes = 0
    for (const id of stale) {
      const bytes = signatures?.get(id)?.bytes ?? 0
      if (current.length > 0 && (current.length >= TRANSCRIPT_BATCH || currentBytes + bytes > TRANSCRIPT_BATCH_BYTES)) {
        batches.push(current)
        current = []
        currentBytes = 0
      }
      current.push(id)
      currentBytes += bytes
    }
    if (current.length > 0) batches.push(current)

    for (const batch of batches) {
      if (!active()) break
      const rows = (await run(transcriptTextQuery(batch.length, parts), batch)) as { sid: string; text: string }[]
      if (!active()) break
      const texts = new Map<string, string[]>()
      for (const row of rows) {
        const list = texts.get(row.sid)
        if (list) list.push(row.text)
        else texts.set(row.sid, [row.text])
      }
      for (const id of batch) {
        const list = texts.get(id) ?? []
        if (sigs) cache.set(id, { sig: sigs.get(id)!, text: list.join(" ").trim() })
        if (list.length > 0) index.set(id, [index.get(id) ?? "", ...list].join(" ").trim())
        remaining.delete(id)
      }
      indexed += batch.length
      report(false)
      await nextTick()
    }
  } catch {
    // local store unavailable mid-walk; fall back to the remote path below
  }

  if (active() && remaining.size > 0) {
    const updated = new Map(entries.map((entry) => [entry.id, entry.updated]))
    let attempted = 0
    await buildSearchIndexRemote(api, [...remaining], index, (ok) => {
      attempted += 1
      if (ok) indexed += 1
      if (attempted % TRANSCRIPT_BATCH === 0) report(false)
    }, active, updated, signatures)
  }
  report(true)
  return index
}

async function buildSearchIndexRemote(
  api: TuiPluginApi,
  ids: string[],
  index: Map<string, string>,
  onEach: (indexed: boolean) => void,
  active: () => boolean,
  updated: Map<string, number>,
  signatures?: Map<string, TranscriptSignature>,
): Promise<void> {
  const home = process.env.HOME ?? ""
  const cacheDir = process.env.SESH_CACHE_DIR ?? `${process.env.XDG_CACHE_HOME ?? `${home}/.cache`}/sesh`
  let cursor = 0
  // Bounded concurrency: a fixed worker pool instead of one request per session.
  const worker = async () => {
    for (;;) {
      if (!active()) return
      const i = cursor++
      if (i >= ids.length) return
      const id = ids[i]
      const base = index.get(id) ?? ""
      let ok = false
      try {
        const raw = await readFile(`${cacheDir}/extractions/${id}.json`, "utf8")
        if (!active()) return
        const record = JSON.parse(raw) as { fulltextLower?: unknown; title?: unknown; cacheSchema?: unknown; cacheSession?: unknown; cacheUpdated?: unknown; cacheParts?: unknown; cacheMax?: unknown }
        const current = updated.get(id)
        if (record?.cacheSchema !== 4 || record.cacheSession !== id || current === undefined ||
            record.cacheUpdated !== current || typeof record.fulltextLower !== "string") {
          throw new Error("invalid or stale extraction cache")
        }
        const signature = signatures?.get(id)
        if (signatures && (record.cacheParts !== (signature?.n ?? 0) || record.cacheMax !== (signature?.m ?? 0))) {
          throw new Error("stale message cache")
        }
        const fulltext = record.fulltextLower
        // Extraction caches prefix the transcript with the cached title. The
        // live entry already indexes its own title; strip that duplicate so a
        // title-only match cannot appear as a transcript excerpt.
        const title = typeof record?.title === "string" ? `${record.title.toLowerCase()} ` : ""
        const transcript = title && fulltext.startsWith(title) ? fulltext.slice(title.length) : fulltext
        index.set(id, `${base} ${transcript}`.trim())
        ok = true
      } catch {
        if (!active()) return
        try {
          const result = await api.client.session.messages({ sessionID: id, active })
          if (!active()) return
          if ((result as { error?: unknown }).error || !Array.isArray(result.data)) throw new Error("session messages unavailable")
          const messages = result.data
          const text = messages
            .flatMap((message: any) =>
              message.parts
                .filter((part: any) => part.type === "text")
                .map((part: any) => (part as { text: string }).text),
            )
            .join(" ")
          index.set(id, `${base} ${text}`.trim())
          ok = true
        } catch {}
      }
      onEach(ok)
    }
  }
  await Promise.all(Array.from({ length: Math.min(REMOTE_CONCURRENCY, ids.length) }, worker))
}

type ParsedSearchQuery = {
  raw: string
  active: boolean
  hasFilters: boolean
  text: string
  dirs: string[]
  titles: string[]
  after: number[]
  before: number[]
  pinned: boolean
}

const RELATIVE_DATE_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
}

function parseFilterDate(value: string, now: number): number | undefined {
  const rel = value.match(/^(\d+)([mhdw])$/i)
  if (rel) {
    const amount = Number(rel[1])
    if (!Number.isSafeInteger(amount) || amount > 999999999) return undefined
    const unit = RELATIVE_DATE_MS[rel[2].toLowerCase()]
    const cutoff = now - amount * unit
    return Number.isFinite(cutoff) ? cutoff : undefined
  }
  const iso = value.match(/^(19[7-9]\d|[2-9]\d{3})-(\d{2})-(\d{2})$/)
  if (!iso) return undefined
  const year = Number(iso[1])
  const month = Number(iso[2])
  const day = Number(iso[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined
  const ms = Date.UTC(year, month - 1, day)
  const check = new Date(ms)
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return undefined
  return ms
}

// Search grammar, kept in lockstep with QUERY_JQ in bin/sesh-list.sh
// (tests/tui.mjs runs both). Quotes are removed only when they wrap a filter
// value or the entire free text; an unclosed quote makes the rest literal.
// Invalid filters stay literal. Whitespace is ASCII-only so both engines agree.
const QUERY_QUOTED = String.raw`"(?:[^"\\]|\\[\s\S])*"`
const QUERY_WS = String.raw` \t\n\r\f\v`
const QUERY_CLOSED = `(?:${QUERY_QUOTED}|[^"${QUERY_WS}])+`
const QUERY_TOKENS = new RegExp(`${QUERY_CLOSED}(?=[${QUERY_WS}]|$)|[^${QUERY_WS}][\\s\\S]*`, "g")
const QUERY_WHOLE_QUOTED = new RegExp(`^${QUERY_QUOTED}$`)
const QUERY_WHOLE_CLOSED = new RegExp(`^${QUERY_CLOSED}$`)
const QUERY_TRIMMED = new RegExp(`^[${QUERY_WS}]*([^${QUERY_WS}](?:[\\s\\S]*[^${QUERY_WS}])?)`)
const QUERY_NONBLANK = new RegExp(`[^${QUERY_WS}]`)

function unquoteToken(token: string): string {
  return QUERY_WHOLE_QUOTED.test(token) ? token.slice(1, -1).replace(/\\(["\\])/g, "$1") : token
}

function parseSearchQuery(query: string, now = Date.now()): ParsedSearchQuery {
  const dirs: string[] = []
  const titles: string[] = []
  const after: number[] = []
  const before: number[] = []
  const bare: string[] = []
  let pinned = false
  const trimmed = query.match(QUERY_TRIMMED)?.[1] ?? ""

  const takeFilter = (token: string): boolean => {
    const key = token.match(/^([A-Za-z]+):/)?.[1]
    if (!key || !QUERY_WHOLE_CLOSED.test(token)) return false
    const op = key.toLowerCase()
    const value = unquoteToken(token.slice(key.length + 1)).toLowerCase()
    if ((op === "dir" || op === "title") && QUERY_NONBLANK.test(value)) {
      ;(op === "dir" ? dirs : titles).push(value)
      return true
    }
    if (op === "is" && value === "pinned") {
      pinned = true
      return true
    }
    if (op === "after" || op === "before") {
      const cutoff = parseFilterDate(value, now)
      if (cutoff === undefined) return false
      ;(op === "after" ? after : before).push(cutoff)
      return true
    }
    return false
  }

  for (const token of trimmed.match(QUERY_TOKENS) ?? []) {
    if (!takeFilter(token)) bare.push(token)
  }
  const hasFilters = dirs.length > 0 || titles.length > 0 || after.length > 0 || before.length > 0 || pinned
  const text = (bare.length === 1 ? unquoteToken(bare[0]) : hasFilters ? bare.join(" ") : trimmed).toLowerCase()
  return {
    raw: query,
    active: hasFilters || text.length > 0,
    hasFilters,
    text,
    dirs,
    titles,
    after,
    before,
    pinned,
  }
}

// "~" and "~/..." also match from the start of the home directory.
function dirMatches(dir: string, pattern: string, home: string): boolean {
  const lower = dir.toLowerCase()
  if (lower.includes(pattern)) return true
  const root = home.toLowerCase().replace(/\/+$/, "")
  if (!root) return false
  if (pattern === "~") return lower === root || lower.startsWith(root + "/")
  return pattern.startsWith("~/") && lower.startsWith(root + pattern.slice(1))
}

// UTC, like the filters. Clamped: huge relative dates fall outside Date's range.
function cutoffLabel(cutoff: number): string {
  const iso = new Date(Math.max(cutoff, 0)).toISOString()
  return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`
}

function titleHighlightQuery(title: string, parsed: ParsedSearchQuery): string {
  const lower = title.toLowerCase()
  if (parsed.text && lower.includes(parsed.text)) return parsed.text
  return parsed.titles.find((term) => lower.includes(term)) ?? ""
}

// The index is title + directory + text parts. Start looking
// after the metadata so a title match never masquerades as a transcript hit.
function transcriptMatchExcerpt(indexed: string | undefined, entry: Entry, query: string, lead?: number): string | undefined {
  const needle = parseSearchQuery(query).text
  if (!indexed || !needle) return undefined
  const transcriptStart = `${entry.title} ${entry.dir}`.length + 1
  // The newest match, which is also where the preview opens.
  const at = foldCase(indexed).lastIndexOf(needle)
  if (at < transcriptStart) return undefined
  return matchExcerpt(indexed, at, needle.length, transcriptStart, lead)
}

// Lowercase without changing length ("İ" grows), so offsets fit the original.
function foldCase(text: string): string {
  const lower = text.toLowerCase()
  if (lower.length === text.length) return lower
  return Array.from(text, (char) => (char.toLowerCase().length === char.length ? char.toLowerCase() : char)).join("")
}

function matchExcerpt(text: string, at: number, length: number, from = 0, lead = 28): string {
  const start = Math.max(from, at - lead)
  const end = Math.min(text.length, Math.max(at + length + 28, start + 90))
  const excerpt = text.slice(start, end).replace(/\s+/g, " ").trim()
  return `${start > from ? "…" : ""}${excerpt}${end < text.length ? "…" : ""}`
}

type PreviewMessage = { role?: string; text: string }
type TranscriptPreview = { text: string; match?: { excerpt: string; count: number } }

// Messages up to the newest one containing `needle`, which starts at most three
// lines before its last occurrence, at a line or word break, reopening a code
// block the cut would leave unbalanced. bin/sesh-preview.sh does the same.
function previewFromMatch(messages: PreviewMessage[], needle: string): { messages: PreviewMessage[]; excerpt: string; count: number } | undefined {
  const matching = needle ? messages.filter((message) => foldCase(message.text).includes(needle)) : []
  const newest = matching.at(-1)
  if (!newest) return undefined
  const at = foldCase(newest.text).lastIndexOf(needle)
  let text = newest.text
  if (at > 300 || text.slice(0, at).split("\n").length > 4) {
    const near = text.slice(Math.max(0, at - 160), at)
    const lead = near.includes("\n") ? near.split("\n").slice(1).slice(-4).join("\n") : near.slice(near.indexOf(" ") + 1)
    const cut = at - lead.length
    const fences = text.slice(0, cut).split("\n").filter((line) => /^ {0,3}(?:`{3}|~~~)/.test(line))
    text = `…\n\n${fences.length % 2 ? `${fences.at(-1)}\n` : ""}${text.slice(cut)}`
  }
  return {
    messages: [...messages.slice(0, messages.lastIndexOf(newest)), { ...newest, text }],
    excerpt: matchExcerpt(newest.text, at, needle.length, 0, 8),
    count: matching.length,
  }
}

async function queryTranscriptMessages(run: DbRun, sessionID: string): Promise<PreviewMessage[]> {
  if (!SESSION_ID_PATTERN.test(sessionID)) return []
  const rows = (await run(transcriptTextQuery(1, await hasSessionParts(run), true), [sessionID])) as { sid: string; rid: number; role: string; text: string }[]
  const messages = new Map<number, PreviewMessage>()
  for (const row of rows) {
    if (row.sid !== sessionID) continue
    const message = messages.get(row.rid)
    if (message) message.text += `\n${row.text}`
    else messages.set(row.rid, { role: row.role, text: row.text })
  }
  return [...messages.values()]
}

type PickerFilters = { query: string; scope?: string; waitingOnly: boolean; pinnedOnly: boolean }

function filterPickerEntries(
  entries: Entry[], filters: PickerFilters, index: Map<string, string>, waitingIds: Set<string>, pinnedSessions: string[],
  now = Date.now(),
): Entry[] {
  const parsed = parseSearchQuery(filters.query, now)
  const pinned = new Set(pinnedSessions)
  const home = process.env.HOME ?? ""
  return entries.filter((entry) => {
    if (filters.scope && entry.group !== filters.scope) return false
    if (filters.waitingOnly && !waitingIds.has(entry.id)) return false
    if ((filters.pinnedOnly || parsed.pinned) && !pinned.has(entry.id)) return false
    if (!parsed.dirs.every((pattern) => dirMatches(entry.dir, pattern, home))) return false
    if (parsed.titles.length) {
      const title = entry.title.toLowerCase()
      if (!parsed.titles.every((pattern) => title.includes(pattern))) return false
    }
    if (parsed.after.length && !parsed.after.every((cutoff) => entry.updated >= cutoff)) return false
    if (parsed.before.length && !parsed.before.every((cutoff) => entry.updated < cutoff)) return false
    if (!parsed.text) return true
    return (index.get(entry.id) ?? `${entry.title} ${entry.dir}`).toLowerCase().includes(parsed.text)
  })
}

const TRANSCRIPT_PREVIEW_TURNS = 8
const TRANSCRIPT_PREVIEW_CHARS = 2000

// Case-insensitive range of `query` inside `text`, so a matched row can show
// which part of it the search hit instead of only filtering invisibly. Kept
// below the data-layer markers that tests/tui.mjs evaluates: JSX must not enter
// that extraction window.
function matchRange(text: string, query: string): [number, number] | undefined {
  const q = query.trim().toLowerCase()
  if (!q) return undefined
  const at = text.toLowerCase().indexOf(q)
  return at < 0 ? undefined : [at, at + q.length]
}

function Highlighted(props: {
  text: string
  query: string
  color: RGBA
  matchColor: RGBA
  bold?: boolean
  fit?: boolean
}) {
  const [width, setWidth] = createSignal(Number.POSITIVE_INFINITY)
  let element: { width: number } | undefined
  if (props.fit) return (
    <box
      flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden"
      ref={(ref: { width: number }) => { element = ref }}
      renderAfter={() => {
        if (element && element.width !== width()) {
          const measured = element.width
          queueMicrotask(() => setWidth(measured))
        }
      }}
    >
      <Highlighted {...props} fit={false} text={truncateCells(props.text, Math.max(0, width() - 1))} />
    </box>
  )
  const parts = createMemo(() => {
    const value = props.text
    const range = matchRange(value, props.query)
    if (!range) return [value, "", ""] as const
    return [value.slice(0, range[0]), value.slice(range[0], range[1]), value.slice(range[1])] as const
  })
  return (
    <text
      flexGrow={1}
      flexShrink={1}
      overflow="hidden"
      wrapMode="none"
      attributes={props.bold ? TextAttributes.BOLD : undefined}
      style={{ fg: props.color }}
    >
      {parts()[0]}
      <span style={{ fg: props.matchColor }}>{parts()[1]}</span>
      {parts()[2]}
    </text>
  )
}

async function fetchPreviewMessages(api: TuiPluginApi, sessionID: string, preview: boolean): Promise<PreviewMessage[]> {
  const result = await api.client.session.messages({ sessionID, preview })
  return (result.data ?? []).map((message: any) => ({
    role: (message.info as { role?: string }).role,
    text: message.parts
      .filter((part: any) => part.type === "text")
      .map((part: any) => (part as { text: string }).text)
      .join("\n"),
  }))
}

function previewMarkdown(messages: PreviewMessage[]): string {
  const blocks = messages
    .map((message) => ({ ...message, text: message.text.trim() }))
    .filter((message) => message.text)
    .slice(-TRANSCRIPT_PREVIEW_TURNS)
    .reverse()
    .map(({ role, text }) => `**${role === "user" ? "You" : "Assistant"}**\n\n${text.slice(0, TRANSCRIPT_PREVIEW_CHARS)}`)
  return blocks.join("\n\n---\n\n") || "(no text in this session)"
}

// A match can be anywhere, so searching reads the whole transcript: from the
// local store when possible, else page by page through the API.
async function fetchTranscriptPreview(api: TuiPluginApi, sessionID: string, needle = ""): Promise<TranscriptPreview> {
  try {
    if (needle) {
      const local = await queryTranscriptMessages(dbClient.run, sessionID).catch(() => [])
      const messages = local.length ? local : await fetchPreviewMessages(api, sessionID, false)
      const found = previewFromMatch(messages, needle)
      if (found) return { text: previewMarkdown(found.messages), match: { excerpt: found.excerpt, count: found.count } }
    }
    return { text: previewMarkdown(await fetchPreviewMessages(api, sessionID, true)) }
  } catch {
    return { text: "(preview unavailable)" }
  }
}

// Shared transcript preview dialog. Call from a component's setup scope so the
// preview key layer is torn down with it.
function createTranscriptPreview(api: TuiPluginApi) {
  const [previewID, setPreviewID] = createSignal<string>()
  const [previewText, setPreviewText] = createSignal("")
  let disposePreviewKeys: (() => void) | undefined

  const close = () => {
    setPreviewID(undefined)
    api.ui.dialog.clear()
    disposePreviewKeys?.()
    disposePreviewKeys = undefined
  }

  const open = (entry: Entry, needle = "") => {
    if (previewID() === entry.id) {
      close()
      return
    }
    if (previewID()) close()
    setPreviewID(entry.id)
    setPreviewText("Loading…")
    void fetchTranscriptPreview(api, entry.id, needle).then(({ text }) => {
      if (previewID() === entry.id) setPreviewText(text)
    })
    api.ui.dialog.replace(
      () => (
        <box
          flexDirection="column"
          paddingLeft={4}
          paddingRight={4}
          paddingBottom={1}
          gap={1}
          backgroundColor={api.theme.current.backgroundPanel}
          onMouseDown={(event: { stopPropagation: () => void }) => event.stopPropagation()}
        >
          <box flexDirection="row" justifyContent="space-between">
            <text attributes={TextAttributes.BOLD}>{entry.title}</text>
            <text style={{ fg: api.theme.current.textMuted }} onMouseUp={close}>esc</text>
          </box>
          <text style={{ fg: api.theme.current.textMuted }}>
            {prettyDir(entry.dir, process.env.HOME ?? "")} · {ago(entry.updated)}
          </text>
          <scrollbox
            paddingLeft={1}
            paddingRight={1}
            scrollbarOptions={{ visible: false }}
            maxHeight={Math.max(6, Math.floor(api.renderer.height / 2))}
          >
            {getMarkdownStyle(api.theme.current, (api.renderer as any)?.nativeSession) ? (
              <markdown
                content={previewText()}
                syntaxStyle={getMarkdownStyle(api.theme.current, (api.renderer as any)?.nativeSession)!}
                treeSitterClient={getTreeSitterClient()}
              />
            ) : (
              <text wrapMode="word">{previewText()}</text>
            )}
          </scrollbox>
        </box>
      ),
      () => {
        setPreviewID(undefined)
        disposePreviewKeys?.()
        disposePreviewKeys = undefined
      },
    )
    api.ui.dialog.setSize("large")
    disposePreviewKeys?.()
    disposePreviewKeys = api.keymap.registerLayer({
      mode: "modal",
      bindings: [
        {
          key: "escape",
          desc: "Close preview",
          preventDefault: true,
          cmd: close,
        },
      ],
    })
  }

  onCleanup(() => disposePreviewKeys?.())

  // Outside presses reach the root handler; close on the first one instead of
  // relying on the host backdrop. Gated on our own preview so other dialogs
  // are never touched.
  const closeIfOpen = () => {
    if (previewID()) close()
  }

  return { open, closeIfOpen }
}

type ScrollNode = {
  parent?: ScrollNode | null
  screenY: number
  height: number
  scrollChildIntoView?: (child: any) => void
}

type TreeRow =
  | { kind: "group"; dir: string; label: string; count: number }
  | { kind: "item"; entry: Entry; last: boolean; flat?: boolean; gap?: boolean }

type PickerRow =
  | { kind: "group"; dir: string; label: string; count: number; pinned: boolean; continued?: boolean }
  | { kind: "item"; entry: Entry; last: boolean }

// Window by terminal lines, not session count: group spacing and transcript
// excerpts each consume an extra line. Carry the directory heading forward
// when a long group starts above the viewport.
function pickerWindow(
  rows: PickerRow[],
  start: number,
  height: number,
  excerpt: (entry: Entry) => boolean,
  groupLines = 2,
): PickerRow[] {
  if (!rows.length) return []
  const first = Math.max(0, Math.min(start, rows.length - 1))
  const shown: PickerRow[] = []
  let remaining = height
  if (rows[first].kind === "item") {
    for (let i = first - 1; i >= 0; i--) {
      const row = rows[i]
      if (row.kind !== "group") continue
      shown.push({ ...row, continued: true })
      remaining--
      break
    }
  }
  for (let i = first; i < rows.length; i++) {
    const row = rows[i]
    const lines = row.kind === "group" ? groupLines : excerpt(row.entry) ? 2 : 1
    if (lines > remaining && shown.length) break
    shown.push(row)
    remaining -= lines
  }
  return shown
}

function pickerLastStart(rows: PickerRow[], height: number, excerpt: (entry: Entry) => boolean, groupLines = 2): number {
  if (!rows.length) return 0
  let start = rows.length - 1
  while (start > 0 && pickerWindow(rows, start - 1, height, excerpt, groupLines).at(-1) === rows.at(-1)) start--
  return start
}

const PICKER_HINT_SEGMENTS = [
  "↑↓ move", "enter open", "ctrl+g project", "option+w input", "option+k pinned", "option+p preview",
  "option+s/r pin", "option+d delete", "ctrl+f fork", "esc close",
]
const PICKER_HINT_COMPACT = ["↑↓ move · enter open · esc close", "ctrl+g project · ctrl+f fork"]
// The first form that fits wins; at 44 columns only the shortest does.
const PICKER_HINT_ONE_LINE = [
  "↑↓ move · enter open · option+p preview · right-click menu · esc close",
  "↑↓ move · enter open · right-click menu · esc close",
  "↑↓ move · enter open · esc close",
]
const PICKER_TALL = 28
type Toast = Parameters<TuiPluginApi["ui"]["toast"]>[0]

const PICKER_PLACEHOLDERS = [
  "Search title, transcript · dir: title: is:pinned after: before:",
  "Search title · dir: title: is: after: before:",
  "Search title, transcript",
]

function pickerPlaceholder(width: number): string {
  return PICKER_PLACEHOLDERS.find((text) => text.length <= width) ?? truncate(PICKER_PLACEHOLDERS.at(-1)!, width)
}

// The footer hint as non-wrapping lines: the two-line form when it fits, else
// the segments packed into at most three lines, else a two-line compact form.
// Terminals under PICKER_TALL rows get one line, so the list keeps the rows.
// A fixed line count lets the picker budget its chrome exactly.
function pickerHintLines(width: number, height = PICKER_TALL): string[] {
  const join = (parts: string[]) => parts.join(" · ")
  if (height < PICKER_TALL) {
    return [truncate(PICKER_HINT_ONE_LINE.find((line) => line.length <= width) ?? PICKER_HINT_ONE_LINE.at(-1)!, width)]
  }
  const wide = [join(PICKER_HINT_SEGMENTS.slice(0, 6)), join(PICKER_HINT_SEGMENTS.slice(6))]
  if (wide.every((line) => line.length <= width)) return wide
  const packed: string[] = []
  for (const segment of PICKER_HINT_SEGMENTS) {
    const last = packed.at(-1)
    if (last !== undefined && last.length + 3 + segment.length <= width) packed[packed.length - 1] = `${last} · ${segment}`
    else packed.push(segment)
  }
  return packed.length <= 3 && packed.every((line) => line.length <= width)
    ? packed
    : PICKER_HINT_COMPACT.map((line) => truncate(line, width))
}

// Forks `entry` and opens the fork; `beforeOpen` lets a dialog close first.
async function forkSession(api: TuiPluginApi, entry: Entry, beforeOpen?: () => void) {
  try {
    const result = await api.client.session.fork({
      sessionID: entry.id,
      directory: entry.dir || undefined,
    })
    const created = (result?.data ?? result) as Session | undefined
    if (!created?.id) throw new Error("fork returned no session")
    beforeOpen?.()
    api.route.navigate("session", { sessionID: created.id })
    api.ui.toast({ message: `Forked "${truncate(entry.title, 40)}"`, variant: "info" })
  } catch (error) {
    api.ui.toast({ message: withReason("Could not fork session", error), variant: "error" })
  }
}

// The rename dialog shared by every list; an inline <input> in a slot gets no
// keyboard focus. `done` runs once the rename is saved, failed or cancelled.
function openRenameDialog(api: TuiPluginApi, poll: ReturnType<typeof createSessionPoll>, entry: Entry, done?: () => void) {
  const current = entry.title === "(untitled)" ? "" : entry.title.replace(/\s+/g, " ")
  let value = current
  let open = true
  let dispose: (() => void) | undefined
  const release = () => {
    open = false
    dispose?.()
    dispose = undefined
  }
  const close = () => {
    release()
    api.ui.dialog.clear()
  }
  const cancel = () => {
    if (!open) return
    close()
    done?.()
  }
  const submit = async () => {
    if (!open) return
    const title = value.trim()
    if (!title) {
      api.ui.toast({ message: "A title cannot be blank", variant: "warning" })
      return
    }
    if (title === current) return cancel()
    close()
    try {
      const result = await api.client.session.update({ sessionID: entry.id, title })
      if (result && "error" in result && result.error) throw result.error
      poll.rename(entry.id, title)
      api.ui.toast({ message: `Renamed to "${truncate(title, 40)}"`, variant: "info" })
    } catch (error) {
      api.ui.toast({ message: withReason("Could not rename session", error), variant: "error" })
    }
    // A dialog opened while the request was in flight stays, the host's included.
    if (!api.ui.dialog.open && api.mode.current() === BASE_MODE) done?.()
  }
  api.ui.dialog.replace(
    () => (
      <box
        flexDirection="column"
        paddingLeft={4}
        paddingRight={4}
        paddingBottom={1}
        gap={1}
        backgroundColor={api.theme.current.backgroundPanel}
      >
        <box flexDirection="row" justifyContent="space-between">
          <text attributes={TextAttributes.BOLD}>Rename session</text>
          <text style={{ fg: api.theme.current.textMuted }} onMouseUp={cancel}>esc</text>
        </box>
        <input
          focused
          value={current}
          focusedBackgroundColor={api.theme.current.backgroundPanel}
          focusedTextColor={api.theme.current.text}
          cursorColor={api.theme.current.primary}
          onInput={(next) => { value = next }}
          onSubmit={() => void submit()}
        />
        <text style={{ fg: api.theme.current.textMuted }}>enter save · esc cancel</text>
      </box>
    ),
    release,
  )
  dispose = api.keymap.registerLayer({
    mode: "modal",
    priority: 20,
    bindings: [{ key: "escape", desc: "Cancel rename", preventDefault: true, cmd: cancel }],
  })
}

// Archiving is reversible, so it needs no confirmation. The row leaves the
// lists only once the server accepted it.
async function archiveSession(api: TuiPluginApi, poll: ReturnType<typeof createSessionPoll>, entry: Entry): Promise<boolean> {
  try {
    const result = await api.client.session.update({ sessionID: entry.id, archived: true })
    if (result && "error" in result && result.error) throw result.error
  } catch (error) {
    api.ui.toast({ message: withReason("Could not archive session", error), variant: "error" })
    return false
  }
  poll.forget(entry.id)
  api.ui.toast({ message: "Archived. To restore: sesh --archived, then Ctrl-O", variant: "info" })
  const route = api.route.current
  if ("params" in route && (route.params as any)?.sessionID === entry.id) api.route.navigate("home")
  return true
}

// The action menu shared by the sidebar, the home list and the picker. It is
// portaled to the renderer root so it can overlap whatever hosts it.
function ContextMenuOverlay(props: {
  api: TuiPluginApi
  menu: ReturnType<typeof createContextMenu>
  view: Accessor<ReturnType<ReturnType<typeof createMenuView>> | undefined>
}) {
  const theme = () => props.api.theme.current
  let portalContainer: PortalContainer | undefined
  onCleanup(() => {
    const container = portalContainer
    portalContainer = undefined
    process.nextTick(() => container?.destroyRecursively?.())
  })
  return (
    <Portal
      mount={props.api.renderer.root as never}
      ref={(container: PortalContainer) => {
        portalContainer = container
        container.position = "absolute"
        container.left = 0
        container.top = 0
        container.zIndex = CONTEXT_MENU_Z_INDEX
      }}
    >
      <Show when={props.view()}>
        {(view) => (
          <box
            position="absolute"
            left={view().box.left}
            top={view().box.top}
            width={view().box.width}
            height={view().box.height}
            flexDirection="column"
            border={view().bordered}
            borderStyle={view().bordered ? "rounded" : undefined}
            borderColor={view().bordered ? theme().borderActive : undefined}
            backgroundColor={theme().backgroundPanel}
            paddingLeft={1}
            paddingRight={1}
            onMouseDown={(event: { stopPropagation: () => void }) => event.stopPropagation()}
            onMouseUp={(event: { stopPropagation: () => void }) => event.stopPropagation()}
          >
            <For each={view().items}>
              {(item, shown) => (
                <box
                  height={1}
                  backgroundColor={view().state.index === view().start + shown() ? theme().backgroundElement : RGBA.fromInts(0, 0, 0, 0)}
                  onMouseOver={() => props.menu.select(view().start + shown())}
                  // Release activates so the press that opens a dialog cannot
                  // straddle it: the release is consumed here before any dialog
                  // opened by the action exists.
                  onMouseDown={(event: { stopPropagation: () => void }) => event.stopPropagation()}
                  onMouseUp={(event: { button?: number; stopPropagation: () => void }) => {
                    event.stopPropagation()
                    props.menu.click(view().start + shown(), event.button)
                  }}
                >
                  <text
                    wrapMode="none"
                    style={{
                      fg:
                        item.id === "delete" || item.id === "confirm"
                          ? theme().error
                          : view().state.index === view().start + shown()
                            ? theme().text
                            : theme().textMuted,
                    }}
                  >
                    {view().label(item, shown())}
                  </text>
                </box>
              )}
            </For>
          </box>
        )}
      </Show>
    </Portal>
  )
}

// Search for the sidebar and home lists: same index, filters and matching as
// the picker. Transcripts are indexed only while the query has free text, and
// again whenever a poll changes the sessions.
function createListSearch(api: TuiPluginApi, entries: Accessor<Entry[]>, query: Accessor<string>, pins: () => Pins) {
  const parsed = createMemo(() => parseSearchQuery(query()))
  const [index, setIndex] = createSignal<Map<string, string>>(new Map())
  const [progress, setProgress] = createSignal<IndexProgress>({ indexed: 0, total: 0, complete: false })
  const wanted = createMemo(() => Boolean(parsed().text))
  createEffect(on(wanted, (needed) => {
    if (!needed) return
    let alive = true
    let building = false
    let built = false
    let dirty = false
    onCleanup(() => { alive = false })
    const build = async () => {
      building = true
      do {
        dirty = false
        // A rebuild publishes only its final state, so results never flicker.
        const partial = !built
        await buildSearchIndex(api, entries(), (next, current) => {
          if (!partial && !next.complete) return
          setProgress(next)
          setIndex(new Map(current))
        }, () => alive)
        built = true
      } while (alive && dirty && transcriptCache.size > 0)
      building = false
    }
    createEffect(on(entries, (list) => {
      if (building) dirty = true
      // An empty cache means the local store is unusable: do not repeat the
      // per-session remote requests on every poll.
      else if (list.length > 0 && (!built || transcriptCache.size > 0)) void build()
    }))
  }))
  const matches = createMemo(() => query().trim()
    ? filterPickerEntries(entries(), { query: query(), waitingOnly: false, pinnedOnly: false }, index(), new Set(), pins().sessions)
    : entries())
  // Set while results may be incomplete.
  const status = createMemo(() => {
    const { indexed, total, complete } = progress()
    if (!wanted() || total === 0) return undefined
    if (!complete) return `indexing transcripts ${indexed}/${total}`
    return indexed < total ? `${indexed} of ${total} transcripts indexed` : undefined
  })
  return {
    matches,
    status,
    text: () => parsed().text,
    titleQuery: (entry: Entry) => titleHighlightQuery(entry.title, parsed()),
    // A short lead keeps the match visible at the sidebar's width.
    excerpt: (entry: Entry) => transcriptMatchExcerpt(index().get(entry.id), entry, query(), 10),
  }
}

type PinProps = { pins: () => Pins; onTogglePin: (kind: keyof Pins, value: string) => void; poll: ReturnType<typeof createSessionPoll> }

function SidebarSessions(props: { api: TuiPluginApi } & PinProps) {
  const theme = () => props.api.theme.current
  const home = process.env.HOME ?? ""
  const [entries, setEntries] = createSignal<Entry[]>([])
  const [sectionCollapsed, setSectionCollapsed] = createSignal(false)
  const [collapsed, setCollapsed] = createSignal<Record<string, boolean>>({})
  const [hovered, setHovered] = createSignal<string>()
  const preview = createTranscriptPreview(props.api)
  const [menuState, setMenuState] = createSignal<MenuState>()
  const [query, setQuery] = createSignal("")
  const [deleting, setDeleting] = createSignal<string>()
  const [searching, setSearching] = createSignal(false)
  const [loadFailed, setLoadFailed] = createSignal(false)
  const [navActive, setNavActive] = createSignal(false)
  const [cursor, setCursor] = createSignal(0)
  const [pendingDelete, setPendingDelete] = createSignal<string>()
  const [waiting, setWaiting] = createSignal<Map<string, string>>(new Map())
  const [polledRunning, setPolledRunning] = createSignal<Set<string>>(new Set())
  const isRunning = createRunningState((id) => props.api.state.session.status(id), polledRunning)
  let confirmTimer: ReturnType<typeof setTimeout> | undefined
  const currentID = createMemo(() => {
    const route = props.api.route.current
    if (route.name !== "session") return undefined
    const params = route.params
    return params && typeof params.sessionID === "string" ? params.sessionID : undefined
  })

  onMount(() => onCleanup(props.poll((snapshot) => {
    setEntries(snapshot.entries)
    setLoadFailed(snapshot.failed)
    setWaiting(snapshot.waiting)
    setPolledRunning(snapshot.running ?? new Set())
  }, { waiting: true })))

  const search = createListSearch(props.api, entries, query, () => props.pins())
  const filteredEntries = search.matches

  const shownEntries = createMemo(() => filteredEntries())

  const flat = () => sidebarGrouping(props.api) === "none"
  const dirLabels = createMemo(() => flat() ? homeDirLabels(shownEntries().map((entry) => entry.dir), home) : new Map<string, string>())
  const flatDir = (entry: Entry) =>
    `${props.pins().directories.includes(entry.dir) ? "★ " : ""}${dirLabels().get(entry.dir) ?? shortDir(entry.dir, home)}`
  const rowTitle = (entry: Entry) => {
    const star = props.pins().sessions.includes(entry.id) ? "★ " : ""
    return star + (flat() ? entry.title : truncateCells(entry.title, SIDEBAR_TITLE_WIDTH - star.length))
  }

  const NEEDS_INPUT_DIR = "__needs_input__"
  const waitingEntries = createMemo(() => {
    const ids = waiting()
    return newestFirst(shownEntries().filter((entry) => ids.has(entry.id)))
  })

  const tree = createMemo<TreeRow[]>(() => {
    const rows: TreeRow[] = []
    const pending = waitingEntries()
    if (pending.length > 0) {
      rows.push({ kind: "group", dir: NEEDS_INPUT_DIR, label: "Needs input", count: pending.length })
      if (!collapsed()[NEEDS_INPUT_DIR] || query().trim()) {
        for (let i = 0; i < pending.length; i++) {
          rows.push({ kind: "item", entry: pending[i], last: i === pending.length - 1, flat: flat() })
        }
      }
    }
    if (flat()) {
      const rest = pinnedFirst(shownEntries().filter((entry) => !waiting().has(entry.id)), props.pins())
      rest.forEach((entry, i) => rows.push({
        kind: "item", entry, last: i === rest.length - 1, flat: true, gap: i === 0,
      }))
      return rows
    }
    const groups = new Map<string, Entry[]>()
    for (const entry of shownEntries()) {
      if (waiting().has(entry.id)) continue
      const list = groups.get(entry.dir) ?? []
      list.push(entry)
      groups.set(entry.dir, list)
    }
    const ordered = [...groups.entries()]
      .map(([dir, list]) => ({ dir, list, updated: Math.max(...list.map((entry) => entry.updated)) }))
      .sort((a, b) => {
        const pins = props.pins()
        const rank = (group: { dir: string; list: Entry[] }) =>
          pins.directories.includes(group.dir) ? 2 : group.list.some((entry) => pins.sessions.includes(entry.id)) ? 1 : 0
        return rank(b) - rank(a) || b.updated - a.updated
      })
    for (const group of ordered) {
      const sessions = newestFirst(group.list)
      rows.push({ kind: "group", dir: group.dir, label: prettyDir(group.dir, home), count: group.list.length })
      if (collapsed()[group.dir] && !query().trim()) continue
      for (let i = 0; i < sessions.length; i++) {
        rows.push({ kind: "item", entry: sessions[i], last: i === sessions.length - 1 })
      }
    }
    return rows
  })

  const toggleGroup = (dir: string) => {
    setCollapsed((prev) => ({ ...prev, [dir]: !prev[dir] }))
  }

  const toggleSection = () => {
    if (!sectionCollapsed()) {
      cancelDelete()
      setNavActive(false)
      setSearching(false)
      setHovered(undefined)
      menu.close()
    }
    setSectionCollapsed((value) => !value)
  }

  const openSession = (entry: Entry) => {
    // Opening a session hands input back to the main view: release every
    // sidebar capture first, so its key layers cannot shadow the composer's
    // once the new session is open.
    menu.close()
    cancelDelete()
    setNavActive(false)
    setSearching(false)
    setHovered(undefined)
    props.api.route.navigate("session", { sessionID: entry.id })
  }

  // Flat order of the rows a cursor can land on, so keyboard navigation and
  // mouse hover resolve to the same row.
  const itemRows = createMemo(() => tree().flatMap((row) => (row.kind === "item" ? [row.entry] : [])))
  const isActive = (id: string) => (navActive() ? itemRows()[cursor()]?.id === id : hovered() === id)
  const isPendingDelete = (id: string) => pendingDelete() === id

  const routeKey = createMemo(() => {
    const route = props.api.route.current
    const id = route.name === "session" && typeof route.params?.sessionID === "string" ? route.params.sessionID : ""
    return `${route.name}:${id}`
  })
  createEffect(on(routeKey, () => menu.close(), { defer: true }))
  // Navigating away also releases the sidebar's keyboard captures: a nav,
  // search, hover or armed delete left over from the previous session must
  // not shadow the composer's keys in the next one.
  createEffect(on(routeKey, () => {
    cancelDelete()
    setNavActive(false)
    setSearching(false)
    setHovered(undefined)
  }, { defer: true }))
  createEffect(() => {
    const state = menuState()
    if (state && !itemRows().some((entry) => entry.id === state.entry.id)) menu.close()
  })
  createEffect(() => {
    // A modal dialog owns input while open: yield the sidebar's keyboard
    // captures too, so its layers cannot double-fire with the dialog's own.
    if (props.api.ui.dialog.open || props.api.mode.current() !== BASE_MODE) {
      menu.close()
      cancelDelete()
      setNavActive(false)
      setSearching(false)
      setHovered(undefined)
    }
  })

  const moveCursor = (delta: number) => {
    const count = itemRows().length
    if (count === 0) return
    cancelDelete()
    setCursor((value) => Math.max(0, Math.min(count - 1, value + delta)))
    revealRow(itemRows()[cursor()]?.id)
  }
  // OpenCode wraps the sidebar in its own scrollbox, so the one that actually
  // scrolls may be the host's: ask every scrollable ancestor.
  const rowNodes = new Map<string, ScrollNode>()
  const revealRow = (id = "") => {
    const row = rowNodes.get(id)
    if (!row) return
    for (let node = row.parent; node; node = node.parent) node.scrollChildIntoView?.(row)
  }
  // Whether the row's first line, which carries the delete prompt, is on screen.
  const isOnScreen = (id: string) => {
    const row = rowNodes.get(id)
    if (!row || row.screenY < 0 || row.screenY >= props.api.renderer.height) return false
    for (let node = row.parent; node; node = node.parent) {
      if (node.scrollChildIntoView && (row.screenY < node.screenY || row.screenY >= node.screenY + node.height)) return false
    }
    return true
  }
  // Whether the last frame showed the armed row's prompt.
  let promptDrawn = false
  const afterFrame = () => {
    const armed = pendingDelete()
    promptDrawn = armed !== undefined && isOnScreen(armed)
    const target = menuState()?.entry.id
    if (target && !isOnScreen(target)) queueMicrotask(() => menu.close())
  }
  let previousRows: Entry[] = []
  createEffect(() => {
    const rows = itemRows()
    const selected = previousRows[cursor()]?.id
    const position = rows.findIndex((entry) => entry.id === selected)
    if (position >= 0 && position !== cursor()) setCursor(position)
    else if (cursor() >= rows.length) setCursor(Math.max(0, rows.length - 1))
    previousRows = rows
  })

  // New rows have no position until the next layout.
  const revealSoon = (id?: string) => { setTimeout(() => revealRow(id), 0) }
  // Switching the layout moves every row: drop what was anchored to one.
  createEffect(on(flat, () => {
    menu.close()
    cancelDelete()
    if (navActive()) revealSoon(itemRows()[cursor()]?.id)
  }, { defer: true }))

  // Follow the armed row when it moves; a refresh that leaves it in place must
  // not undo the user's own scrolling.
  createEffect(on(itemRows, (rows, before) => {
    const armed = pendingDelete()
    if (!armed) return
    const position = rows.findIndex((entry) => entry.id === armed)
    if (position < 0) cancelDelete()
    else if (rows.slice(0, position + 1).some((entry, i) => entry.id !== before?.[i]?.id)) {
      promptDrawn = false
      revealSoon(armed)
    }
  }))

  // Marker only: a spinner for a working agent, the open-session dot, and the
  // neutral row for idle sessions. Titles stay plain and no status text is
  // rendered.
  const markerOf = (id: string): SidebarMarker => sidebarMarker(id === currentID(), isRunning(id) ? "running" : undefined)

  const spinFrame = createSpinner(() => itemRows().some((entry) => markerOf(entry.id) === "running"))

  const cancelDelete = () => {
    if (confirmTimer) clearTimeout(confirmTimer)
    confirmTimer = undefined
    setPendingDelete(undefined)
  }

  // Deleting is irreversible, so option+d arms the row and a second option+d (or y)
  // commits it. The arm survives pointer movement — edge-hover flicker must
  // not eat the confirm — and is cleared by the five-second timeout, n, Esc,
  // keyboard movement, collapsing the section, or the delete itself.
  const requestDelete = (entry: Entry) => {
    if (deleting()) return
    if (pendingDelete() === entry.id) {
      confirmArmed()
      return
    }
    armDelete(entry)
  }
  const armDelete = (entry: Entry) => {
    promptDrawn = false
    revealRow(entry.id)
    setPendingDelete(entry.id)
    if (confirmTimer) clearTimeout(confirmTimer)
    confirmTimer = setTimeout(() => setPendingDelete(undefined), 5000)
  }

  // The confirm always targets the visibly armed row ("ctrl+x again"),
  // wherever the pointer or cursor currently is. Returns true when an arm
  // was pending. Never deletes an unseen session: one out of view is shown
  // again (or disarmed if it cannot be), and presses before the prompt is drawn
  // are ignored.
  const confirmArmed = (): boolean => {
    const id = pendingDelete()
    if (!id) return false
    const entry = entries().find((e) => e.id === id)
    if (!entry) cancelDelete()
    else if (!isOnScreen(id)) {
      armDelete(entry)
      if (!isOnScreen(id)) cancelDelete()
    } else if (promptDrawn) void deleteEntry(entry)
    return true
  }

  let sidebarScroll: { scrollTop: number } | undefined

  const deleteEntry = async (entry: Entry) => {
    cancelDelete()
    if (deleting()) return
    setDeleting(entry.id)
    try {
      const result = await props.api.client.session.delete({
        sessionID: entry.id,
        directory: entry.dir || undefined,
      })
      if (result && "error" in result && result.error) throw result.error
      let remaining: Entry[]
      try {
        remaining = (await fetchEntries(props.api)).entries
      } catch (error) {
        props.poll.forget(entry.id)
        setEntries((current) => current.filter((item) => item.id !== entry.id))
        setHovered(undefined)
        props.api.ui.toast({ message: withReason(`Deleted "${truncate(entry.title, 40)}", but could not refresh the list`, error), variant: "warning" })
        if (currentID() === entry.id) props.api.route.navigate("home")
        return
      }
      if (remaining.some((item) => item.id === entry.id)) {
        setEntries(remaining)
        props.api.ui.toast({ message: "Session was not deleted", variant: "error" })
        return
      }
      const scrollTop = sidebarScroll?.scrollTop ?? 0
      props.poll.forget(entry.id)
      setEntries(remaining)
      setHovered(undefined)
      const restore = () => {
        if (sidebarScroll) sidebarScroll.scrollTop = scrollTop
      }
      queueMicrotask(restore)
      setTimeout(restore, 0)
      props.api.ui.toast({ message: `Deleted "${truncate(entry.title, 40)}"`, variant: "info" })
      if (currentID() === entry.id) props.api.route.navigate("home")
    } catch (error) {
      props.api.ui.toast({ message: withReason("Could not delete session", error), variant: "error" })
    } finally {
      setDeleting(undefined)
    }
  }

  const menu = createContextMenu({
    registerLayer: (layer) => props.api.keymap.registerLayer(layer),
    actions: {
      open: (entry) => void openSession(entry),
      preview: (entry) => preview.open(entry, search.text()),
      workspace: (entry) => openInWorkspace(props.api, entry),
      copy: (entry) => copyResumeCommand(props.api, entry),
      fork: (entry) => void forkSession(props.api, entry),
      rename: (entry) => openRenameDialog(props.api, props.poll, entry),
      pin: (entry) => props.onTogglePin("sessions", entry.id),
      archive: (entry) => void archiveSession(props.api, props.poll, entry),
      delete: (entry) => void deleteEntry(entry),
    },
    pinned: (entry) => props.pins().sessions.includes(entry.id),
    workspace: () => Boolean(workspaceCommand(props.api.options?.workspaceCommand)),
    blocked: () => props.api.ui.dialog.open || props.api.mode.current() !== BASE_MODE,
    onChange: setMenuState,
  })

  const menuView = createMenuView(props.api, menuState)

  let disposeHoverSpace: (() => void) | undefined
  let disposeSearch: (() => void) | undefined
  let disposeNav: (() => void) | undefined
  let disposeConfirm: (() => void) | undefined

  createEffect(() => {
    disposeConfirm?.()
    disposeConfirm = undefined
    if (!pendingDelete()) return
    disposeConfirm = props.api.keymap.registerLayer({
      mode: "base",
      priority: 25,
      bindings: [
        {
          key: "y",
          desc: "Confirm delete",
          preventDefault: true,
          cmd: () => {
            confirmArmed()
          },
        },
        {
          key: "alt+d",
          desc: "Confirm delete",
          preventDefault: true,
          cmd: () => {
            confirmArmed()
          },
        },
        {
          key: "enter",
          desc: "Confirm delete",
          preventDefault: true,
          cmd: () => {
            confirmArmed()
          },
        },
        { key: "n", desc: "Cancel delete", preventDefault: true, cmd: cancelDelete },
        { key: "escape", desc: "Cancel delete", preventDefault: true, cmd: cancelDelete },
      ],
    })
  })

  const onRootMouseDown = () => {
    menu.close()
    preview.closeIfOpen()
    if (searching()) setSearching(false)
    // A click anywhere outside the sidebar means input is back in the main
    // view: release the nav layer, hover shortcuts and any armed delete so
    // the sidebar's keys and rows stop shadowing the composer.
    cancelDelete()
    if (navActive()) setNavActive(false)
    setHovered(undefined)
  }

  onMount(() => {
    ensureRootMouse(props.api.renderer)
    rootMouseHandlers.add(onRootMouseDown)
    releaseHoverOnTyping(props.api.renderer, () => setHovered(undefined))
    const closeMenu = () => menu.close()
    props.api.renderer.on("resize", closeMenu)
    onCleanup(() => {
      rootMouseHandlers.delete(onRootMouseDown)
      props.api.renderer.off("resize", closeMenu)
    })
  })

  const appendQuery = (input: string) => {
    if (input === "\b") setQuery((value) => value.slice(0, -1))
    else setQuery((value) => value + input)
  }

  createEffect(() => {
    disposeSearch?.()
    disposeSearch = undefined
    if (!searching()) return
    const disposeLayer = props.api.keymap.registerLayer({
      mode: "base",
      priority: 20,
      bindings: searchBindings(appendQuery, () => setSearching(false)),
    })
    const disposeCapture = captureSearchInput(props.api.renderer, appendQuery, () => Boolean(pendingDelete()))
    disposeSearch = () => {
      disposeCapture()
      disposeLayer()
    }
  })

  const openSidebarPreview = (entry: Entry) => preview.open(entry, search.text())

  const hoveredEntry = createMemo(() => entries().find((entry) => entry.id === hovered()))
  createEffect(() => {
    disposeHoverSpace?.()
    disposeHoverSpace = undefined
    if (navActive()) return
    const entry = hoveredEntry()
    if (!entry) return
    disposeHoverSpace = props.api.keymap.registerLayer({
      mode: "base",
      priority: 20,
      bindings: [
        {
          key: "alt+p",
          desc: "Preview session transcript",
          preventDefault: true,
          cmd: () => openSidebarPreview(entry),
        },
        {
          key: "alt+d",
          desc: "Delete session",
          preventDefault: true,
          cmd: () => {
            if (!confirmArmed()) requestDelete(entry)
          },
        },
        { key: "alt+s", desc: "Pin session", preventDefault: true, cmd: () => props.onTogglePin("sessions", entry.id) },
        { key: "alt+r", desc: "Pin directory", preventDefault: true, cmd: () => props.onTogglePin("directories", entry.dir) },
      ],
    })
  })

  // Keyboard navigation is opt-in (click the "Sessions" heading or the search
  // box) so the sidebar never steals the arrow keys from the main prompt.
  // Clicking anywhere outside the sidebar, opening a session, or navigating
  // releases it again, so its layers cannot shadow the composer afterwards.
  createEffect(() => {
    disposeNav?.()
    disposeNav = undefined
    if (!navActive()) return
    const bindings = [
      { key: "up", desc: "Previous session", preventDefault: true, cmd: () => moveCursor(-1) },
      { key: "down", desc: "Next session", preventDefault: true, cmd: () => moveCursor(1) },
      { key: "pageup", desc: "Page up", preventDefault: true, cmd: () => moveCursor(-5) },
      { key: "pagedown", desc: "Page down", preventDefault: true, cmd: () => moveCursor(5) },
      { key: "home", desc: "First session", preventDefault: true, cmd: () => moveCursor(-itemRows().length) },
      { key: "end", desc: "Last session", preventDefault: true, cmd: () => moveCursor(itemRows().length) },
      {
        key: "alt+p",
        desc: "Preview session transcript",
        preventDefault: true,
        cmd: () => {
          const entry = itemRows()[cursor()]
          if (entry) openSidebarPreview(entry)
        },
      },
      {
        key: "alt+d",
        desc: "Delete session",
        preventDefault: true,
        cmd: () => {
          if (confirmArmed()) return
          const entry = itemRows()[cursor()]
          if (entry) requestDelete(entry)
        },
      },
      {
        key: "alt+s",
        desc: "Pin session",
        preventDefault: true,
        cmd: () => {
          const entry = itemRows()[cursor()]
          if (entry) props.onTogglePin("sessions", entry.id)
        },
      },
      {
        key: "alt+r",
        desc: "Pin directory",
        preventDefault: true,
        cmd: () => {
          const entry = itemRows()[cursor()]
          if (entry) props.onTogglePin("directories", entry.dir)
        },
      },
      {
        key: "enter",
        desc: "Open session",
        preventDefault: true,
        cmd: () => {
          if (confirmArmed()) return
          const entry = itemRows()[cursor()]
          if (entry) void openSession(entry)
        },
      },
      {
        key: "escape",
        desc: "Leave the session list",
        preventDefault: true,
        cmd: () => {
          cancelDelete()
          setNavActive(false)
        },
      },
    ]
    disposeNav = props.api.keymap.registerLayer({ mode: "base", priority: 20, bindings })
  })

  onCleanup(() => {
    disposeHoverSpace?.()
    disposeSearch?.()
    disposeNav?.()
    disposeConfirm?.()
    menu.close()
    if (confirmTimer) clearTimeout(confirmTimer)
  })

  return (
    <box flexDirection="column" paddingRight={1} flexGrow={1} flexShrink={1} renderAfter={afterFrame}>
      <box flexDirection="row" flexShrink={0} justifyContent="space-between" gap={1}>
        <text flexShrink={1} wrapMode="none" overflow="hidden" onMouseDown={(event: { stopPropagation: () => void }) => {
          // Sidebar-internal: keep this click from reaching the root handler,
          // which would release the nav layer this toggle just activated.
          event.stopPropagation()
          if (!sectionCollapsed()) setNavActive((value) => !value)
        }}>
          <b>Sessions</b>
          <span style={{ fg: theme().textMuted }}>
            {query().trim() ? ` (${filteredEntries().length}/${entries().length})` : ` (${entries().length})`}
          </span>
          <span style={{ fg: theme().accent }}>{navActive() ? " · nav" : ""}</span>
          <Show when={waitingEntries().length > 0}>
            <span style={{ fg: theme().warning }}> · {waitingEntries().length} {waitingEntries().length === 1 ? "needs" : "need"} input</span>
          </Show>
        </text>
        <text flexShrink={0} style={{ fg: theme().textMuted }} onMouseDown={(event: { stopPropagation: () => void }) => {
          event.stopPropagation()
          toggleSection()
        }}>
          {sectionCollapsed() ? "▸ show" : "▾ hide"}
        </text>
      </box>
      <Show when={!sectionCollapsed()}>
      <Show
        when={entries().length > 0}
        fallback={
          <text style={{ fg: theme().textMuted }}>
            {loadFailed() ? "Session list unavailable · will retry" : "No sessions yet · option+o to browse"}
          </text>
        }
      >
        <box
          flexDirection="row"
          flexShrink={0}
          gap={1}
          paddingRight={1}
          backgroundColor={searching() ? theme().backgroundElement : RGBA.fromInts(0, 0, 0, 0)}
          onMouseDown={(event: { stopPropagation: () => void }) => {
            // Sidebar-internal: the root handler must not see this click, or
            // it would clear the search this box just activated.
            event.stopPropagation()
            setSearching(true)
          }}
        >
          <text
            flexGrow={1}
            flexShrink={1}
            overflow="hidden"
            wrapMode="none"
            style={{ fg: query() ? theme().text : theme().textMuted }}
          >
            {query() || (searching() ? "" : "search…")}
            {searching() ? "▏" : ""}
          </text>
          <Show when={query()}>
            <text flexShrink={0} style={{ fg: theme().textMuted }} onMouseDown={(event: { stopPropagation: () => void }) => {
              event.stopPropagation()
              setQuery("")
            }}>
              ✕
            </text>
          </Show>
        </box>
        <scrollbox
          ref={(node: { scrollTop: number }) => (sidebarScroll = node)}
          flexGrow={1}
          flexShrink={1}
          verticalScrollbarOptions={{ visible: false }}
          horizontalScrollbarOptions={{ visible: false }}
          onMouseScroll={() => menu.close()}
        >
          <For each={tree()}>
          {(row) => {
            if (row.kind === "group") return (
              <box flexDirection="row" paddingTop={1} onMouseDown={(event: { button?: number; stopPropagation: () => void }) => {
                event.stopPropagation()
                if (event.button === RIGHT_BUTTON) return
                toggleGroup(row.dir)
              }}>
                <text flexGrow={1} flexShrink={1} wrapMode="none">
                  <span style={{ fg: theme().textMuted }}>{collapsed()[row.dir] && !query().trim() ? "▸ " : "▾ "}</span>
                  <b>{props.pins().directories.includes(row.dir) ? "★ " : ""}{truncateCells(row.label, SIDEBAR_GROUP_WIDTH - (props.pins().directories.includes(row.dir) ? 2 : 0))}</b>
                </text>
                <text flexShrink={0} style={{ fg: theme().textMuted }}>
                  {" "}({row.count})
                </text>
              </box>
            )
            const marker = createMemo(() => markerOf(row.entry.id))
            const excerpt = createMemo(() => search.excerpt(row.entry))
            let rowNode: ScrollNode | undefined
            onCleanup(() => { if (rowNodes.get(row.entry.id) === rowNode) rowNodes.delete(row.entry.id) })
            return (
              <box
                ref={(ref: ScrollNode) => { rowNode = ref; rowNodes.set(row.entry.id, ref) }}
                flexDirection="column"
                marginTop={row.gap ? 1 : 0}
                paddingLeft={row.flat ? 0 : 1}
                paddingRight={row.flat ? 0 : 1}
                backgroundColor={
                  isActive(row.entry.id) && row.entry.id !== currentID()
                    ? theme().backgroundElement
                    : RGBA.fromInts(0, 0, 0, 0)
                }
                onMouseOver={() => setHovered(row.entry.id)}
                onMouseMove={() => {
                  setHovered(row.entry.id)
                  // The keyboard layer wins over the hover layer while nav is
                  // active. Keep its cursor on the hovered row so Ctrl-S/Ctrl-D
                  // cannot silently pin a different (often current) session.
                  // Not in onMouseOver: rows scrolled under a resting pointer
                  // fire it too, and would take the cursor from the keyboard.
                  if (navActive()) {
                    const index = itemRows().findIndex((entry) => entry.id === row.entry.id)
                    if (index >= 0) setCursor(index)
                  }
                }}
                onMouseOut={() => setHovered(undefined)}
                onMouseDown={(event: { button?: number; x: number; y: number; stopPropagation: () => void }) => {
                  if (event.button === RIGHT_BUTTON) {
                    event.stopPropagation()
                    cancelDelete()
                    revealRow(row.entry.id)
                    menu.open(row.entry, event.x, event.y)
                  } else {
                    // Sidebar-internal: openSession releases the sidebar's own
                    // captures, so this click must not also reach the root
                    // handler as an outside click.
                    event.stopPropagation()
                    void openSession(row.entry)
                  }
                }}
              >
                <box flexDirection="row" gap={1}>
                <text flexShrink={0}>
                  <span style={{ fg: theme().textMuted }}>{row.flat ? "" : row.last ? "└" : "├"}</span>
                  <span
                    style={{
                      fg: isPendingDelete(row.entry.id)
                        ? theme().error
                        : marker() === "current"
                          ? theme().accent
                          : marker() === "running"
                            ? theme().success
                            : theme().textMuted,
                    }}
                  >
                    {marker() === "current" ? "●" : marker() === "running" ? SIDEBAR_SPINNER[spinFrame()] : isActive(row.entry.id) ? "▸" : "○"}
                  </span>
                </text>
                <Highlighted
                  fit
                  text={rowTitle(row.entry)}
                  query={search.titleQuery(row.entry)}
                  color={isPendingDelete(row.entry.id) ? theme().error : theme().text}
                  matchColor={theme().warning}
                />
                <text flexShrink={0} style={{ fg: isPendingDelete(row.entry.id) ? theme().error : theme().textMuted }}>
                  {isPendingDelete(row.entry.id) ? "option+d again" : ago(row.entry.updated)}
                </text>
                </box>
                <Show when={row.flat}>
                  <box flexDirection="row" paddingLeft={2}>
                    <Highlighted fit text={flatDir(row.entry)} query="" color={theme().textMuted} matchColor={theme().warning} />
                  </box>
                </Show>
                <Show when={excerpt()}>
                  {(match: Accessor<string>) => (
                    <box flexDirection="row" gap={1} paddingLeft={2}>
                      <text flexShrink={0} style={{ fg: theme().textMuted }}>↳</text>
                      <Highlighted fit text={match()} query={search.text()} color={theme().textMuted} matchColor={theme().warning} />
                    </box>
                  )}
                </Show>
              </box>
            )
          }}
        </For>
        </scrollbox>
        <Show when={query().trim() && (search.status() || filteredEntries().length === 0)}>
            <text flexShrink={0} style={{ fg: theme().textMuted }}>
              {[filteredEntries().length === 0 ? "No matches" : "", search.status()].filter(Boolean).join(" · ")}
            </text>
        </Show>
        <Show when={navActive()}>
          <box paddingTop={1}>
            <text style={{ fg: theme().textMuted }}>↑↓ move · enter open · option+p preview · option+s/r pin · option+d delete · esc done</text>
          </box>
        </Show>
      </Show>
      </Show>
      <ContextMenuOverlay api={props.api} menu={menu} view={menuView} />
    </box>
  )
}

const HOME_SESSION_LIMIT = 6
// Layout baseline: OpenCode 2.2.4 (layout unchanged through 2.2.5). Re-check these assumptions and the matching
// tests/tui-home.mjs fixture when upgrading OpenCode: the fixture mirrors the
// host layout, so it cannot detect upstream layout changes on its own.
// Sources pinned to that release:
// https://github.com/anomalyco/opencode/blob/45898d0f8569225eb1ddb4ee13f8581b34dff311/packages/tui/src/routes/home.tsx
// https://github.com/anomalyco/opencode/blob/45898d0f8569225eb1ddb4ee13f8581b34dff311/packages/tui/src/component/prompt/index.tsx#L1676
// https://github.com/anomalyco/opencode/blob/45898d0f8569225eb1ddb4ee13f8581b34dff311/packages/tui/src/component/logo.tsx
// https://github.com/anomalyco/opencode/blob/45898d0f8569225eb1ddb4ee13f8581b34dff311/packages/tui/src/feature-plugins/home/footer.tsx
// The list floats just under the composer instead of taking layout space, so
// it budgets from its measured position: whatever lies between it and the
// native status footer (three lines, hidden below 44 columns or 14 rows, plus
// one line of slack for other footer plugins).
const HOME_FOOTER_ROWS = 3
function HomeSessions(props: { api: TuiPluginApi } & PinProps) {
  const theme = () => props.api.theme.current
  const home = process.env.HOME ?? ""
  const [dimensions, setDimensions] = createSignal({ width: props.api.renderer.width, height: props.api.renderer.height })
  const [entries, setEntries] = createSignal<Entry[]>([])
  const [query, setQuery] = createSignal("")
  const [hovered, setHovered] = createSignal<string>()
  const [searching, setSearching] = createSignal(false)
  const [loadFailed, setLoadFailed] = createSignal(false)
  const [polledRunning, setPolledRunning] = createSignal<Set<string>>(new Set())
  const [pendingDelete, setPendingDelete] = createSignal<string>()
  const [deleting, setDeleting] = createSignal<string>()
  let confirmTimer: ReturnType<typeof setTimeout> | undefined
  let disposeConfirm: (() => void) | undefined
  const preview = createTranscriptPreview(props.api)
  let disposeHoverSpace: (() => void) | undefined
  let disposeSearch: (() => void) | undefined

  const cancelDelete = () => {
    if (confirmTimer) clearTimeout(confirmTimer)
    confirmTimer = undefined
    disposeConfirm?.()
    disposeConfirm = undefined
    setPendingDelete(undefined)
  }

  const confirmArmed = (): boolean => {
    const id = pendingDelete()
    if (!id) return false
    const entry = entries().find((e) => e.id === id)
    if (!entry) cancelDelete()
    else void deleteEntry(entry)
    return true
  }

  const requestDelete = (entry: Entry) => {
    if (deleting()) return
    if (pendingDelete() === entry.id) {
      void deleteEntry(entry)
      return
    }
    setPendingDelete(entry.id)
    if (confirmTimer) clearTimeout(confirmTimer)
    confirmTimer = setTimeout(() => setPendingDelete(undefined), 5000)
  }

  const deleteEntry = async (entry: Entry) => {
    cancelDelete()
    if (deleting()) return
    setDeleting(entry.id)
    try {
      const result = await props.api.client.session.delete({
        sessionID: entry.id,
        directory: entry.dir || undefined,
      })
      if (result && "error" in result && result.error) throw result.error
      let remaining: Entry[]
      try {
        remaining = (await fetchEntries(props.api)).entries
      } catch (error) {
        props.poll.forget(entry.id)
        setEntries((current) => current.filter((item) => item.id !== entry.id))
        setHovered(undefined)
        props.api.ui.toast({ message: withReason(`Deleted "${truncate(entry.title, 40)}", but could not refresh the list`, error), variant: "warning" })
        if ("params" in props.api.route.current && (props.api.route.current.params as any)?.sessionID === entry.id) props.api.route.navigate("home")
        return
      }
      if (remaining.some((item) => item.id === entry.id)) {
        setEntries(remaining)
        props.api.ui.toast({ message: "Session was not deleted", variant: "error" })
        return
      }
      props.poll.forget(entry.id)
      setEntries(remaining)
      setHovered(undefined)
      props.api.ui.toast({ message: `Deleted "${truncate(entry.title, 40)}"`, variant: "info" })
      if ("params" in props.api.route.current && (props.api.route.current.params as any)?.sessionID === entry.id) {
        props.api.route.navigate("home")
      }
    } catch (error) {
      props.api.ui.toast({ message: withReason("Could not delete session", error), variant: "error" })
    } finally {
      setDeleting(undefined)
    }
  }

  const [menuState, setMenuState] = createSignal<MenuState>()
  const menu = createContextMenu({
    registerLayer: (layer) => props.api.keymap.registerLayer(layer),
    actions: {
      open: (entry) => props.api.route.navigate("session", { sessionID: entry.id }),
      preview: (entry) => preview.open(entry, search.text()),
      workspace: (entry) => openInWorkspace(props.api, entry),
      copy: (entry) => copyResumeCommand(props.api, entry),
      fork: (entry) => void forkSession(props.api, entry),
      rename: (entry) => openRenameDialog(props.api, props.poll, entry),
      pin: (entry) => props.onTogglePin("sessions", entry.id),
      archive: (entry) => void archiveSession(props.api, props.poll, entry),
      delete: (entry) => void deleteEntry(entry),
    },
    pinned: (entry) => props.pins().sessions.includes(entry.id),
    workspace: () => Boolean(workspaceCommand(props.api.options?.workspaceCommand)),
    blocked: () => props.api.ui.dialog.open || props.api.mode.current() !== BASE_MODE,
    onChange: setMenuState,
  })
  const menuView = createMenuView(props.api, menuState)

  createEffect(() => {
    disposeConfirm?.()
    disposeConfirm = undefined
    if (!pendingDelete()) return
    disposeConfirm = props.api.keymap.registerLayer({
      mode: "base",
      priority: 25,
      bindings: [
        { key: "y", desc: "Confirm delete", preventDefault: true, cmd: () => { confirmArmed() } },
        { key: "alt+d", desc: "Confirm delete", preventDefault: true, cmd: () => { confirmArmed() } },
        { key: "enter", desc: "Confirm delete", preventDefault: true, cmd: () => { confirmArmed() } },
        { key: "n", desc: "Cancel delete", preventDefault: true, cmd: cancelDelete },
        { key: "escape", desc: "Cancel delete", preventDefault: true, cmd: cancelDelete },
      ],
    })
  })

  const onRootMouseDown = () => {
    menu.close()
    preview.closeIfOpen()
    if (searching()) setSearching(false)
    cancelDelete()
    setHovered(undefined)
  }

  // A modal dialog owns input while open: yield this list's keyboard captures
  // too, so its layers cannot double-fire with the dialog's own.
  createEffect(() => {
    if (props.api.ui.dialog.open || props.api.mode.current() !== BASE_MODE) {
      menu.close()
      cancelDelete()
      setSearching(false)
      setHovered(undefined)
    }
  })

  onMount(() => {
    ensureRootMouse(props.api.renderer)
    rootMouseHandlers.add(onRootMouseDown)
    releaseHoverOnTyping(props.api.renderer, () => setHovered(undefined))
    const resize = () => {
      menu.close()
      setDimensions({ width: props.api.renderer.width, height: props.api.renderer.height })
    }
    props.api.renderer.on("resize", resize)
    onCleanup(() => {
      rootMouseHandlers.delete(onRootMouseDown)
      props.api.renderer.off("resize", resize)
    })
  })

  const appendQuery = (input: string) => {
    if (input === "\b") setQuery((value) => value.slice(0, -1))
    else setQuery((value) => value + input)
  }

  createEffect(() => {
    disposeSearch?.()
    disposeSearch = undefined
    if (!searching()) return
    const disposeLayer = props.api.keymap.registerLayer({
      mode: "base",
      priority: 20,
      bindings: searchBindings(appendQuery, () => setSearching(false)),
    })
    const disposeCapture = captureSearchInput(props.api.renderer, appendQuery, () => Boolean(pendingDelete()))
    disposeSearch = () => {
      disposeCapture()
      disposeLayer()
    }
  })

  const hoveredEntry = createMemo(() => entries().find((entry) => entry.id === hovered()))
  createEffect(() => {
    disposeHoverSpace?.()
    disposeHoverSpace = undefined
    const entry = hoveredEntry()
    if (!entry) return
    disposeHoverSpace = props.api.keymap.registerLayer({
      mode: "base",
      priority: 20,
      bindings: [
        {
          key: "alt+p",
          desc: "Preview session transcript",
          preventDefault: true,
          cmd: () => preview.open(entry, search.text()),
        },
        {
          key: "alt+d",
          desc: "Delete session",
          preventDefault: true,
          cmd: () => {
            if (!confirmArmed()) requestDelete(entry)
          },
        },
        { key: "alt+s", desc: "Pin session", preventDefault: true, cmd: () => props.onTogglePin("sessions", entry.id) },
        { key: "alt+r", desc: "Pin directory", preventDefault: true, cmd: () => props.onTogglePin("directories", entry.dir) },
      ],
    })
  })

  onCleanup(() => {
    disposeSearch?.()
    disposeHoverSpace?.()
    disposeConfirm?.()
    menu.close()
    if (confirmTimer) clearTimeout(confirmTimer)
  })

  onMount(() => onCleanup(props.poll((snapshot) => {
    setEntries(snapshot.entries)
    setLoadFailed(snapshot.failed)
    setPolledRunning(snapshot.running ?? new Set())
  })))

  const search = createListSearch(props.api, entries, query, () => props.pins())
  const filtered = createMemo(() => pinnedFirst(search.matches(), props.pins()))

  createEffect(() => {
    const state = menuState()
    if (state && !filtered().some((entry) => entry.id === state.entry.id)) menu.close()
  })
  // Unmeasured (before the first frame) reads as no room.
  const [top, setTop] = createSignal(dimensions().height)
  const [listWidth, setListWidth] = createSignal(Math.min(75, dimensions().width))
  let anchor: { y: number; width: number } | undefined
  const rowDir = (entry: Entry) => `${props.pins().directories.includes(entry.dir) ? "★ " : ""}${dirLabels().get(entry.dir) ?? shortDir(entry.dir, home)}`
  const isRunning = createRunningState((id) => props.api.state.session.status(id), polledRunning)
  // The search box is never truncated: the header title gives way first,
  // dropping the "(option+o all)" hint before shortening "Recent sessions".
  const searchActive = () => Boolean(query() || searching())
  const searchInner = () => (searchActive() ? Math.max(HOME_SEARCH_LABEL.length, Math.min(24, listWidth() - 2 - HOME_TITLE.length - 1 - (query() ? 2 : 0))) : HOME_SEARCH_LABEL.length)
  const searchBoxWidth = () => 1 + searchInner() + (query() ? 2 : 0)
  const headerTitle = () => (listWidth() >= HOME_TITLE.length + HOME_HINT.length + 2 + searchBoxWidth() ? HOME_TITLE + HOME_HINT : HOME_TITLE)
  const layout = createMemo(() => {
    const rows = dimensions().height
    const footer = dimensions().width >= 44 && rows >= 14 ? HOME_FOOTER_ROWS : 0
    const budget = Math.max(0, rows - footer - 1 - top())
    // Rows stay single-spaced whatever the match count, so filtering never
    // reflows the list. Drop the top padding before sessions; keep the full
    // list in the picker when even a heading and one session cannot fit.
    const padding = budget >= 4 ? 1 : 0
    const limit = Math.min(HOME_SESSION_LIMIT, Math.max(0, budget - padding - 1))
    return { budget, limit, padding }
  })
  const visible = createMemo(() => filtered().slice(0, layout().limit))
  const dirLabels = createMemo(() => homeDirLabels(visible().map((entry) => entry.dir), home))
  const spinFrame = createSpinner(() => visible().some((entry) => isRunning(entry.id)))
  // Fixed columns: marker, title (flexes), directory (last segment), age.
  const columns = createMemo(() => {
    const width = Math.max(1, listWidth())
    const age = HOME_AGE_WIDTH
    // +1: the directory text keeps a blank column before the age.
    const longest = Math.max(0, ...visible().map((entry) => rowDir(entry).length))
    const wanted = longest > 0 ? longest + 1 : 0
    const room = Math.min(HOME_DIR_MAX, wanted, width - 1 - age - 3 - HOME_TITLE_MIN)
    // A starved title is worse than no directory: drop the column instead.
    const dir = room >= HOME_DIR_MIN || room >= wanted ? Math.max(0, room) : 0
    // The armed-delete prompt may not push the age out of a narrow list.
    // The armed prompt keeps the age and HOME_ARMED_TITLE_MIN title columns,
    // never shrinking below the short label.
    const free = width - 1 - age - 3
    const pending = pendingDelete()
      ? Math.max(0, Math.min(free - 1, Math.max(HOME_ARMED_SHORT.length, Math.min(Math.max(dir, HOME_ARMED_LABEL.length + 1), free - HOME_ARMED_TITLE_MIN))))
      : dir
    return { age, dir: pending, title: Math.max(1, width - 1 - age - pending - (pending > 0 ? 3 : 2)) }
  })
  createEffect(() => {
    const ids = new Set(visible().map((entry) => entry.id))
    if (hovered() && !ids.has(hovered()!)) setHovered(undefined)
    if (pendingDelete() && !ids.has(pendingDelete()!)) cancelDelete()
    if (layout().limit === 0) setSearching(false)
  })

  return (
    <box
      ref={(box: { y: number; width: number }) => { anchor = box }}
      renderAfter={() => {
        const y = anchor?.y
        if (y !== undefined && y !== top()) queueMicrotask(() => setTop(y))
        const width = anchor?.width
        if (width && width !== listWidth()) queueMicrotask(() => setListWidth(width))
      }}
      position="absolute"
      top={1}
      left={0}
      right={0}
      maxHeight={layout().budget}
      overflow="hidden"
    >
      <box visible={layout().limit > 0} flexDirection="column" width="100%" paddingTop={layout().padding}>
        <Show
          when={entries().length > 0}
          fallback={
            <box height={1} flexShrink={0}>
              <text wrapMode="none" overflow="hidden" style={{ fg: theme().textMuted }}>
                Recent sessions {loadFailed() ? "· list unavailable, will retry" : "· none yet, option+o to browse"}
              </text>
            </box>
          }
        >
          <box height={1} flexShrink={0} flexDirection="row" justifyContent="space-between" gap={2} overflow="hidden">
            <box flexShrink={1} minWidth={0} overflow="hidden">
              <text wrapMode="none" overflow="hidden" attributes={TextAttributes.DIM} style={{ fg: theme().textMuted }}>
                {truncate(headerTitle(), Math.max(1, listWidth() - 2 - searchBoxWidth()))}
              </text>
            </box>
            <box
              flexDirection="row"
              flexShrink={0}
              gap={1}
              paddingLeft={1}
              backgroundColor={searching() ? theme().backgroundElement : RGBA.fromInts(0, 0, 0, 0)}
              onMouseDown={(event: { stopPropagation: () => void }) => {
                event.stopPropagation()
                setSearching(true)
              }}
            >
              <box width={searchInner()} flexShrink={0}>
                <text
                  flexGrow={1}
                  overflow="hidden"
                  wrapMode="none"
                  style={{ fg: query() ? theme().text : theme().textMuted }}
                >
                  {query() ? queryTail(query(), searchInner() - (searching() ? 1 : 0)) : searching() ? "" : HOME_SEARCH_LABEL}
                  {searching() ? "▏" : ""}
                </text>
              </box>
              <Show when={query()}>
                <text flexShrink={0} style={{ fg: theme().textMuted }} onMouseDown={() => setQuery("")}>
                  ✕
                </text>
              </Show>
            </box>
          </box>
          <For each={visible()}>
            {(entry) => (
              <box
                height={1}
                flexShrink={0}
                overflow="hidden"
                flexDirection="row"
                gap={1}
                backgroundColor={entry.id === hovered() ? theme().backgroundElement : RGBA.fromInts(0, 0, 0, 0)}
                onMouseOver={() => setHovered(entry.id)}
                onMouseMove={() => setHovered(entry.id)}
                onMouseOut={() => setHovered(undefined)}
                onMouseDown={(event: { button?: number; x: number; y: number; stopPropagation: () => void }) => {
                  if (event.button === RIGHT_BUTTON) {
                    event.stopPropagation()
                    cancelDelete()
                    menu.open(entry, event.x, event.y)
                  } else {
                    props.api.route.navigate("session", { sessionID: entry.id })
                  }
                }}
              >
                <text width={1} flexShrink={0} style={{ fg: isRunning(entry.id) ? theme().success : theme().textMuted }}>
                  {isRunning(entry.id) ? SIDEBAR_SPINNER[spinFrame()] : "○"}
                </text>
                <box width={columns().title} flexShrink={0} overflow="hidden">
                  <Highlighted
                    text={truncate(`${props.pins().sessions.includes(entry.id) || (columns().dir === 0 && props.pins().directories.includes(entry.dir)) ? "★ " : ""}${entry.title}`, columns().title - 1)}
                    query={search.titleQuery(entry)}
                    color={theme().text}
                    matchColor={theme().warning}
                  />
                </box>
                <Show when={columns().dir > 0}>
                  <text
                    width={columns().dir}
                    flexShrink={0}
                    wrapMode="none"
                    overflow="hidden"
                    attributes={pendingDelete() === entry.id ? undefined : TextAttributes.DIM}
                    style={{ fg: pendingDelete() === entry.id ? theme().error : theme().textMuted }}
                  >
                    {pendingDelete() === entry.id ? armedLabel(columns().dir) : truncate(rowDir(entry), columns().dir - 1)}
                  </text>
                </Show>
                <text width={columns().age} flexShrink={0} wrapMode="none" attributes={TextAttributes.DIM} style={{ fg: theme().textMuted }}>
                  {ago(entry.updated).padStart(columns().age)}
                </text>
              </box>
            )}
          </For>
          <Show when={visible().length === 0}>
              <text height={1} flexShrink={0} wrapMode="none" overflow="hidden" style={{ fg: theme().textMuted }}>{["No matches", search.status()].filter(Boolean).join(" · ")}</text>
          </Show>
        </Show>
      </box>
      <ContextMenuOverlay api={props.api} menu={menu} view={menuView} />
    </box>
  )
}

// prompt.footer also mounts in session composers: only home subscribes to polling.
function HomeBottom(props: { api: TuiPluginApi } & PinProps) {
  return (
    <Show when={props.api.route.current.name === "home"}>
      <HomeSessions api={props.api} pins={props.pins} onTogglePin={props.onTogglePin} poll={props.poll} />
    </Show>
  )
}

type Grouping = "directory" | "none"
const groupingOption = (api: TuiPluginApi): Grouping => (api.options?.sidebarGrouping === "none" ? "none" : "directory")
// Never the pins file itself, whatever name SESH_PINS_FILE gives it.
const groupingPath = () => process.env.SESH_PINS_FILE
  ? `${process.env.SESH_PINS_FILE}.sidebar.json`
  : join(dirname(pinsPath()), "sidebar.json")
// One queue for reads and writes, shared by instances across plugin reloads.
let groupingQueue: Promise<void> = Promise.resolve()
// The /sesh-grouping choice; undefined follows the sidebarGrouping option.
const [chosenGrouping, setChosenGrouping] = createSignal<Grouping>()
const sidebarGrouping = (api: TuiPluginApi): Grouping => chosenGrouping() ?? groupingOption(api)

// A saved choice records the option it overrode; editing the option discards it.
async function readGrouping(option: Grouping): Promise<Grouping | undefined> {
  try {
    const saved = JSON.parse(await readFile(groupingPath(), "utf8")) as { grouping?: unknown; option?: unknown } | null
    if (saved?.option !== option) {
      await unlink(groupingPath())
      return undefined
    }
    return saved.grouping === "none" || saved.grouping === "directory" ? saved.grouping : undefined
  } catch {
    return undefined
  }
}

async function writeGrouping(grouping: Grouping, option: Grouping): Promise<void> {
  const file = groupingPath()
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`
  await mkdir(dirname(file), { recursive: true })
  try {
    await writeFile(tmp, JSON.stringify({ grouping, option }) + "\n", { mode: 0o600 })
    await rename(tmp, file)
  } finally {
    await unlink(tmp).catch(() => {})
  }
}

const tui: TuiPlugin = async (api) => {
  const workspaceOption = api.options?.workspaceCommand
  if (workspaceOption !== undefined && !isWorkspaceTemplate(workspaceOption)) {
    api.ui.toast({
      message: "sesh: ignoring workspaceCommand; it must be an array of strings starting with a program name",
      variant: "warning",
    })
  }
  const [pins, setPins] = createSignal<Pins>(emptyPins())
  // Module state outlives a plugin reload, which may bring a changed option.
  setChosenGrouping(undefined)
  let disposed = false
  onCleanup(() => { disposed = true })
  groupingQueue = groupingQueue.then(async () => {
    const saved = await readGrouping(groupingOption(api))
    if (saved && !disposed && !chosenGrouping()) setChosenGrouping(saved)
  })
  const toggleGrouping = () => {
    const next: Grouping = sidebarGrouping(api) === "none" ? "directory" : "none"
    setChosenGrouping(next)
    api.ui.toast({ message: next === "none" ? "Sidebar: one list" : "Sidebar: grouped by directory", variant: "info" })
    groupingQueue = groupingQueue.then(() => writeGrouping(next, groupingOption(api))).catch((error) => {
      api.ui.toast({ message: withReason("Could not save the sidebar layout", error), variant: "error" })
    })
  }
  // Keep exploratory context while the plugin remains loaded; a full OpenCode
  // restart starts with a clean picker rather than an old cross-project filter.
  let pickerState: PickerFilters = {
    query: "", waitingOnly: false, pinnedOnly: false,
  }
  // On short terminals the open picker covers the host's toasts, so it shows them too.
  let showInPicker: ((toast: Toast) => void) | undefined
  const hostToast = api.ui.toast
  api.ui.toast = (toast) => {
    hostToast(toast)
    showInPicker?.(toast)
  }
  let pinVersion = 0
  const refreshPins = () => {
    const version = pinVersion
    void readPins().then((latest) => {
      if (version === pinVersion) setPins(latest)
    })
  }
  refreshPins()
  const poll = createSessionPoll(api, refreshPins)
  const onTogglePin = (kind: keyof Pins, value: string) => {
    if (!value) return
    pinVersion += 1
    void togglePin(kind, value).then(
      (updated) => {
        setPins(updated)
        api.ui.toast({ message: `${updated[kind].includes(value) ? "Pinned" : "Unpinned"} ${kind === "sessions" ? "session" : "directory"}`, variant: "info" })
      },
      (error) => api.ui.toast({ message: withReason("Could not update pins", error), variant: "error" }),
    )
  }
  api.slots.register({
    order: 100,
    slots: {
      sidebar_content() {
        return <SidebarSessions api={api} pins={pins} onTogglePin={onTogglePin} poll={poll} />
      },
      home_bottom() {
        return <HomeBottom api={api} pins={pins} onTogglePin={onTogglePin} poll={poll} />
      },
    },
  })

  const openPicker = async (command = false) => {
    refreshPins()
    if (!command && api.mode.current() !== BASE_MODE) return
    if (!command && api.renderer.currentFocusedEditor === null) return

    let entriesResult: EntryResult
    try {
      entriesResult = await fetchEntries(api)
    } catch (error) {
      api.ui.toast({ message: withReason("Could not load sessions", error), variant: "error" })
      return
    }
    const entries = entriesResult.entries
    if (entries.length === 0) {
      api.ui.toast({ message: "No sessions found", variant: "warning" })
      return
    }

    const [allEntries, setAllEntries] = createSignal<Entry[]>(entries)
    const [preview, setPreview] = createSignal<TranscriptPreview>({ text: "" })
    const [showPreview, setShowPreview] = createSignal(false)
    const [query, setQuery] = createSignal(pickerState.query)
    const [cursor, setCursor] = createSignal(0)
    const [viewportStart, setViewportStart] = createSignal(0)
    const [collapsed, setCollapsed] = createSignal<Record<string, boolean>>({})
    const [scope, setScope] = createSignal<string | undefined>(
      entries.some((entry) => entry.group === pickerState.scope) ? pickerState.scope : undefined,
    )
    const [waitingOnly, setWaitingOnly] = createSignal(pickerState.waitingOnly)
    const [pinnedOnly, setPinnedOnly] = createSignal(pickerState.pinnedOnly)
    const [waitingIds, setWaitingIds] = createSignal<Set<string>>(new Set())
    const [waitingCoverage, setWaitingCoverage] = createSignal<"loading" | "ready" | "unavailable">("loading")
    let alive = true
    void (async () => {
      try {
        const ids = await queryWaitingIds(dbClient.run, api.state.session.isWorking)
        if (alive) {
          setWaitingIds(new Set(ids.keys()))
          setWaitingCoverage("ready")
        }
      } catch {
        if (alive) setWaitingCoverage("unavailable")
      }
    })()
    const [pendingDelete, setPendingDelete] = createSignal<Entry>()
    const [menuState, setMenuState] = createSignal<MenuState>()
    let listBox: { y: number; height: number } | undefined
    const [searchIndex, setSearchIndex] = createSignal<Map<string, string>>(new Map())
    const [indexProgress, setIndexProgress] = createSignal<IndexProgress>({
      indexed: 0,
      total: 0,
      complete: false,
    })
    void buildSearchIndex(api, entries, (progress, index) => {
      if (!alive) return
      setIndexProgress(progress)
      // Publish a fresh snapshot: the indexing workers mutate their own map,
      // while Solid needs a new reference to update search results mid-scan.
      setSearchIndex(new Map(index))
    }, () => alive)
    const orderedEntries = createMemo(() => pinnedFirst(allEntries(), pins()))
    const currentProject = () => {
      const route = api.route.current
      const id = route.name === "session" ? route.params?.sessionID : undefined
      return allEntries().find((entry) => entry.id === id)?.group ??
        allEntries().find((entry) => entry.dir === api.state.path.directory)?.group
    }
    const parsedQuery = createMemo(() => parseSearchQuery(query()))
    const matchedGroups = createMemo(() => {
      const matched = filterPickerEntries(
        orderedEntries(),
        { query: query(), scope: scope(), waitingOnly: waitingOnly(), pinnedOnly: pinnedOnly() },
        searchIndex(), waitingIds(), pins().sessions,
      )
      const byGroup = new Map<string, Entry[]>()
      for (const entry of matched) {
        const list = byGroup.get(entry.dir) ?? []
        list.push(entry)
        byGroup.set(entry.dir, list)
      }
      const groups = [...byGroup.entries()].map(([dir, list]) => ({ dir, list: newestFirst(list) }))
      const currentPins = pins()
      const rank = (group: (typeof groups)[number]) =>
        currentPins.directories.includes(group.dir) ? 2
          : group.list.some((entry) => currentPins.sessions.includes(entry.id)) ? 1 : 0
      return groups.sort((a, b) =>
        rank(b) - rank(a) || Math.max(...b.list.map((entry) => entry.updated)) - Math.max(...a.list.map((entry) => entry.updated)),
      )
    })

    const selectableEntries = createMemo(() => matchedGroups().flatMap((g) =>
      collapsed()[g.dir] && !query().trim() ? [] : g.list,
    ))

    // Visible bounding: say how much transcript text search actually covers and
    // when the metadata walk hit its cap, instead of silently under-reporting.
    const coverageLabel = createMemo(() => {
      const progress = indexProgress()
      const bits: string[] = []
      if (scope()) bits.push(`scope ${scope()}`)
      if (waitingOnly()) bits.push(waitingCoverage() === "loading" ? "checking needs input" : waitingCoverage() === "unavailable" ? "needs-input unavailable" : "needs input")
      if (pinnedOnly()) bits.push("pinned sessions")
      // A fully indexed, untruncated list is silent: the line costs a row
      // only while indexing runs or when coverage falls short.
      if (progress.total > 0) {
        if (!progress.complete) bits.push(`indexing transcripts ${progress.indexed}/${progress.total}`)
        else if (progress.indexed < progress.total) bits.push(`${progress.indexed} of ${progress.total} transcripts indexed`)
        else if (entriesResult.truncated) bits.push(`${progress.total} transcripts indexed`)
      }
      if (entriesResult.truncated) bits.push(`showing newest ${allEntries().length}`)
      // Last, so truncation cuts what the search box already shows.
      const parsed = parsedQuery()
      if (parsed.hasFilters) {
        const active: string[] = []
        if (parsed.dirs.length) active.push(...parsed.dirs.map((value) => `dir:${value}`))
        if (parsed.titles.length) active.push(...parsed.titles.map((value) => `title:${value}`))
        if (parsed.pinned && !pinnedOnly()) active.push("is:pinned")
        active.push(...parsed.after.map((cutoff) => `after:${cutoffLabel(cutoff)}`))
        active.push(...parsed.before.map((cutoff) => `before:${cutoffLabel(cutoff)}`))
        if (active.length) bits.push(active.join(" · "))
      }
      return bits.join(" · ")
    })

    const pickerRows = createMemo<PickerRow[]>(() => {
      const flat: PickerRow[] = []
      for (const group of matchedGroups()) {
        flat.push({ kind: "group", dir: group.dir, label: prettyDir(group.dir, process.env.HOME ?? ""),
          count: group.list.length, pinned: pins().directories.includes(group.dir) })
        if (collapsed()[group.dir] && !query().trim()) continue
        for (let i = 0; i < group.list.length; i++) {
          flat.push({ kind: "item", entry: group.list[i], last: i === group.list.length - 1 })
        }
      }
      return flat
    })

    const tracked = trackSize(api)
    const termHeight = () => tracked.size().height
    // The dialog host anchors content a quarter of the way down the screen and
    // lets it size to content, so a taller picker drifts downward. Pin the
    // content height and offset it up by the same amount to keep it centred.
    const dialogWidth = () => Math.min(116, tracked.size().width - 2)
    const hintLines = createMemo(() => pickerHintLines(dialogWidth() - 8, termHeight()))
    const [notice, setNotice] = createSignal<Toast>()
    let noticeTimer: ReturnType<typeof setTimeout> | undefined
    const showNotice = (toast: Toast) => {
      if (noticeTimer) clearTimeout(noticeTimer)
      setNotice(toast)
      noticeTimer = setTimeout(() => setNotice(undefined), 5000)
    }
    showInPicker = showNotice
    const footerNotice = () => (termHeight() < PICKER_TALL ? notice() : undefined)
    const compactFilters = () => dialogWidth() - 8 < 40
    const chromeGap = () => (termHeight() < 20 ? 0 : 1)
    // Short terminals drop the blank line above each directory heading.
    const groupLines = () => (termHeight() < PICKER_TALL ? 1 : 2)
    // Padding (2), title (1), search (1 + gap), filters (1 + gap), the status
    // line when shown (1 + gap), gaps around the list (2 × gap), footer hint.
    const chromeRows = () => {
      const status = coverageLabel() ? 1 : 0
      return 5 + status + chromeGap() * (4 + status) + hintLines().length
    }
    const dialogShare = () => (termHeight() < 20 ? 0.85 : 0.75)
    const dialogHeight = () => Math.min(Math.max(Math.floor(termHeight() * dialogShare()), chromeRows() + 4), Math.max(termHeight() - 2, 1))
    const listHeight = () => Math.max(1, dialogHeight() - chromeRows())
    // Never lift the dialog above the first terminal row.
    const dialogOffset = () => Math.max(-Math.floor(termHeight() / 4), Math.min(0, Math.floor(termHeight() / 4 - dialogHeight() / 2 - 1)))
    const hasExcerpt = (entry: Entry) => !!transcriptMatchExcerpt(searchIndex().get(entry.id), entry, query())
    const maxViewportStart = createMemo(() => pickerLastStart(pickerRows(), listHeight(), hasExcerpt, groupLines()))
    const visiblePickerRows = createMemo(() => pickerWindow(
      pickerRows(), Math.min(viewportStart(), maxViewportStart()), listHeight(), hasExcerpt, groupLines(),
    ))

    let previousSelection: Entry[] = []
    let deletedAt: number | undefined
    createEffect(() => {
      const rows = selectableEntries()
      const position = rows.findIndex((entry) => entry.id === previousSelection[cursor()]?.id)
      if (rows !== previousSelection && (rows.length !== previousSelection.length ||
        rows.some((entry, index) => entry.id !== previousSelection[index]?.id))) {
        // A search/filter/collapse changed the tree: reveal the retained row or
        // start at the first result rather than leaving a stale window open.
        if (deletedAt !== undefined) {
          setCursor(Math.max(0, Math.min(deletedAt, rows.length - 1)))
          deletedAt = undefined
        } else {
          const next = position >= 0 ? position : 0
          setCursor(next)
          const id = rows[next]?.id
          setViewportStart(position < 0 || next === 0 ? 0 : Math.max(0, pickerRows().findIndex(
            (row) => row.kind === "item" && row.entry.id === id,
          )))
        }
      } else if (cursor() >= rows.length) setCursor(Math.max(0, rows.length - 1))
      previousSelection = rows
    })

    const previewCache = new Map<string, TranscriptPreview>()
    let previewTimer: ReturnType<typeof setTimeout> | undefined
    let previewScroll: { scrollTo(position: number): void } | undefined
    // Another transcript or match starts at its top.
    createEffect(on(preview, () => previewScroll?.scrollTo(0), { defer: true }))

    const previewID = () => selectableEntries()[cursor()]?.id

    const previewKey = (id: string) => `${id} ${parsedQuery().text}`

    const loadPreview = async (id: string) => {
      const key = previewKey(id)
      const loaded = await fetchTranscriptPreview(api, id, parsedQuery().text)
      previewCache.set(key, loaded)
      if (showPreview() && previewID() === id && previewKey(id) === key) setPreview(loaded)
    }

    const currentSessionID = () => {
      const route = api.route.current
      if (route.name !== "session") return undefined
      const params = route.params
      return params && typeof params.sessionID === "string" ? params.sessionID : undefined
    }

    const close = () => {
      cleanup()
      api.ui.dialog.clear()
    }

    createEffect(() => {
      const showing = showPreview()
      const id = previewID()
      if (previewTimer) clearTimeout(previewTimer)
      if (!showing || !id) return
      const cached = previewCache.get(previewKey(id))
      if (cached !== undefined) {
        setPreview(cached)
        return
      }
      // Never show another session's transcript beneath the new selection.
      setPreview({ text: "Loading…" })
      previewTimer = setTimeout(() => void loadPreview(id), 120)
    })

    const togglePreview = () => setShowPreview((value) => !value)

    const revealCursor = (index = cursor()) => {
      const id = selectableEntries()[index]?.id
      if (!id) return
      const flat = pickerRows()
      const target = flat.findIndex((row) => row.kind === "item" && row.entry.id === id)
      let start = Math.min(viewportStart(), maxViewportStart())
      if (target < start) start = target
      else while (start < target && !pickerWindow(flat, start, listHeight(), hasExcerpt, groupLines()).some(
        (row) => row.kind === "item" && row.entry.id === id,
      )) start++
      setViewportStart(Math.max(0, Math.min(start, maxViewportStart())))
    }
    const selectCursor = (index: number) => {
      const count = selectableEntries().length
      if (count === 0) return
      cancelDelete()
      const next = Math.max(0, Math.min(count - 1, index))
      revealCursor(next)
      setCursor(next)
    }
    const moveCursor = (delta: number) => selectCursor(cursor() + delta)

    // Match OpenTUI's scrollbox: honor every wheel event's delta. The viewport
    // stays independent of selection, so fast scrolling cannot recenter on hover.
    let scrollRemainder = 0
    const scrollPicker = (scroll?: { direction: string; delta: number }) => {
      if (showPreview() || !scroll || (scroll.direction !== "up" && scroll.direction !== "down")) return
      scrollRemainder += scroll.delta * (scroll.direction === "down" ? 1 : -1)
      const amount = Math.trunc(scrollRemainder)
      scrollRemainder -= amount
      setViewportStart((start) => Math.max(0, Math.min(maxViewportStart(), start + amount)))
    }

    // Delete confirmation lives in its own layer, registered only while a row
    // is armed, so y/n never shadow the search box's typing.
    let disposeConfirm: (() => void) | undefined
    let confirmTimer: ReturnType<typeof setTimeout> | undefined
    const cancelDelete = () => {
      if (confirmTimer) clearTimeout(confirmTimer)
      confirmTimer = undefined
      disposeConfirm?.()
      disposeConfirm = undefined
      setPendingDelete(undefined)
    }

    const confirmArmed = (): boolean => {
      const armed = pendingDelete()
      if (!armed) return false
      void deleteEntry(armed)
      return true
    }

    // Escape first closes the transcript overlay, then the picker. One Escape
    // can reach both the focused search input and the key layer (sometimes in
    // separate ticks), so ignore the duplicate that trails right behind.
    let escapeHandledAt = 0
    const handleEscape = () => {
      const now = Date.now()
      if (escapeHandledAt > now) return
      if (showPreview()) {
        setShowPreview(false)
        escapeHandledAt = now + 150
        return
      }
      if (menu.current()) {
        menu.close()
        escapeHandledAt = now + 150
        return
      }
      if (pendingDelete()) {
        cancelDelete()
        escapeHandledAt = now + 150
        return
      }
      cancelDelete()
      close()
    }

    const deleteEntry = async (entry: Entry) => {
      cancelDelete()
      try {
        const result = await api.client.session.delete({
          sessionID: entry.id,
          directory: entry.dir || undefined,
        })
        if (result && "error" in result && result.error) throw result.error
        const position = selectableEntries().findIndex((item) => item.id === entry.id)
        let remaining: Entry[]
        try {
          remaining = (await fetchEntries(api)).entries
        } catch (error) {
          deletedAt = position < 0 ? undefined : position
          poll.forget(entry.id)
          setAllEntries((current) => current.filter((item) => item.id !== entry.id))
          api.ui.toast({ message: withReason(`Deleted "${truncate(entry.title, 40)}", but could not refresh the list`, error), variant: "warning" })
          if (currentSessionID() === entry.id) api.route.navigate("home")
          return
        }
        if (remaining.some((item) => item.id === entry.id)) {
          setAllEntries(remaining)
          api.ui.toast({ message: "Session was not deleted", variant: "error" })
          return
        }
        deletedAt = position < 0 ? undefined : position
        poll.forget(entry.id)
        setAllEntries(remaining)
        api.ui.toast({ message: `Deleted "${truncate(entry.title, 40)}"`, variant: "info" })
        if (currentSessionID() === entry.id) api.route.navigate("home")
      } catch (error) {
        api.ui.toast({ message: withReason("Could not delete session", error), variant: "error" })
      }
    }

    const archiveEntry = async (entry: Entry) => {
      cancelDelete()
      if (!(await archiveSession(api, poll, entry))) return
      const position = selectableEntries().findIndex((item) => item.id === entry.id)
      deletedAt = position < 0 ? undefined : position
      setAllEntries((current) => current.filter((item) => item.id !== entry.id))
    }

    const armDelete = (entry: Entry) => {
      setPendingDelete(entry)
      if (confirmTimer) clearTimeout(confirmTimer)
      confirmTimer = setTimeout(cancelDelete, 5000)
      disposeConfirm?.()
      disposeConfirm = api.keymap.registerLayer({
        mode: "modal",
        priority: 20,
        bindings: [
          {
            key: "y",
            desc: "Confirm delete",
            preventDefault: true,
            cmd: () => {
              confirmArmed()
            },
          },
          {
            key: "alt+d",
            desc: "Confirm delete",
            preventDefault: true,
            cmd: () => {
              confirmArmed()
            },
          },
          {
            key: "enter",
            desc: "Confirm delete",
            preventDefault: true,
            cmd: () => {
              confirmArmed()
            },
          },
          { key: "n", desc: "Cancel delete", preventDefault: true, cmd: cancelDelete },
          { key: "escape", desc: "Cancel delete", preventDefault: true, cmd: cancelDelete },
        ],
      })
    }

    // A fork that finishes after the picker closed must not clear whatever dialog is open now.
    const forkEntry = (entry: Entry) => forkSession(api, entry, () => {
      if (!alive) return
      cleanup()
      api.ui.dialog.clear()
    })

    const choose = (entry?: Entry) => {
      const target = entry ?? selectableEntries()[cursor()]
      if (!target) return
      cleanup()
      api.ui.dialog.clear()
      api.route.navigate("session", { sessionID: target.id })
    }

    const selectEntry = (entry: Entry) => {
      const index = selectableEntries().findIndex((item) => item.id === entry.id)
      if (index >= 0) setCursor(index)
    }

    // Dialog keys live in modal mode. An Escape handled here must also absorb
    // the duplicate the focused search input raises for the same keypress.
    const menu = createContextMenu({
      mode: "modal",
      registerLayer: (layer) => api.keymap.registerLayer({
        ...layer,
        bindings: layer.bindings.map((binding) => binding.key === "escape"
          ? { ...binding, cmd: () => { escapeHandledAt = Date.now() + 150; binding.cmd() } }
          : binding),
      }),
      actions: {
        open: (entry) => choose(entry),
        preview: (entry) => {
          selectEntry(entry)
          setShowPreview(true)
        },
        workspace: (entry) => {
          close()
          openInWorkspace(api, entry)
        },
        copy: (entry) => copyResumeCommand(api, entry),
        fork: (entry) => void forkEntry(entry),
        rename: (entry) => {
          close()
          openRenameDialog(api, poll, entry, () => void openPicker(true))
        },
        pin: (entry) => onTogglePin("sessions", entry.id),
        archive: (entry) => void archiveEntry(entry),
        delete: (entry) => void deleteEntry(entry),
      },
      pinned: (entry) => pins().sessions.includes(entry.id),
      workspace: () => Boolean(workspaceCommand(api.options?.workspaceCommand)),
      blocked: () => false,
      onChange: setMenuState,
    })
    // The menu stays inside the dialog's list area and may cover the footer
    // (hidden while it is open), never the header or the search box.
    const menuView = createMenuView(api, menuState, () => listBox && {
      top: listBox.y,
      bottom: listBox.y + listBox.height + chromeGap() + hintLines().length,
    })
    createEffect(() => {
      const state = menuState()
      if (state && !selectableEntries().some((entry) => entry.id === state.entry.id)) menu.close()
    })
    // Terminal dimensions and chrome rows determine the list's screen bounds.
    const layoutKey = createMemo(() => `${tracked.size().width}:${termHeight()}:${chromeRows()}`)
    createEffect(on(layoutKey, () => {
      menu.close()
      revealCursor()
    }, { defer: true }))

    // Option-S/R match the sidebar and home list; Ctrl-S/D match the fzf picker.
    const pinSelectedSession = () => {
      const entry = selectableEntries()[cursor()]
      if (entry) onTogglePin("sessions", entry.id)
    }
    const pinSelectedDirectory = () => {
      const entry = selectableEntries()[cursor()]
      if (entry) onTogglePin("directories", entry.dir)
    }

    const disposeNav = api.keymap.registerLayer({
      mode: "modal",
      priority: 1,
      bindings: [
        { key: "up", desc: "Previous session", preventDefault: true, cmd: () => moveCursor(-1) },
        { key: "ctrl+p", desc: "Previous session", preventDefault: true, cmd: () => moveCursor(-1) },
        { key: "down", desc: "Next session", preventDefault: true, cmd: () => moveCursor(1) },
        { key: "ctrl+n", desc: "Next session", preventDefault: true, cmd: () => moveCursor(1) },
        { key: "pageup", desc: "Page up", preventDefault: true, cmd: () => moveCursor(-10) },
        { key: "pagedown", desc: "Page down", preventDefault: true, cmd: () => moveCursor(10) },
        { key: "home", desc: "First session", preventDefault: true, cmd: () => selectCursor(0) },
        {
          key: "end",
          desc: "Last session",
          preventDefault: true,
          cmd: () => selectCursor(selectableEntries().length - 1),
        },
        {
          key: "enter",
          desc: "Open session",
          preventDefault: true,
          cmd: () => {
            if (confirmArmed()) return
            choose()
          },
        },
        { key: "alt+p", desc: "Toggle transcript preview", preventDefault: true, cmd: togglePreview },
        ...["alt+s", "ctrl+s"].map((key) => ({ key, desc: "Pin session", preventDefault: true, cmd: pinSelectedSession })),
        ...["alt+r", "ctrl+d"].map((key) => ({ key, desc: "Pin directory", preventDefault: true, cmd: pinSelectedDirectory })),
        {
          key: "alt+d",
          desc: "Delete session",
          preventDefault: true,
          cmd: () => {
            if (confirmArmed()) return
            const target = selectableEntries()[cursor()]
            if (target) armDelete(target)
          },
        },
        {
          key: "ctrl+f",
          desc: "Fork session",
          preventDefault: true,
          cmd: () => {
            const target = selectableEntries()[cursor()]
            if (target) void forkEntry(target)
          },
        },
        {
          key: "ctrl+g",
          desc: "Toggle project scope",
          preventDefault: true,
          cmd: () => {
            const target = selectableEntries()[cursor()]
            if (scope()) setScope(undefined)
            else if (target) setScope(target.group)
          },
        },
        { key: "alt+w", desc: "Filter needs input", preventDefault: true, cmd: () => setWaitingOnly((value) => !value) },
        { key: "alt+k", desc: "Filter pinned sessions", preventDefault: true, cmd: () => setPinnedOnly((value) => !value) },
        {
          key: "escape",
          desc: "Close",
          preventDefault: true,
          cmd: handleEscape,
        },
      ],
    })

    const cleanup = () => {
      if (!alive) return
      alive = false
      if (showInPicker === showNotice) showInPicker = undefined
      if (noticeTimer) clearTimeout(noticeTimer)
      tracked.dispose()
      menu.close()
      if (confirmTimer) clearTimeout(confirmTimer)
      pickerState = { query: query(), scope: scope(), waitingOnly: waitingOnly(), pinnedOnly: pinnedOnly() }
      disposeNav()
      disposeConfirm?.()
      disposeConfirm = undefined
      if (previewTimer) clearTimeout(previewTimer)
    }

    api.ui.dialog.replace(
      () => (
        <box
          flexDirection="column"
          height={dialogHeight()}
          marginTop={dialogOffset()}
          paddingTop={1}
          paddingBottom={1}
          gap={chromeGap()}
          backgroundColor={api.theme.current.backgroundPanel}
        >
          <box paddingLeft={4} paddingRight={4} flexShrink={0}>
            <box flexDirection="row" justifyContent="space-between">
              <text attributes={TextAttributes.BOLD}>
                Sessions <span style={{ fg: api.theme.current.textMuted }}>({selectableEntries().length})</span>
              </text>
              <text style={{ fg: api.theme.current.textMuted }} onMouseUp={close}>
                esc
              </text>
            </box>
            <box paddingTop={chromeGap()}>
              <input
                focused
                placeholder={pickerPlaceholder(dialogWidth() - 8)}
                value={query()}
                placeholderColor={api.theme.current.textMuted}
                focusedBackgroundColor={api.theme.current.backgroundPanel}
                focusedTextColor={api.theme.current.text}
                cursorColor={api.theme.current.primary}
                cursorStyle={{ style: "line", blinking: false }}
                onMouseDown={() => menu.close()}
                onInput={(value) => {
                  if (pendingDelete()) return
                  menu.close()
                  setQuery(value)
                }}
                onSubmit={() => {
                  // The open menu's Enter chooses its item; never also open a row.
                  if (menuState() || confirmArmed()) return
                  choose()
                }}
                onKeyDown={(event) => {
                  if (event.name === "escape") {
                    event.preventDefault()
                    handleEscape()
                    return
                  }
                  if (event.ctrl && event.name === "x") {
                    event.preventDefault()
                    if (confirmArmed()) return
                    const target = selectableEntries()[cursor()]
                    if (target) armDelete(target)
                    return
                  }
                  if (event.ctrl && event.name === "f") {
                    event.preventDefault()
                    const target = selectableEntries()[cursor()]
                    if (target) void forkEntry(target)
                    return
                  }
                  if (pendingDelete()) {
                    if (event.name === "y" || event.name === "enter" || event.name === "return") {
                      event.preventDefault()
                      confirmArmed()
                      return
                    }
                    if (event.name === "n") {
                      event.preventDefault()
                      cancelDelete()
                      return
                    }
                  }
                }}
              />
            </box>
            <Show when={coverageLabel()}>
              <box paddingTop={chromeGap()}>
                <text wrapMode="none" style={{ fg: api.theme.current.textMuted }}>{truncateCells(coverageLabel(), dialogWidth() - 8)}</text>
              </box>
            </Show>
            <box flexDirection="row" gap={compactFilters() ? 1 : 2} paddingTop={chromeGap()}>
              <text flexShrink={0} wrapMode="none" style={{ fg: scope() ? api.theme.current.accent : api.theme.current.textMuted }} onMouseDown={() => {
                const group = currentProject()
                if (group) setScope(scope() === group ? undefined : group)
                else api.ui.toast({ message: "No current project to filter", variant: "info" })
              }}>
                {scope() ? `Project: ${truncateCells(scope()!, compactFilters() ? 10 : 22)}` : "Project: all"}
              </text>
              <text flexShrink={0} wrapMode="none" style={{ fg: waitingOnly() ? api.theme.current.warning : api.theme.current.textMuted }} onMouseDown={() => setWaitingOnly((value) => !value)}>
                {waitingOnly() ? (compactFilters() ? "● Input" : "● Needs input") : (compactFilters() ? "○ Input" : "○ Needs input")}
              </text>
              <text flexShrink={0} wrapMode="none" style={{ fg: pinnedOnly() ? api.theme.current.accent : api.theme.current.textMuted }} onMouseDown={() => setPinnedOnly((value) => !value)}>
                {pinnedOnly() ? (compactFilters() ? "★ Pin" : "★ Pinned") : (compactFilters() ? "☆ Pin" : "☆ Pinned")}
              </text>
            </box>
            <ContextMenuOverlay api={api} menu={menu} view={menuView} />
          </box>
          <box
            ref={(box: { y: number; height: number }) => { listBox = box }}
            flexDirection="column"
            flexGrow={1}
            overflow="hidden"
            onMouseScroll={(event: { scroll?: { direction: string; delta: number } }) => {
              menu.close()
              scrollPicker(event.scroll)
            }}
          >
            <For each={visiblePickerRows()}>
                {(row) => {
                  if (row.kind === "group") return (
                    <box flexDirection="row" paddingTop={row.continued || groupLines() === 1 ? 0 : 1} paddingLeft={4} paddingRight={4}
                      onMouseDown={() => {
                        menu.close()
                        setCollapsed((state) => ({ ...state, [row.dir]: !state[row.dir] }))
                      }}>
                      <text flexGrow={1} flexShrink={1} wrapMode="none" style={{ fg: api.theme.current.accent }} attributes={TextAttributes.BOLD}>
                        {collapsed()[row.dir] && !query().trim() ? "▸ " : "▾ "}{row.pinned ? "★ " : ""}{row.label}
                      </text>
                      <text flexShrink={0} style={{ fg: api.theme.current.textMuted }}> ({row.count})</text>
                    </box>
                  )
                  const excerpt = createMemo(() => transcriptMatchExcerpt(searchIndex().get(row.entry.id), row.entry, query()))
                  return (
                    <box
                      flexDirection="column"
                      paddingLeft={6}
                      paddingRight={4}
                      backgroundColor={
                        row.entry.id === selectableEntries()[cursor()]?.id
                          ? api.theme.current.backgroundElement
                          : RGBA.fromInts(0, 0, 0, 0)
                      }
                      onMouseMove={() => {
                        // Repainting under a stationary pointer must not select
                        // another row while the wheel is moving the viewport.
                        const index = selectableEntries().findIndex((entry) => entry.id === row.entry.id)
                        if (index >= 0) setCursor(index)
                      }}
                      onMouseDown={(event: { button?: number; x: number; y: number; stopPropagation: () => void }) => {
                        if (event.button === RIGHT_BUTTON) {
                          event.stopPropagation()
                          cancelDelete()
                          selectEntry(row.entry)
                          menu.open(row.entry, event.x, event.y)
                        } else {
                          menu.close()
                          choose(row.entry)
                        }
                      }}
                    >
                      <box flexDirection="row" gap={1}>
                      <text flexShrink={0} style={{ fg: row.entry.id === selectableEntries()[cursor()]?.id
                        ? api.theme.current.text : api.theme.current.textMuted }}>
                        {row.last ? "└" : "├"}
                      </text>
                      <Show when={row.entry.id === currentSessionID()}>
                        <text
                          flexShrink={0}
                          style={{
                            fg:
                              row.entry.id === selectableEntries()[cursor()]?.id
                                ? api.theme.current.text
                                : api.theme.current.primary,
                          }}
                        >
                          ●
                        </text>
                      </Show>
                      <Highlighted
                        fit
                        text={`${pins().sessions.includes(row.entry.id) ? "★ " : ""}${truncate(row.entry.title, pins().sessions.includes(row.entry.id) ? 59 : 61)}`}
                        query={titleHighlightQuery(row.entry.title, parsedQuery())}
                        bold={row.entry.id === selectableEntries()[cursor()]?.id}
                        color={
                          row.entry.id === selectableEntries()[cursor()]?.id
                            ? api.theme.current.text
                            : api.theme.current.text
                        }
                        matchColor={
                          row.entry.id === selectableEntries()[cursor()]?.id
                            ? api.theme.current.text
                            : api.theme.current.warning
                        }
                      />
                      <text
                        flexShrink={0}
                        style={{
                          fg:
                            pendingDelete()?.id === row.entry.id
                              ? api.theme.current.error
                              : row.entry.id === selectableEntries()[cursor()]?.id
                                ? api.theme.current.text
                                : api.theme.current.textMuted,
                        }}
                      >
                        {pendingDelete()?.id === row.entry.id
                          ? "press y to delete"
                          : `${ago(row.entry.updated)}${
                              parsedQuery().text &&
                              !`${row.entry.title} ${row.entry.dir}`.toLowerCase().includes(parsedQuery().text)
                                ? " · transcript match"
                                : ""
                            }`}
                      </text>
                      </box>
                      <Show when={excerpt()}>
                        {(match: Accessor<string>) => (
                          <box flexDirection="row" gap={1} paddingLeft={2}>
                            <text flexShrink={0} style={{ fg: api.theme.current.textMuted }}>↳</text>
                            <Highlighted
                              fit
                              text={match()}
                              query={parsedQuery().text}
                              color={row.entry.id === selectableEntries()[cursor()]?.id ? api.theme.current.text : api.theme.current.textMuted}
                              matchColor={api.theme.current.warning}
                            />
                          </box>
                        )}
                      </Show>
                    </box>
                  )
                }}
              </For>
              <Show when={matchedGroups().length === 0}>
                <box paddingLeft={4} paddingRight={4}>
                  <text style={{ fg: api.theme.current.textMuted }}>
                    {waitingOnly() && waitingCoverage() === "loading"
                        ? "Checking which sessions need input…"
                      : waitingOnly() && waitingCoverage() === "unavailable"
                        ? "Needs-input data unavailable · turn off the filter"
                      : (pinnedOnly() || parsedQuery().pinned) && pins().sessions.length === 0
                        ? "No pinned sessions yet · option+s pins a session"
                      : !indexProgress().complete && parsedQuery().text
                        ? "No matches yet · still searching transcripts…"
                      : scope()
                        ? `No matches in ${scope()} · ctrl+g for all projects`
                        : waitingOnly()
                          ? "No sessions need input with these filters"
                        : "No sessions match · try another search"}
                  </text>
                </box>
              </Show>
            </box>
          <box paddingLeft={4} paddingRight={4} flexShrink={0} flexDirection="column" height={hintLines().length}>
            <Show
              when={pendingDelete()}
              fallback={
                <Show when={!menuState()}>
                  <Show
                    when={footerNotice()}
                    fallback={
                      <For each={hintLines()}>
                        {(line) => <text wrapMode="none" style={{ fg: api.theme.current.textMuted }}>{line}</text>}
                      </For>
                    }
                  >
                    {(toast: Accessor<Toast>) => (
                      <text wrapMode="none" style={{ fg: toast().variant === "error" ? api.theme.current.error : api.theme.current.text }}>
                        {truncateCells(toast().message, dialogWidth() - 8)}
                      </text>
                    )}
                  </Show>
                </Show>
              }
            >
              <text wrapMode="none" style={{ fg: api.theme.current.warning }}>
                {dialogWidth() < 70
                  ? "y delete · n cancel"
                  : `Delete "${truncateCells(pendingDelete()!.title, dialogWidth() - 40)}"? y confirm · n cancel`}
              </text>
            </Show>
          </box>
          <Show when={showPreview()}>
            <box
              position="absolute"
              left={0}
              top={0}
              width={dialogWidth()}
              height={dialogHeight()}
              flexDirection="column"
              backgroundColor={api.theme.current.backgroundPanel}
              paddingLeft={4}
              paddingRight={4}
              paddingTop={1}
              paddingBottom={1}
              gap={1}
            >
              <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
                <text attributes={TextAttributes.BOLD}>
                  {previewID() ? truncateCells(selectableEntries()[cursor()]!.title, dialogWidth() - 18) : "Preview"}
                </text>
                <text style={{ fg: api.theme.current.textMuted }}>esc close</text>
              </box>
              <Show when={previewID()}>
                <box flexDirection="row" gap={1} flexShrink={0}>
                  <text flexGrow={1} flexShrink={1} wrapMode="none" style={{ fg: api.theme.current.textMuted }}>
                    {prettyDir(selectableEntries()[cursor()]!.dir, process.env.HOME ?? "")}
                  </text>
                  <text flexShrink={0} wrapMode="none" style={{ fg: api.theme.current.textMuted }}>
                    {ago(selectableEntries()[cursor()]!.updated)}
                  </text>
                </box>
              </Show>
              <Show when={previewID() ? preview().match : undefined}>
                {(match: Accessor<{ excerpt: string; count: number }>) => (
                  <box flexDirection="row" gap={1} flexShrink={0}>
                    <Highlighted
                      fit
                      text={`↳ ${match().excerpt}`}
                      query={parsedQuery().text}
                      color={api.theme.current.textMuted}
                      matchColor={api.theme.current.accent}
                    />
                    <Show when={dialogWidth() >= 40}>
                      <text flexShrink={0} wrapMode="none" style={{ fg: api.theme.current.textMuted }}>
                        {match().count === 1 ? "1 match" : `newest of ${match().count}`}
                      </text>
                    </Show>
                  </box>
                )}
              </Show>
              <scrollbox ref={(box: { scrollTo(position: number): void }) => { previewScroll = box }} flexGrow={1} scrollbarOptions={{ visible: false }}>
                <Show when={previewID()} fallback={<text style={{ fg: api.theme.current.textMuted }}>Select a session to preview</text>}>
                  <Show when={preview().text} fallback={<text style={{ fg: api.theme.current.textMuted }}>Loading…</text>}>
                    {(text: Accessor<string>) =>
                      getMarkdownStyle(api.theme.current, (api.renderer as any)?.nativeSession) ? (
                        <markdown
                          content={text()}
                          syntaxStyle={getMarkdownStyle(api.theme.current, (api.renderer as any)?.nativeSession)!}
                          treeSitterClient={getTreeSitterClient()}
                        />
                      ) : (
                        <text wrapMode="word">{text()}</text>
                      )
                    }
                  </Show>
                </Show>
              </scrollbox>
              <text flexShrink={0} wrapMode="none" style={{ fg: api.theme.current.textMuted }}>
                {dialogWidth() < 48 ? "↑↓ session · esc back" : "↑↓ switch session · esc back to picker"}
              </text>
            </box>
          </Show>
        </box>
      ),
      () => {
        cleanup()
      },
    )
    api.ui.dialog.setSize("xlarge")
  }

  // Read-only digest dialog: spend per project, last day beside lifetime.
  // Same message-level sums as `sesh costs`; the dialog just renders them.
  const openCosts = async (command = false) => {
    if (!command && api.mode.current() !== BASE_MODE) return
    if (!command && api.renderer.currentFocusedEditor === null) return
    type CostRow = { directory: string; window: number; lifetime: number; sessions: number }
    let rows: CostRow[] = []
    let failed = false
    let failure: unknown
    try {
      const db = await openTranscriptDb()
      if (!db) failed = true
      else {
        try {
          const cutoff = Date.now() - 86400000
          const legacyTables = db.query("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('session', 'message')").get()
          const raw = (db.query(costRowsQuery(cutoff, legacyTables?.count === 2)).all() ?? []) as {
            directory: unknown
            window_cost: unknown
            lifetime_cost: unknown
            sessions: unknown
          }[]
          rows = raw
            .filter(
              (
                row,
              ): row is {
                directory: string
                window_cost: number
                lifetime_cost: number
                sessions: number
              } =>
                typeof row?.directory === "string" &&
                typeof row?.window_cost === "number" &&
                typeof row?.lifetime_cost === "number" &&
                typeof row?.sessions === "number" &&
                row.lifetime_cost > 0,
            )
            .map((row) => ({
              directory: row.directory,
              window: row.window_cost,
              lifetime: row.lifetime_cost,
              sessions: row.sessions,
            }))
        } finally {
          db.close()
        }
      }
    } catch (error) {
      failed = true
      failure = error
    }
    const money = (n: number) => (n === 0 ? "—" : `$${n.toFixed(2)}`)
    const totals = {
      window: Math.round(rows.reduce((sum, row) => sum + row.window, 0) * 10000) / 10000,
      lifetime: Math.round(rows.reduce((sum, row) => sum + row.lifetime, 0) * 10000) / 10000,
      sessions: rows.reduce((sum, row) => sum + row.sessions, 0),
    }
    const home = process.env.HOME ?? ""
    // Columns: project, then 24h and total spend and the number of sessions
    // that recorded cost. The dialog is at most 88 wide minus 8 of padding.
    const tracked = trackSize(api)
    const inner = () => Math.max(20, Math.min(88, tracked.size().width - 2) - 8)
    // Project rows show "—" for no spend; the total line always shows an amount.
    const totalMoney = (n: number) => `$${n.toFixed(2)}`
    const cell = (label: string, pick: (row: CostRow) => string, total: string) =>
      Math.max(label.length, total.length, ...rows.map((row) => pick(row).length))
    const dayWidth = cell("24h", (row) => money(row.window), totalMoney(totals.window))
    const totalWidth = cell("Total", (row) => money(row.lifetime), totalMoney(totals.lifetime))
    const sessionsWidth = cell("Sess", (row) => String(row.sessions), String(totals.sessions))
    // Secondary columns go first when the project name would starve: sessions, then 24h.
    const PROJECT_MIN = 16
    const showSessions = () => inner() - (dayWidth + totalWidth + sessionsWidth + 6) >= PROJECT_MIN
    const showDay = () => inner() - (dayWidth + totalWidth + 4 + (showSessions() ? sessionsWidth + 2 : 0)) >= PROJECT_MIN
    const projectWidth = () => Math.max(
      8,
      inner() - totalWidth - 2 - (showDay() ? dayWidth + 2 : 0) - (showSessions() ? sessionsWidth + 2 : 0),
    )
    const gap = () => (tracked.size().height < 20 ? 0 : 1)
    // The heading and total stay put; only the project rows scroll.
    const listHeight = () => {
      const rows = tracked.size().height
      return Math.max(1, (rows < 20 ? rows - 6 : Math.floor(rows * 0.6)) - 5 - 2 * gap())
    }
    let costScroll: { scrollTop: number; height: number; scrollTo: (top: number) => void } | undefined
    const scrollBy = (delta: number) => costScroll?.scrollTo(Math.max(0, costScroll.scrollTop + delta))
    const disposeKeys = api.keymap.registerLayer({
      mode: "modal",
      bindings: [
        { key: "up", desc: "Scroll up", preventDefault: true, cmd: () => scrollBy(-1) },
        { key: "ctrl+p", desc: "Scroll up", preventDefault: true, cmd: () => scrollBy(-1) },
        { key: "down", desc: "Scroll down", preventDefault: true, cmd: () => scrollBy(1) },
        { key: "ctrl+n", desc: "Scroll down", preventDefault: true, cmd: () => scrollBy(1) },
        { key: "pageup", desc: "Page up", preventDefault: true, cmd: () => scrollBy(-Math.max(1, listHeight() - 1)) },
        { key: "pagedown", desc: "Page down", preventDefault: true, cmd: () => scrollBy(Math.max(1, listHeight() - 1)) },
        { key: "home", desc: "First project", preventDefault: true, cmd: () => costScroll?.scrollTo(0) },
        { key: "end", desc: "Last project", preventDefault: true, cmd: () => costScroll?.scrollTo(Number.MAX_SAFE_INTEGER) },
        { key: "escape", desc: "Close", preventDefault: true, cmd: () => api.ui.dialog.clear() },
      ],
    })
    const columns = (project: () => string, day: string, total: string, sessionCount: string, tone: "head" | "body" | "total") => {
      const color = tone === "total" ? api.theme.current.text : api.theme.current.textMuted
      const bold = tone === "total" ? TextAttributes.BOLD : undefined
      return (
        <box flexDirection="row" gap={2} height={1} flexShrink={0}>
          <text width={projectWidth()} flexShrink={0} wrapMode="none" attributes={bold} style={{ fg: tone === "head" ? color : api.theme.current.text }}>
            {project()}
          </text>
          <Show when={showDay()}>
            <text width={dayWidth} flexShrink={0} wrapMode="none" attributes={bold} style={{ fg: tone === "body" || tone === "total" ? api.theme.current.success : color }}>
              {day.padStart(dayWidth)}
            </text>
          </Show>
          <text width={totalWidth} flexShrink={0} wrapMode="none" attributes={bold} style={{ fg: color }}>
            {total.padStart(totalWidth)}
          </text>
          <Show when={showSessions()}>
            <text width={sessionsWidth} flexShrink={0} wrapMode="none" attributes={bold} style={{ fg: color }}>
              {sessionCount.padStart(sessionsWidth)}
            </text>
          </Show>
        </box>
      )
    }
    api.ui.dialog.replace(
      () => (
        <box flexDirection="column" paddingLeft={4} paddingRight={4} paddingTop={1} gap={gap()} backgroundColor={api.theme.current.backgroundPanel}>
          <box flexDirection="column" flexShrink={0}>
            <text flexShrink={0} wrapMode="none" attributes={TextAttributes.BOLD}>
              Cost digest{" "}
              <span style={{ fg: api.theme.current.textMuted }}>(per project)</span>
            </text>
            <Show when={!failed && rows.length > 0}>
              {columns(() => "Project", "24h", "Total", "Sess", "head")}
              {columns(() => "All projects", totalMoney(totals.window), totalMoney(totals.lifetime), String(totals.sessions), "total")}
            </Show>
          </box>
          <Show
            when={!failed && rows.length > 0}
            fallback={
              <text style={{ fg: api.theme.current.textMuted }}>
                {failed ? `${withReason("Cost data unavailable", failure)}.` : "No assistant cost recorded."}
              </text>
            }
          >
            <scrollbox
              ref={(box: typeof costScroll) => { costScroll = box }}
              height={listHeight()}
              scrollbarOptions={{ visible: false }}
            >
              <For each={rows}>
                {(row) => columns(() => fitDir(row.directory, home, projectWidth()), money(row.window), money(row.lifetime), String(row.sessions), "body")}
              </For>
            </scrollbox>
          </Show>
          <box flexShrink={0}>
            <text wrapMode="none" style={{ fg: api.theme.current.textMuted }}>
              {tracked.size().width < 60 ? "↑↓ scroll · esc close" : "↑↓/PgUp/PgDn scroll · esc close"}
            </text>
          </box>
        </box>
      ),
      () => {
        tracked.dispose()
        disposeKeys()
      },
    )
    api.ui.dialog.setSize("large")
  }

  // Triage dialog: the waiting set as an openable list. Enter opens the
  // highlighted session; the sidebar section stays the always-visible view.
  let lastNeedsID: string | undefined
  const openNeeds = async (command = false) => {
    if (!command && api.mode.current() !== BASE_MODE) return
    if (!command && api.renderer.currentFocusedEditor === null) return
    let items: { entry: Entry; reason: string; since?: number }[] = []
    try {
      const { entries } = await fetchEntries(api)
      let waiting: Map<string, WaitingDetail>
      try {
        waiting = await queryWaitingDetails(dbClient.run, api.state.session.isWorking)
      } catch (error) {
        api.ui.toast({ message: withReason("Needs-input data unavailable", error), variant: "error" })
        return
      }
      items = entries
        .filter((entry) => waiting.has(entry.id))
        .map((entry) => ({
          entry,
          reason: waiting.get(entry.id)?.reason === "question" ? "awaiting answer" : "run stuck",
          since: waiting.get(entry.id)?.since,
        }))
        .sort((a, b) => (a.since ?? a.entry.updated) - (b.since ?? b.entry.updated))
    } catch (error) {
      api.ui.toast({ message: withReason("Could not load sessions", error), variant: "error" })
      return
    }
    if (items.length === 0) {
      api.ui.toast({ message: "No sessions are waiting on you.", variant: "info" })
      return
    }
    const route = api.route.current
    const currentID = route.name === "session" ? route.params?.sessionID : undefined
    const previous = items.findIndex((item) => item.entry.id === (currentID ?? lastNeedsID))
    const [cursor, setCursor] = createSignal(previous < 0 ? 0 : (previous + 1) % items.length)
    let needsScroll: { scrollTop: number; width: number; height: number; scrollTo: (top: number) => void } | undefined
    let needsViewport = { width: 0, height: 0 }
    const revealCursor = () => {
      const row = cursor()
      if (!needsScroll || needsScroll.height <= 0) return
      if (row < needsScroll.scrollTop) needsScroll.scrollTo(row)
      else if (row >= needsScroll.scrollTop + needsScroll.height) needsScroll.scrollTo(row - needsScroll.height + 1)
    }
    createEffect(revealCursor)
    const moveCursor = (delta: number) =>
      setCursor((value) => Math.max(0, Math.min(items.length - 1, value + delta)))
    const choose = (target = items[cursor()]) => {
      if (!target) return
      lastNeedsID = target.entry.id
      disposeNav()
      api.ui.dialog.clear()
      api.route.navigate("session", { sessionID: target.entry.id })
    }
    const disposeNav = api.keymap.registerLayer({
      mode: "modal",
      bindings: [
        { key: "up", desc: "Previous session", preventDefault: true, cmd: () => moveCursor(-1) },
        { key: "ctrl+p", desc: "Previous session", preventDefault: true, cmd: () => moveCursor(-1) },
        { key: "down", desc: "Next session", preventDefault: true, cmd: () => moveCursor(1) },
        { key: "ctrl+n", desc: "Next session", preventDefault: true, cmd: () => moveCursor(1) },
        { key: "enter", desc: "Open session", preventDefault: true, cmd: () => choose() },
        { key: "n", desc: "Open next waiting session", preventDefault: true, cmd: () => {
          const at = items.findIndex((item) => item.entry.id === currentID)
          choose(items[at < 0 ? cursor() : (at + 1) % items.length])
        } },
        {
          key: "escape",
          desc: "Close",
          preventDefault: true,
          cmd: () => api.ui.dialog.clear(),
        },
      ],
    })
    const home = process.env.HOME ?? ""
    // Fixed column widths so every cell truncates with an ellipsis instead of
    // being clipped by its neighbour: the dialog is at most 88 wide, minus its
    // padding (8) and the row padding (2).
    const tracked = trackSize(api)
    const wide = () => tracked.size().width >= 80
    const inner = () => Math.max(20, Math.min(88, tracked.size().width - 2) - 10)
    const metaText = (item: (typeof items)[number]) => {
      const time = item.since === undefined ? "waiting (start unknown)" : `waiting ${ago(item.since)}`
      return { dir: prettyDir(item.entry.dir, home), time }
    }
    const reasonWidth = () => (wide() ? 15 : 6)
    const metas = items.map(metaText)
    const timeWidth = Math.max(0, ...metas.map((meta) => meta.time.length))
    const metaWidth = () => wide()
      ? Math.min(Math.max(...metas.map((meta) => stringWidth(meta.dir) + 3 + meta.time.length)), Math.max(timeWidth, Math.floor(inner() * 0.4)))
      : 0
    const titleWidth = () => Math.max(8, inner() - reasonWidth() - 2 - (wide() ? metaWidth() + 2 : 0))
    // The wait time stays whole; the directory shortens, or drops when it
    // would keep fewer than four columns.
    const metaLabel = (item: (typeof items)[number]) => {
      const { dir, time } = metaText(item)
      const room = metaWidth() - time.length - 3
      return room >= 4 ? `${fitDir(dir, home, room)} · ${time}` : truncateCells(time, metaWidth())
    }
    api.ui.dialog.replace(
      () => (
        <box flexDirection="column" paddingLeft={4} paddingRight={4} paddingTop={1} gap={1} backgroundColor={api.theme.current.backgroundPanel}>
          <text flexShrink={0} wrapMode="none" attributes={TextAttributes.BOLD}>
            Needs input{" "}
            <span style={{ fg: api.theme.current.textMuted }}>
              ({wide() ? `${items.length} · longest waiting first` : items.length})
            </span>
          </text>
          <scrollbox
            ref={(box) => { needsScroll = box; queueMicrotask(revealCursor) }}
            renderAfter={() => {
              if (!needsScroll) return
              const { width, height } = needsScroll
              if (width === needsViewport.width && height === needsViewport.height) return
              needsViewport = { width, height }
              revealCursor()
            }}
            height={Math.max(1, Math.floor(tracked.size().height * 0.6) - 6)}
            scrollbarOptions={{ visible: false }}
          >
            <For each={items}>
              {(item, index) => (
                <box
                  flexDirection="row"
                  gap={2}
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={
                    index() === cursor()
                      ? api.theme.current.backgroundElement
                      : RGBA.fromInts(0, 0, 0, 0)
                  }
                  onMouseDown={() => {
                    setCursor(index())
                    choose(item)
                  }}
                >
                  <text
                    width={titleWidth()}
                    flexShrink={0}
                    wrapMode="none"
                    style={{ fg: api.theme.current.text }}
                  >
                    {truncateCells(item.entry.title, titleWidth() - 1)}
                  </text>
                  <text
                    width={reasonWidth()}
                    flexShrink={0}
                    wrapMode="none"
                    style={{
                      fg:
                        index() === cursor()
                          ? api.theme.current.text
                          : api.theme.current.warning,
                    }}
                  >
                    {!wide() ? (item.reason === "awaiting answer" ? "answer" : "stuck") : item.reason}
                  </text>
                  <Show when={wide()}>
                  <text
                    width={metaWidth()}
                    flexShrink={0}
                    wrapMode="none"
                    style={{
                      fg:
                        index() === cursor()
                          ? api.theme.current.text
                          : api.theme.current.textMuted,
                    }}
                  >
                    {metaLabel(item)}
                  </text>
                  </Show>
                </box>
              )}
            </For>
          </scrollbox>
          <box flexShrink={0}>
            <text wrapMode="none" style={{ fg: api.theme.current.textMuted }}>
              {!wide() ? "↑↓ move · enter open · esc close" : "↑↓ navigate · enter open · n open next waiting · esc close"}
            </text>
          </box>
        </box>
      ),
      () => {
        tracked.dispose()
        disposeNav()
      },
    )
    api.ui.dialog.setSize("large")
  }

  api.command?.register(() => [
    {
      title: "Pick session (all directories)",
      value: "sesh.pick",
      description: "Switch to any session across all project directories",
      category: "Sessions",
      slash: { name: "sesh" },
      onSelect: () => {
        void openPicker(true)
      },
    },
    {
      title: "Cost digest (per project)",
      value: "sesh.costs",
      description: "Spend per project, last day and lifetime",
      category: "Sessions",
      slash: { name: "sesh-costs" },
      onSelect: () => {
        void openCosts(true)
      },
    },
    {
      title: "Sessions waiting on you",
      value: "sesh.needs",
      description: "Unanswered questions and stuck runs",
      category: "Sessions",
      slash: { name: "sesh-needs" },
      onSelect: () => {
        void openNeeds(true)
      },
    },
    ...(api.options?.showSidebar === false ? [] : [{
      title: "Toggle sidebar directory grouping",
      value: "sesh.grouping",
      description: "Switch the sidebar between directory groups and one list",
      category: "Sessions",
      slash: { name: "sesh-grouping" },
      onSelect: toggleGrouping,
    }]),
  ])

  const disposePickerKey = api.keymap.registerLayer({
    bindings: [{ key: "alt+o", desc: "Pick session", preventDefault: true, cmd: () => void openPicker() }],
  })
  onCleanup(disposePickerKey)
}

let hostOwner: ReturnType<typeof getOwner> = null

function adaptTheme(theme: Plugin.Context["theme"]) {
  const opaque = (color: RGBA) => RGBA.fromValues(color.r, color.g, color.b, 1)
  return {
    text: theme.text.base,
    textMuted: theme.text.muted,
    background: theme.background.base,
    backgroundPanel: opaque(theme.background.raised.base),
    backgroundElement: opaque(theme.background.raised.high),
    border: theme.border.base,
    borderActive: theme.hue.accent[200],
    borderSubtle: theme.border.base,
    accent: theme.hue.accent[200],
    primary: theme.hue.accent[200],
    secondary: theme.text.action.secondary.base,
    error: theme.text.feedback.error.base,
    warning: theme.text.feedback.warning.base,
    success: theme.text.feedback.success.base,
    info: theme.text.feedback.info.base,
    selectedListItemText: theme.text.base,
    syntaxComment: theme.syntax.comment,
    syntaxString: theme.syntax.string,
    syntaxNumber: theme.syntax.number,
    syntaxKeyword: theme.syntax.keyword,
    syntaxType: theme.syntax.type,
    syntaxFunction: theme.syntax.function,
    syntaxOperator: theme.syntax.operator,
    syntaxVariable: theme.syntax.variable,
    syntaxPunctuation: theme.syntax.punctuation,
    markdownLink: theme.markdown.link,
    markdownLinkText: theme.markdown.linkText,
    markdownBlockQuote: theme.markdown.blockQuote,
  }
}

function createApi(ctx: Plugin.Context) {
  const [dialogOpen, setDialogOpen] = createSignal(false)
  let sourceTheme: Plugin.Context["theme"] | undefined
  let currentTheme: ReturnType<typeof adaptTheme>
  const slotDisposers: Array<() => void> = []
  return {
    get options(): Plugin.Context["options"] {
      return ctx.options
    },
    dispose() {
      for (const dispose of slotDisposers.splice(0)) dispose()
    },
    theme: {
      get current() {
        if (sourceTheme !== ctx.theme) {
          sourceTheme = ctx.theme
          currentTheme = adaptTheme(sourceTheme)
        }
        return currentTheme!
      },
    },
    ui: {
      toast(opts: { title?: string; message: string; variant?: "info" | "warning" | "error" | "success" }) {
        ctx.ui.toast.show({
          title: opts.title ?? "Sessions",
          message: opts.message,
          variant: opts.variant ?? "info",
        })
      },
      dialog: {
        clear() {
          ctx.ui.dialog.clear()
          setDialogOpen(false)
        },
        replace(render: () => any, onClose?: () => void) {
          let closed = false
          ctx.ui.dialog.show(render, () => {
            if (closed) return
            closed = true
            setDialogOpen(false)
            onClose?.()
          })
          setDialogOpen(true)
        },
        setSize(size: Parameters<Plugin.Context["ui"]["dialog"]["set"]>[0]["size"]) {
          ctx.ui.dialog.set({ size })
        },
        // V2's Dialog has no reactive open/isOpen accessor; track it locally
        // from the replace/clear calls above and the host's onClose callback.
        get open() {
          return dialogOpen()
        },
      },
    },
    route: {
      get current() {
        const r = ctx.ui.router.current()
        if (r.type === "session") {
          return { name: "session", params: { sessionID: r.sessionID } }
        }
        return { name: r.type, params: {} }
      },
      navigate(name: string, params?: { sessionID?: string }) {
        if (name === "session" && params?.sessionID) {
          ctx.ui.router.navigate({ type: "session", sessionID: params.sessionID })
        } else if (name === "home") {
          ctx.ui.router.navigate({ type: "home" })
        }
      },
    },
    state: {
      path: {
        get directory() {
          return ctx.location?.directory ?? process.cwd()
        },
      },
      session: {
        status(id: string) {
          return ctx.data.session.status(id)
        },
        isWorking: (id: string) => isWorkingHere(ctx.data.session, id),
      },
    },
    mode: {
      current() {
        return ctx.keymap.mode.current()
      },
    },
    renderer: {
      get height() {
        return ctx.renderer?.height ?? 40
      },
      get width() {
        return ctx.renderer?.width ?? 120
      },
      get root() {
        return ctx.renderer.root
      },
      get currentFocusedEditor() {
        return ctx.renderer.currentFocusedEditor
      },
      get keyInput() {
        return ctx.renderer.keyInput
      },
      copyToClipboard(text: string): boolean {
        return ctx.renderer.copyToClipboardOSC52(text)
      },
      get nativeSession() {
        return (ctx.renderer as any)?.nativeSession
      },
      on(event: string, handler: (...args: any[]) => void) {
        ctx.renderer.on(event, handler)
      },
      off(event: string, handler: (...args: any[]) => void) {
        ctx.renderer.off(event, handler)
      },
    },
    keymap: {
      registerLayer(layer: {
        mode?: string
        priority?: number
        bindings?: Array<{ key: string; desc?: string; preventDefault?: boolean; cmd: () => void }>
      }) {
        return runWithOwner(hostOwner, () => createRoot((dispose) => {
          ctx.keymap.layer(() => ({
            mode: layer.mode ?? "base",
            priority: layer.priority ?? 20,
            commands: (layer.bindings ?? []).map((b) => ({
              title: b.desc,
              bind: b.key,
              run: () => {
                b.cmd()
              },
            })),
          }))
          return dispose
        }))!
      },
    },
    slots: {
      register(cfg: { order?: number; slots: Record<string, () => any> }) {
        if (cfg.slots.sidebar_content && ctx.options?.showSidebar !== false) {
          slotDisposers.push(ctx.ui.slot({
            ...(ctx.options?.sidebarPlacement === "prepend"
              ? { prepend: "sidebar.content" as const }
              : { append: "sidebar.content" as const }),
            render: cfg.slots.sidebar_content as any,
          }))
        }
        if (cfg.slots.home_bottom && ctx.options?.showHome !== false) {
          slotDisposers.push(ctx.ui.slot({
            append: "prompt.footer",
            render: cfg.slots.home_bottom as any,
          }))
        }
      },
    },
    command: {
      register(factory: () => Array<{
        title: string
        value: string
        description?: string
        category?: string
        slash?: { name: string }
        onSelect: () => void
      }>) {
        ctx.keymap.layer(() => ({
          mode: "global",
          priority: 20,
          commands: factory().map((cmd) => ({
            id: cmd.value,
            title: cmd.title,
            description: cmd.description,
            group: cmd.category,
            palette: true,
            slash: cmd.slash ? { name: cmd.slash.name } : undefined,
            run: () => {
              cmd.onSelect()
            },
          })),
        }))
      },
    },
    client: {
      project: {
        async list() {
          const res: any = await ctx.client.project.list()
          return { data: Array.isArray(res) ? res : (res?.data ?? []) }
        },
      },
      session: {
        async update(req: { sessionID: string; title?: string; archived?: boolean }) {
          await ctx.client.session.update(req)
          return { data: undefined as undefined, error: undefined as unknown }
        },
        async delete(req: { sessionID: string; directory?: string }) {
          await ctx.client.session.remove({ sessionID: req.sessionID })
          return { data: undefined }
        },
        async fork(req: { sessionID: string; directory?: string }) {
          const res = await ctx.client.session.fork({ sessionID: req.sessionID })
          return { data: res }
        },
        async messages(req: { sessionID: string; preview?: boolean; active?: () => boolean }) {
          let cursor: string | undefined
          const all = []
          do {
            if (req.active && !req.active()) break
            const res = await ctx.client.message.list({ sessionID: req.sessionID, order: req.preview ? "desc" : "asc", limit: 100, cursor })
            all.push(...res.data)
            const next = res.cursor.next
            if (req.preview || !next || next === cursor) break
            cursor = next
          } while (true)
          if (req.preview) all.reverse()
          const messages = all.map((m) => {
            let text = ""
            if (m.type === "user") text = m.text ?? ""
            else if (m.type === "assistant") {
              text = (m.content ?? [])
                .filter((c) => c.type === "text")
                .map((c) => c.text)
                .join("\n")
            }
            return {
              id: m.id,
              info: { role: m.type },
              parts: [{ type: "text", text }],
            }
          })
          return { data: messages }
        },
      },
      experimental: {
        session: {
          async list(input: { limit: number; cursor?: string; roots?: boolean; directory?: string }) {
            const res = await ctx.client.session.list({ parentID: null, order: "desc", limit: input.limit, cursor: input.cursor })
            return { cursor: res.cursor, data: res.data.map((s) => ({
                ...s,
                directory: s.location?.directory ?? "",
              })) }
          },
        },
      },
    },
  }
}

export default Plugin.define({
  id: "sesh-panel",
  async setup(ctx) {
    const client = dbClient = createDbClient()
    const api = createApi(ctx)
    let initialized = false
    const disposeSlot = ctx.ui.slot({
      append: "app",
      render: () => {
        if (!initialized) {
          initialized = true
          hostOwner = getOwner()
          void tui(api)
        }
        return <box />
      },
    })
    return () => {
      if (api.ui.dialog.open) api.ui.dialog.clear()
      disposeSlot()
      api.dispose()
      removeRootMouse?.()
      clearTranscriptCache()
      client.close()
    }
  },
})
