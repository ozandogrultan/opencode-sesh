// Runs app.mjs in a PTY (ConPTY on Windows), finds where "▾ hide" is drawn by a
// headless xterm, clicks around that column and reports which columns toggle.
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"
import { VARIANTS } from "./variants.mjs"

const require = createRequire(import.meta.url)
const pty = require("node-pty")
const { Terminal } = require("@xterm/headless")
const { Unicode11Addon } = require("@xterm/addon-unicode11")
const { UnicodeGraphemesAddon } = require("@xterm/addon-unicode-graphemes")

const here = dirname(fileURLToPath(import.meta.url))
const out = join(here, "out")
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
const windows = process.platform === "win32"
const bun = execFileSync(windows ? "where" : "which", ["bun"], { encoding: "utf8" }).split(/\r?\n/)[0]
if (!windows) {
  // npm can drop the executable bit of node-pty's prebuilt helper.
  const prebuilds = join(dirname(require.resolve("node-pty/package.json")), "prebuilds")
  for (const name of existsSync(prebuilds) ? readdirSync(prebuilds) : []) {
    const helper = join(prebuilds, name, "spawn-helper")
    if (existsSync(helper)) chmodSync(helper, 0o755)
  }
}

const COLS = 120
const ROWS = 30
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const list = (name, fallback) => process.env[name]?.split(",") ?? fallback
const variants = list("REPRO_VARIANTS", Object.keys(VARIANTS)).filter((name) => !(windows && name === "inject"))
const models = list("REPRO_MODELS", ["unicode6", "unicode11", "graphemes"])
const wtModes = [false, true]
const backends = windows ? ["inbox", "conptydll"] : ["pty"]

function emulator(model) {
  const term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true })
  if (model === "unicode11") {
    term.loadAddon(new Unicode11Addon())
    term.unicode.activeVersion = "11"
  }
  if (model === "graphemes") term.loadAddon(new UnicodeGraphemesAddon())
  return term
}

function drawn(term) {
  const buffer = term.buffer.active
  for (let y = 0; y < ROWS; y++) {
    const row = buffer.getLine(buffer.viewportY + y)
    if (!row) continue
    const cells = Array.from({ length: COLS }, (_, x) => row.getCell(x)?.getChars() ?? "")
    for (let x = COLS - 6; x >= 0; x--) {
      if (!/^[▾▸]$/.test(cells[x])) continue
      const word = cells.slice(x + 2, x + 6).join("")
      if (word === "hide" || word === "show") return { x, y, row: row.translateToString(true) }
    }
  }
}

async function run(variant, wt, model, backend) {
  const name = [variant, wt ? "wt" : "nowt", model, backend].join("-")
  const logFile = join(out, name + ".jsonl")
  writeFileSync(logFile, "")
  const events = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const env = { ...process.env, SESH_REPRO_LOG: logFile, SESH_REPRO_VARIANT: variant, TERM: "xterm-256color", COLORTERM: "truecolor" }
  for (const key of Object.keys(env)) if (/^(WT_|CMUX_|TMUX|TERM_PROGRAM|GHOSTTY|KITTY|OPENTUI|OTUI)/.test(key)) delete env[key]
  if (wt) env.WT_SESSION = "0f5c9a3e-1111-2222-3333-444455556666"

  const term = emulator(model)
  const child = pty.spawn(bun, ["--conditions=browser", join(here, "app.mjs")], {
    cols: COLS, rows: ROWS, cwd: join(here, "..", ".."), env,
    ...(windows ? { useConptyDll: backend === "conptydll" } : { name: "xterm-256color" }),
  })
  let raw = ""
  let exited
  // Self-test fault: move the cursor position that precedes the label 3 columns
  // left, so it is drawn left of its hit area. Expected offset: +3.
  const inject = (data) => data.replace(/\x1b\[(\d+);(\d+)H(?=(?:\x1b\[[0-9;]*m)*[▾▸] )/g, (_, row, column) => "\x1b[" + row + ";" + (column - 3) + "H")
  child.onData((data) => { raw += data; term.write(variant === "inject" ? inject(data) : data) })
  child.onExit((status) => { exited = status })
  term.onData((reply) => { if (!exited) child.write(reply) })

  const result = { name, variant, wt, model, backend }
  try {
    let ready
    for (let i = 0; i < 300 && !ready && !exited; i++) {
      await sleep(100)
      ready = events().find((e) => e.type === "ready")
    }
    if (!ready?.found) throw new Error("app not ready: " + JSON.stringify(events().filter((e) => e.type === "error")) + " exit " + JSON.stringify(exited))
    await sleep(500)
    const first = drawn(term)
    for (let i = 0; i < 100 && !events().some((e) => e.type === "repainted"); i++) await sleep(50)
    await sleep(500)
    const start = drawn(term)
    if (!start) throw new Error("label not found on screen")
    Object.assign(result, { layoutX: ready.hide.x, firstX: first?.x, drawnX: start.x, shift: ready.hide.x - start.x, width: ready.widthMethod, row: start.row })
    const clicks = []
    for (let offset = -4; offset <= 36; offset++) {
      const x = start.x + offset
      if (x < 0 || x >= COLS) continue
      const seen = events().filter((e) => e.type === "mouse" && e.action === "down").length
      child.write("\x1b[<0;" + (x + 1) + ";" + (start.y + 1) + "M")
      child.write("\x1b[<0;" + (x + 1) + ";" + (start.y + 1) + "m")
      let event
      for (let i = 0; i < 100 && !event; i++) {
        await sleep(15)
        event = events().filter((e) => e.type === "mouse" && e.action === "down")[seen]
      }
      clicks.push({ x, sent: x, received: event?.x, y: event?.y, toggled: Boolean(event?.toggled), drawnAfter: drawn(term)?.x })
      await sleep(30)
    }
    const hits = clicks.filter((c) => c.toggled).map((c) => c.x)
    Object.assign(result, {
      clicks,
      lost: clicks.filter((c) => c.received === undefined).length,
      shifted: clicks.filter((c) => c.received !== undefined && c.received !== c.sent).length,
      toggles: hits.length ? hits[0] + ".." + hits.at(-1) : "none",
      offset: hits.length ? hits[0] - start.x : null,
    })
  } catch (error) {
    result.error = error.message
  }
  try { child.kill() } catch {}
  writeFileSync(join(out, name + ".raw.txt"), raw)
  term.dispose()
  return result
}

const results = []
for (const backend of backends)
  for (const variant of variants)
    for (const wt of wtModes)
      for (const model of models) {
        const result = await run(variant, wt, model, backend)
        results.push(result)
        console.log(result.name, result.error ?? "layout=" + result.layoutX + " first=" + result.firstX + " drawn=" + result.drawnX + " toggles=" + result.toggles + " offset=" + result.offset)
      }

const columns = ["backend", "variant", "WT_SESSION", "model", "widthMethod", "layoutX", "firstPaintX", "drawnX", "shift", "toggles", "offset", "lost", "shifted"]
const table = results.map((r) => [r.backend, r.variant, r.wt ? "set" : "unset", r.model, r.width, r.layoutX, r.firstX, r.drawnX, r.shift, r.error ?? r.toggles, r.offset, r.lost, r.shifted])
const summary = ["platform " + process.platform + " " + (require("node:os").release()), "| " + columns.join(" | ") + " |", "|" + columns.map(() => "---").join("|") + "|", ...table.map((row) => "| " + row.join(" | ") + " |")].join("\n")
console.log("\n" + summary)
writeFileSync(join(out, "summary.md"), summary + "\n")
writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 1))
process.exit(0)
