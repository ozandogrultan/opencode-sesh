// Renders the sidebar of the built panel (dist/tui.js) on a real terminal
// renderer beside a transcript pane, and logs every mouse event as JSON lines.
import { appendFileSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { createCliRenderer, RGBA, Renderable } from "@opentui/core"
import { render, createElement, createTextNode, insertNode, insert, setProp } from "@opentui/solid"
import { VARIANTS } from "./variants.mjs"

const logFile = process.env.SESH_REPRO_LOG
const log = (entry) => appendFileSync(logFile, JSON.stringify(entry) + "\n")
process.on("uncaughtException", (error) => { log({ type: "error", message: String(error?.stack ?? error) }); process.exit(1) })
process.on("unhandledRejection", (error) => log({ type: "error", message: String(error?.stack ?? error) }))

const dir = mkdtempSync(join(tmpdir(), "sesh-repro-"))
const db = new Database(join(dir, "opencode.db"))
db.exec("CREATE TABLE session_v2 (id TEXT, directory TEXT, parent_id TEXT, time_archived INTEGER, time_busy INTEGER, time_idle INTEGER, time_suspended INTEGER, time_updated INTEGER); CREATE TABLE session_message (id TEXT, session_id TEXT, seq INTEGER, type TEXT, data TEXT, time_created INTEGER, time_updated INTEGER)")
db.close()
process.env.SESH_DB = join(dir, "opencode.db")
process.env.SESH_PINS_FILE = join(dir, "pins.json")

const { default: plugin } = await import("../../dist/tui.js")
const renderer = await createCliRenderer({ useMouse: true, exitOnCtrlC: true, consoleMode: "disabled" })

const fg = RGBA.fromHex("#dddddd")
const panel = RGBA.fromHex("#222222")
const background = RGBA.fromHex("#000000")
const each = (names, value) => Object.fromEntries(names.map((name) => [name, value]))
const theme = {
  text: { base: fg, muted: fg, action: { secondary: { base: fg } }, feedback: each(["error", "warning", "success", "info"], { base: fg }) },
  background: { base: background, raised: { base: panel, high: panel } },
  border: { base: fg },
  hue: { accent: { 200: fg } },
  syntax: each(["comment", "string", "number", "keyword", "type", "function", "operator", "variable", "punctuation"], fg),
  markdown: each(["link", "linkText", "blockQuote"], fg),
}
const sessions = Array.from({ length: 12 }, (_, i) => ({
  id: "ses_repro" + i,
  title: "Session number " + i,
  projectID: "prj_1",
  location: { directory: "/work/project" },
  time: { created: Date.now() - i * 60000 - 5000, updated: Date.now() - i * 60000 },
}))
const slots = []
await plugin.setup({
  options: { showHome: false },
  theme,
  renderer,
  location: { directory: "/work/project" },
  data: { session: { status: () => "idle" } },
  keymap: { layer() {}, mode: { current: () => "base" } },
  ui: {
    slot(slot) { slots.push(slot); return () => {} },
    toast: { show: (toast) => log({ type: "toast", toast }) },
    router: { current: () => ({ type: "session", sessionID: "ses_repro0" }), navigate() {} },
    dialog: { show() {}, set() {}, clear() {} },
  },
  client: {
    project: { list: async () => [] },
    session: { list: async () => ({ data: sessions, cursor: {} }) },
    message: { list: async () => ({ data: [], cursor: {} }) },
  },
})

const element = (tag, props, ...children) => {
  const node = createElement(tag)
  for (const [name, value] of Object.entries(props)) setProp(node, name, value)
  for (const child of children) insertNode(node, typeof child === "string" ? createTextNode(child) : child)
  return node
}
const line = VARIANTS[process.env.SESH_REPRO_VARIANT]
let panes
await render(() => {
  // Host layout approximates OpenCode's session view: transcript, then a 42-column sidebar.
  const transcript = element("box", { flexGrow: 1, flexShrink: 1, flexDirection: "column", paddingLeft: 2 },
    ...Array.from({ length: renderer.height }, () => element("text", { wrapMode: "none", fg }, line)))
  const content = element("box", { flexShrink: 0, gap: 1, paddingRight: 1 })
  const scroll = element("scrollbox", { flexGrow: 1 }, content)
  const sidebar = element("box", { width: 42, flexShrink: 0, backgroundColor: panel, paddingTop: 1, paddingBottom: 1, paddingLeft: 2, paddingRight: 2 }, scroll)
  slots.find((slot) => slot.append === "app").render()
  const section = slots.find((slot) => slot.append === "sidebar.content")
  insert(content, section.render({ sessionID: "ses_repro0" }))
  panes = { transcript, sidebar }
  return element("box", { flexDirection: "row", width: "100%", height: "100%" }, transcript, sidebar)
}, renderer)

const walk = (node) => [node, ...(node.getChildren?.() ?? []).flatMap(walk)]
const label = () => walk(renderer.root).find((node) => /^[▾▸] (hide|show)$/.test(node.plainText ?? ""))
const describe = (num) => {
  const node = Renderable.renderablesByNumber.get(num)
  if (!node) return null
  return { num, kind: node.constructor.name, text: node.plainText?.slice(0, 40) }
}

const dispatch = renderer.processSingleMouseEvent.bind(renderer)
renderer.processSingleMouseEvent = (event) => {
  const before = label()?.plainText
  const hit = describe(renderer.hitTest(event.x, event.y))
  const result = dispatch(event)
  // The label's text buffer updates after the handler returns.
  setTimeout(() => log({ type: "mouse", action: event.type, x: event.x, y: event.y, target: hit, toggled: before !== label()?.plainText }), 50)
  return result
}

// Give terminal capability replies and the first session poll time to land.
const started = Date.now()
const report = () => {
  const node = label()
  const ready = node && walk(renderer.root).some((n) => /\(12\)/.test(n.plainText ?? ""))
  if ((!ready || Date.now() - started < 1500) && Date.now() - started < 15000) return void setTimeout(report, 100)
  const owners = []
  if (node) for (let x = renderer.width - 42; x < renderer.width; x++) owners.push([x, renderer.hitTest(x, node.screenY) === node.num ? "HIDE" : describe(renderer.hitTest(x, node.screenY))?.kind ?? null])
  log({
    type: "ready",
    found: Boolean(node),
    width: renderer.width,
    height: renderer.height,
    widthMethod: renderer.widthMethod,
    capabilities: renderer.capabilities,
    wtSession: Boolean(process.env.WT_SESSION),
    hide: node && { x: node.screenX, y: node.screenY, width: node.width },
    owners,
  })
  // Change every cell of each row in one frame, as a theme change or session
  // switch does, so the header is re-sent together with the transcript.
  setTimeout(() => {
    setProp(panes.transcript, "backgroundColor", RGBA.fromHex("#101830"))
    for (const text of panes.transcript.getChildren()) setProp(text, "fg", RGBA.fromHex("#ffcc88"))
    setProp(panes.sidebar, "backgroundColor", RGBA.fromHex("#302030"))
    renderer.requestRender()
    setTimeout(() => log({ type: "repainted" }), 300)
  }, 700)
}
report()
