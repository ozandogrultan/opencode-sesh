#!/usr/bin/env bun
// bun tests/bench-search.mjs — TUI data layer, excluding host API and rendering.
// bun tests/bench-search.mjs --terminal — also times bin/sesh-list.sh (cold and
// median warm --refresh, --refresh --refresh-only, --query needle) against the same
// synthetic databases, with HOME, DB, pins, cache and state isolated in a temp dir.
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const source = await Bun.file(new URL("../tui-plugins/sesh-panel/tui.tsx", import.meta.url)).text()
const start = source.indexOf("function shortDir")
const end = source.indexOf("const TRANSCRIPT_PREVIEW_TURNS")
assert.ok(start >= 0 && end > start)
const js = new Bun.Transpiler({ loader: "ts" }).transformSync(source.slice(start, end))
const load = new Function("process", `${js}; return { buildSearchIndex, filterPickerEntries, dbClient }`)
const schema = await Bun.file(new URL("fixture-v2.sql", import.meta.url)).text()

async function median(count, action) {
  const times = []
  for (let i = 0; i < count; i++) {
    const began = performance.now()
    await action()
    times.push(performance.now() - began)
  }
  return Number(times.sort((a, b) => a - b)[Math.floor(count / 2)].toFixed(2))
}

function seed(path, count) {
  const db = new Database(path)
  try {
    db.exec(schema)
    const session = db.prepare("INSERT INTO session_v2 (id, directory, title, time_created, time_updated) VALUES (?, ?, ?, 1, 1)")
    const message = db.prepare("INSERT INTO session_message VALUES (?, ?, 'user', 1, 1, 1, ?)")
    return db.transaction(() => Array.from({ length: count }, (_, i) => {
      const id = `ses_bench${i}`
      const dir = `/project/${i % 20}`
      const title = `Session ${i}`
      const text = "Abcd ".repeat(818) + (i % 100 ? "absent" : "Needle")
      session.run(id, dir, title)
      message.run(`msg_${i}`, id, JSON.stringify({ text }))
      return { id, dir, title, group: dir, updated: 1 }
    }))()
  } finally {
    db.close()
  }
}

async function measure(path, count) {
  const entries = seed(path, count)
  const { buildSearchIndex, filterPickerEntries, dbClient } = load({ env: { SESH_DB: path } })
  try {
    let index
    const refresh = async () => {
      await buildSearchIndex({}, entries, (progress, current) => {
        // Match the picker's snapshot copy on each progress update.
        index = new Map(current)
        if (progress.complete) assert.equal(progress.indexed, count)
      })
    }
    const coldMs = await median(1, refresh)
    const warmMs = await median(3, refresh)
    const filterMs = await median(11, () => {
      const matches = filterPickerEntries(entries, { query: "needle" }, index, new Set(), [])
      assert.equal(matches.length, count / 100)
    })
    return { sessions: count, coldMs, warmMs, filterMs }
  } finally {
    dbClient.close()
  }
}

const terminal = process.argv.includes("--terminal")
const LIST = fileURLToPath(new URL("../bin/sesh-list.sh", import.meta.url))

function run(env, args) {
  const began = performance.now()
  const result = Bun.spawnSync([LIST, ...args], { env, stdout: "pipe", stderr: "pipe" })
  const ms = performance.now() - began
  if (result.exitCode !== 0) throw new Error(`sesh-list ${args.join(" ")} exited ${result.exitCode}: ${result.stderr}`)
  return { ms: Number(ms.toFixed(2)), out: result.stdout.toString() }
}

const sessionRows = (out) => out.split("\n").filter((line) => line.split("\t")[1]?.startsWith("ses_bench"))

async function measureTerminal(root, count) {
  const home = join(root, `home-${count}`)
  mkdirSync(home)
  const db = join(root, `terminal-${count}.db`)
  seed(db, count)
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    SESH_DB: db,
    SESH_PINS_FILE: join(home, "pins.json"),
    SESH_CACHE_DIR: join(home, "cache"),
    SESH_OPENCODE: "/nonexistent/opencode",
  }
  const state = join(home, "state")
  const base = ["--state-dir", state]
  const snapshot = () => Bun.file(join(state, "snapshot.jsonl")).text().then((t) => t.split("\n").filter(Boolean))
  const check = async (label) => {
    const lines = await snapshot()
    assert.equal(lines.length, count, `${label}: snapshot rows`)
    const status = await Bun.file(join(state, "status")).text()
    assert.equal(status.trim(), "fresh", `${label}: status`)
  }
  const cold = run(env, [...base, "--refresh"])
  await check("cold")
  assert.equal(sessionRows(cold.out).length, count, "cold render rows")
  const med = (fn) => {
    const times = Array.from({ length: 5 }, fn).sort((a, b) => a - b)
    return times[2]
  }
  const warmMs = med(() => {
    const r = run(env, [...base, "--refresh"])
    assert.equal(sessionRows(r.out).length, count, "warm render rows")
    return r.ms
  })
  const warmOnlyMs = med(() => run(env, [...base, "--refresh", "--refresh-only"]).ms)
  await check("warm")
  const queryMs = med(() => {
    const r = run(env, [...base, "--query", "needle"])
    const hits = sessionRows(r.out)
    assert.equal(hits.length, count / 100, "query hits")
    assert.deepEqual(new Set(hits.map((line) => line.split("\t")[1])), new Set(Array.from({ length: count / 100 }, (_, i) => `ses_bench${i * 100}`)))
    return r.ms
  })
  return { sessions: count, coldMs: cold.ms, warmMs, warmOnlyMs, queryMs }
}

const dir = mkdtempSync(join(tmpdir(), "sesh-bench-"))
try {
  const rows = []
  for (const count of [500, 2000, 5000]) rows.push(await measure(join(dir, `${count}.db`), count))
  console.table(rows)
  if (terminal) {
    const out = []
    for (const count of [500, 2000, 5000]) out.push(await measureTerminal(dir, count))
    console.log("terminal: bin/sesh-list.sh (warmMs = --refresh + render, warmOnlyMs = --refresh-only)")
    console.table(out)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
