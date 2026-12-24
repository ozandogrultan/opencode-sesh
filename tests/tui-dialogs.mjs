#!/usr/bin/env bun
// Render the real picker, /sesh-needs, /sesh-costs and sidebar through tui()
// with a mock host: layout regressions on small terminals cannot be caught by
// the data-layer tests. An optional argument points at another tui.tsx.
import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import stringWidth from "string-width"
import { createHarness, session, sourcePath } from "./dialog-harness.mjs"

const source = readFileSync(process.argv[2] ?? sourcePath, "utf8")
const failures = []
async function check(name, fn) {
  try {
    await fn()
    console.log(`ok - ${name}`)
  } catch (error) {
    failures.push(name)
    console.log(`not ok - ${name}\n${error.message}`)
  }
}

const longTitle = (index) => `Session number ${index} with a fairly long descriptive title that keeps going and going for ages`
const sessions = Array.from({ length: 12 }, (_, index) => session(index, longTitle(index)))

for (const [width, height] of [[44, 14], [80, 14], [80, 24], [80, 20], [60, 24], [44, 24], [120, 40], [100, 30], [200, 60]]) {
  await check(`picker ${width}x${height} keeps its header, a list row and the footer on screen`, async () => {
    const harness = await createHarness({ width, height, sessions, source })
    try {
      const dialog = await harness.command("sesh")
      const frame = await harness.show(dialog, Math.min(116, width - 2))
      for (const text of ["Sessions (12)", "esc", "Search title", "Project: all", "nput", "Pin", "▾ /work/project", "Session number 0", "esc close"]) {
        assert.ok(frame.includes(text), `missing ${JSON.stringify(text)}\n${frame}`)
      }
      assert.equal(/Search title.* before:/.test(frame), width >= 60, "placeholder fits the width\n" + frame)
      const lines = frame.split("\n")
      assert.ok(lines.findIndex((line) => line.includes("Sessions (12)")) >= 0 && lines[0].trim() !== "esc close", frame)
      if (width >= 60) {
        const row = lines.find((line) => /[├└].*Session/.test(line))
        assert.match(row, /…\s+\S+\s*$/, "long picker titles retain an ellipsis and an age gap\n" + frame)
      }
    } finally {
      harness.close()
    }
  })
}

for (const [width, height] of [[44, 14], [44, 24], [60, 24], [80, 24], [120, 40], [200, 60]]) {
  await check(`needs ${width}x${height} preserves titles and its footer`, async () => {
    const harness = await createHarness({ width, height, sessions, waiting: sessions.map((entry) => entry.id), source })
    try {
      const dialog = await harness.command("sesh-needs")
      const frame = await harness.show(dialog, Math.min(88, width - 2))
      assert.ok(frame.includes("Session number"), frame)
      assert.ok(frame.includes(width < 80 ? "answer" : "awaiting answer"), frame)
      assert.ok(frame.includes("esc close"), frame)
      for (let i = 0; i < sessions.length; i++) harness.press("down")
      await harness.setup.flush()
      assert.ok(harness.setup.captureCharFrame().includes("Session number 0"), "keyboard selection must scroll into view")
    } finally { harness.close() }
  })
}

for (const [width, height] of [[44, 14], [60, 20], [80, 24], [200, 60]]) {
  await check(`costs ${width}x${height} scrolls and preserves its footer`, async () => {
    const costRows = Array.from({ length: 30 }, (_, index) => ({ directory: `/work/project${index}`, cost: index + 0.4 }))
    const harness = await createHarness({ width, height, sessions, costRows, source })
    try {
      const dialog = await harness.command("sesh-costs")
      const frame = await harness.show(dialog, Math.min(88, width - 2))
      assert.ok(frame.includes("Cost digest") && frame.includes("esc close"), frame)
      assert.ok(frame.includes("$29.40"), frame)
      const scrollboxes = []
      const walk = (node) => {
        if (typeof node.scrollTo === "function") scrollboxes.push(node)
        for (const child of node.getChildren?.() ?? []) walk(child)
      }
      walk(harness.setup.renderer.root)
      assert.ok(scrollboxes.length, "cost rows must have a scrollbox")
      scrollboxes[0].scrollTo(10000)
      await harness.setup.flush()
      assert.ok(harness.setup.captureCharFrame().includes("$0.40"), "last project must be reachable by scrolling")
    } finally { harness.close() }
  })
}

for (const width of [24, 30, 36, 42, 60]) {
  await check(`sidebar ${width}x24 keeps its heading on one line and truncates titles`, async () => {
    const harness = await createHarness({ width, height: 24, sessions, waiting: [sessions[0].id, sessions[1].id], source })
    try {
      const frame = await harness.sidebar()
      assert.ok(frame.includes("Sessions"), frame)
      assert.ok(!frame.split("\n").some((line) => /^\s*input\s*$/.test(line)), frame)
      const rows = frame.split("\n").filter((line) => /[├└]/.test(line))
      assert.ok(rows.length, frame)
      for (const row of rows) assert.match(row, /…\s+\S+\s*$/, frame)
    } finally { harness.close() }
  })
}

await check("picker preview 44x24 keeps metadata and the back hint", async () => {
  const harness = await createHarness({ width: 44, height: 24, sessions, source })
  try {
    const dialog = await harness.command("sesh")
    await harness.show(dialog, 42)
    harness.press("alt+p")
    await harness.setup.flush()
    const frame = harness.setup.captureCharFrame()
    assert.ok(frame.includes("/work/project"), frame)
    assert.ok(frame.includes("esc back"), frame)
  } finally { harness.close() }
})

await check("picker preview opens at the newest match and follows the search", async () => {
  const messages = [
    { role: "user", text: "needle asked first" },
    { role: "assistant", text: `${"filler line\n".repeat(60)}the needle answer` },
    ...Array.from({ length: 20 }, (_, i) => ({ role: "assistant", text: `newer reply ${i}` })),
  ]
  for (const [width, height] of [[100, 40], [44, 24], [30, 12]]) {
    const harness = await createHarness({ width, height, sessions, source, transcript: "the needle answer", messages })
    try {
      await harness.show(await harness.command("sesh"), width - 2)
      await harness.setup.mockInput.typeText("needle")
      harness.press("alt+p")
      await new Promise((resolve) => setTimeout(resolve, 250))
      for (let i = 0; i < 4; i++) await harness.setup.flush()
      let frame = harness.setup.captureCharFrame()
      assert.match(frame, /↳ .*needle/, "match excerpt\n" + frame)
      assert.equal(frame.includes("newest of 2"), width >= 44, frame)
      assert.ok(!frame.includes("newer reply"), "newer messages are skipped\n" + frame)
      if (width >= 44) assert.ok(frame.includes("esc back"), frame)
      for (let i = 0; i < 6; i++) harness.setup.mockInput.pressBackspace()
      await new Promise((resolve) => setTimeout(resolve, 250))
      for (let i = 0; i < 4; i++) await harness.setup.flush()
      frame = harness.setup.captureCharFrame()
      assert.ok(!/↳|newest of/.test(frame), "clearing the search restores the plain preview\n" + frame)
    } finally { harness.close() }
  }
})

await check("picker transcript excerpts retain an ellipsis on narrow screens", async () => {
  const harness = await createHarness({ width: 60, height: 24, sessions, source,
    transcript: "needle " + "a long transcript excerpt with more words than the line can fit ".repeat(8) })
  try {
    const dialog = await harness.command("sesh")
    await harness.show(dialog, 58)
    await harness.setup.mockInput.typeText("needle")
    await harness.setup.flush()
    await harness.setup.flush()
    const frame = harness.setup.captureCharFrame()
    const excerpt = frame.split("\n").find((line) => line.includes("↳"))
    assert.ok(excerpt, frame)
    assert.match(excerpt, /…\s*$/, frame)
  } finally { harness.close() }
})

await check("picker preserves scope, needs-input filters and two-step delete", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, waiting: [sessions[0].id], source })
  try {
    const dialog = await harness.command("sesh")
    await harness.show(dialog, 78)
    harness.press("ctrl+g")
    harness.press("alt+w")
    await harness.setup.flush()
    assert.ok(harness.setup.captureCharFrame().includes("● Needs input"))
    harness.press("alt+d")
    await harness.setup.flush()
    assert.ok(harness.setup.captureCharFrame().includes("y confirm"))
    harness.press("n")
    await harness.setup.flush()
    assert.ok(!harness.setup.captureCharFrame().includes("y confirm"))
    harness.press("enter")
    assert.ok(harness.navigations.some(([route]) => route === "session"), "Enter opens a session")
  } finally { harness.close() }
})

const sessionRows = (frame) => frame.split("\n").filter((line) => /[├└]/.test(line)).length

for (const [width, height, minRows] of [[44, 14, 4], [80, 24, 6]]) {
  await check(`picker ${width}x${height} shows at least ${minRows} session rows`, async () => {
    const harness = await createHarness({ width, height, sessions, source })
    try {
      const frame = await harness.show(await harness.command("sesh"), Math.min(116, width - 2))
      assert.ok(sessionRows(frame) >= minRows, frame)
      assert.ok(!/transcripts/.test(frame), "a complete index takes no status line\n" + frame)
      assert.equal(frame.split("\n").filter((line) => /esc close/.test(line)).length, 1, "one-line footer\n" + frame)
    } finally { harness.close() }
  })
}

await check("picker keeps indexing progress visible, then gives its row back", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source, indexDelay: 400 })
  try {
    const dialog = await harness.command("sesh")
    const busy = await harness.show(dialog, 78)
    assert.match(busy, /indexing transcripts \d+\/12/, busy)
    await harness.setup.mockInput.typeText("after:2020-01-02")
    await harness.setup.flush()
    const filtered = harness.setup.captureCharFrame()
    assert.match(filtered, /indexing transcripts \d+\/12 · after:2020-01-02/, "progress stays ahead of filters\n" + filtered)
    for (let i = 0; i < 16; i++) harness.setup.mockInput.pressBackspace()
    await new Promise((resolve) => setTimeout(resolve, 700))
    await harness.setup.flush()
    await harness.setup.flush()
    const done = harness.setup.captureCharFrame()
    assert.ok(!/transcripts/.test(done), done)
    assert.ok(sessionRows(done) > sessionRows(busy), "the freed status row goes to the list")
  } finally { harness.close() }
})

const rowAt = (frame, title) => {
  const lines = frame.split("\n")
  const y = lines.findIndex((line) => line.includes(title))
  assert.ok(y >= 0, `no row ${title}\n${frame}`)
  return { x: lines[y].indexOf(title), y }
}

for (const [width, height] of [[44, 14], [80, 24]]) {
  for (const cmux of [false, true]) {
    await check(`picker right-click opens the action menu at ${width}x${height} ${cmux ? "inside" : "outside"} cmux`, async () => {
      const harness = await createHarness({ width, height, sessions, source })
      harness.setCmux(cmux)
      try {
        const dialog = await harness.command("sesh")
        const before = await harness.show(dialog, Math.min(116, width - 2))
        const at = rowAt(before, "Session number 1")
        await harness.setup.mockMouse.click(at.x, at.y, 2)
        await harness.setup.flush()
        await harness.setup.flush()
        const frame = harness.setup.captureCharFrame()
        // A short terminal windows the items, so walk the menu to see them all.
        let seen = frame
        for (let i = 0; i < 7; i++) {
          harness.press("down")
          await harness.setup.flush()
          seen += harness.setup.captureCharFrame()
        }
        for (const label of ["Open", "Preview transcript", "Fork", "Rename", "Pin", "Archive", "Delete"]) assert.ok(seen.includes(label), `missing ${label}\n${frame}`)
        assert.equal(frame.includes("Open in new workspace"), cmux, frame)
        assert.equal(frame.includes("Copy resume command"), !cmux, frame)
        for (const kept of ["Sessions (12)", "Search title", "Project: all"]) {
          assert.ok(frame.includes(kept), `the menu must not cover ${kept}\n${frame}`)
        }
        assert.equal(harness.cleared, 0, "right-click must not close the picker")
        assert.equal(harness.navigations.length, 0)
        assert.equal(harness.spawns.length, 0, "opening the menu never runs cmux")
      } finally { harness.close() }
    })
  }
}

await check("picker menu workspace item runs cmux only inside cmux, through the stubbed spawn", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  harness.setCmux(true)
  try {
    const dialog = await harness.command("sesh")
    const at = rowAt(await harness.show(dialog, 78), "Session number 2")
    await harness.setup.mockMouse.click(at.x, at.y, 2)
    await harness.setup.flush()
    harness.press("down")
    harness.press("down")
    harness.press("enter")
    await harness.setup.flush()
    assert.equal(harness.spawns.length, 1)
    assert.equal(harness.spawns[0][0], "cmux")
    assert.ok(harness.spawns[0][1].includes("opencode --session ses_dlg2"))
    assert.ok(harness.cleared >= 1, "the picker closes before the workspace opens")
  } finally { harness.close() }
})

await check("without a workspace command the menu copies the resume command and spawns nothing", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  harness.setCmux(false)
  try {
    const dialog = await harness.command("sesh")
    const at = rowAt(await harness.show(dialog, 78), "Session number 2")
    await harness.setup.mockMouse.click(at.x, at.y, 2)
    await harness.setup.flush()
    harness.press("down")
    harness.press("down")
    harness.press("enter")
    await harness.setup.flush()
    assert.equal(harness.spawns.length, 0)
    assert.deepEqual(harness.copies, ["cd '/work/project' && opencode --session ses_dlg2"])
    assert.deepEqual(harness.toasts.at(-1), { message: "Copied resume command", variant: "success" })
  } finally { harness.close() }
})

await check("a failed clipboard write is reported, not claimed as success", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  harness.copyResult = false
  try {
    const at = rowAt(await harness.show(await harness.command("sesh"), 78), "Session number 2")
    await harness.setup.mockMouse.click(at.x, at.y, 2)
    await harness.setup.flush()
    harness.press("down")
    harness.press("down")
    harness.press("enter")
    await harness.setup.flush()
    assert.equal(harness.toasts.at(-1).variant, "error")
    assert.ok(!harness.toasts.some((toast) => toast.message === "Copied resume command"))
  } finally { harness.close() }
})

await check("an invalid workspaceCommand warns at startup and counts as unset", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source, options: { workspaceCommand: "tmux" } })
  try {
    assert.deepEqual(harness.toasts.map((toast) => toast.variant), ["warning"])
    assert.match(harness.toasts[0].message, /ignoring workspaceCommand/)
    const at = rowAt(await harness.show(await harness.command("sesh"), 78), "Session number 2")
    await harness.setup.mockMouse.click(at.x, at.y, 2)
    await harness.setup.flush()
    assert.match(harness.setup.captureCharFrame(), /Copy resume command/)
  } finally { harness.close() }
})

await check("the workspaceCommand option offers the workspace action in any terminal", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  harness.api.options.workspaceCommand = ["tmux", "new-window", "-c", "{dir}", "opencode", "--session", "{id}"]
  try {
    const at = rowAt(await harness.show(await harness.command("sesh"), 78), "Session number 2")
    await harness.setup.mockMouse.click(at.x, at.y, 2)
    await harness.setup.flush()
    const frame = harness.setup.captureCharFrame()
    assert.ok(frame.includes("Open in new workspace") && !frame.includes("Copy resume command"), frame)
    harness.press("down")
    harness.press("down")
    harness.press("enter")
    await harness.setup.flush()
    assert.deepEqual(harness.spawns.map(([program, args]) => [program, args]), [
      ["tmux", ["new-window", "-c", "/work/project", "opencode", "--session", "ses_dlg2"]],
    ])
  } finally { harness.close() }
})

await check("picker menu items sit above the dialog layer and never reach its backdrop", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  try {
    const dialog = await harness.command("sesh")
    const at = rowAt(await harness.show(dialog, 78), "Session number 1")
    await harness.setup.mockMouse.click(at.x, at.y, 2)
    let frame = ""
    let clicked = false
    let previousPosition
    for (const deadline = Date.now() + 3000; Date.now() < deadline;) {
      await harness.setup.flush()
      frame = harness.setup.captureCharFrame()
      if (/esc back/.test(frame)) break
      if (!clicked) {
        const lines = frame.split("\n")
        const y = lines.findIndex((line) => line.includes("Preview transcript"))
        const x = y >= 0 ? lines[y].indexOf("Preview") : -1
        const position = y >= 0 ? `${x},${y}` : undefined
        if (position && position === previousPosition) {
          clicked = true
          await harness.setup.mockMouse.click(x, y)
        }
        previousPosition = position
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.ok(clicked, "menu renders above the dialog\n" + frame)
    assert.equal(harness.backdropPresses, 0, "a menu click must not close the dialog through its backdrop")
    assert.match(frame, /esc back/, "picker still open with its preview shown\n" + frame)
    assert.equal(harness.cleared, 0, "the picker stays open")
  } finally { harness.close() }
})

await check("picker menu: Esc closes the menu first, Enter chooses its item without opening a row", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  try {
    const dialog = await harness.command("sesh")
    const before = await harness.show(dialog, 78)
    const at = rowAt(before, "Session number 2")
    await harness.setup.mockMouse.click(at.x, at.y, 2)
    await harness.setup.flush()
    assert.ok(harness.setup.captureCharFrame().includes("Preview transcript"))
    harness.press("escape")
    await harness.setup.flush()
    assert.ok(!harness.setup.captureCharFrame().includes("Preview transcript"), "Esc closes the menu")
    assert.equal(harness.cleared, 0, "the first Esc must not close the picker")

    await harness.setup.mockMouse.click(at.x, at.y, 2)
    await harness.setup.flush()
    harness.press("enter")
    await harness.setup.flush()
    assert.equal(harness.navigations.length, 1, "Enter chooses the menu's first item (Open) exactly once")
    assert.equal(harness.spawns.length, 0)
  } finally { harness.close() }
})

await check("picker menu Open opens the right-clicked row", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  try {
    const dialog = await harness.command("sesh")
    const before = await harness.show(dialog, 78)
    const at = rowAt(before, "Session number 3")
    await harness.setup.mockMouse.click(at.x, at.y, 2)
    await harness.setup.flush()
    harness.press("enter")
    await harness.setup.flush()
    assert.deepEqual(harness.navigations.at(-1), ["session", { sessionID: "ses_dlg3" }])
  } finally { harness.close() }
})

await check("home right-click opens the same action menu", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  try {
    const frame = await harness.home()
    const at = rowAt(frame, "Session number 1")
    await harness.setup.mockMouse.click(at.x, at.y, 2)
    await harness.setup.flush()
    await harness.setup.flush()
    const menu = harness.setup.captureCharFrame()
    for (const label of ["Open", "Preview transcript", "Fork", "Rename", "Pin", "Archive", "Delete"]) assert.ok(menu.includes(label), `missing ${label}\n${menu}`)
    harness.press("escape")
    await harness.setup.flush()
    assert.ok(!harness.setup.captureCharFrame().includes("Preview transcript"))
  } finally { harness.close() }
})

for (const [width, height] of [[44, 14], [80, 24]]) {
  await check(`needs ${width}x${height} truncates with ellipses and keeps its heading`, async () => {
    const harness = await createHarness({ width, height, sessions, waiting: sessions.map((entry) => entry.id), source })
    try {
      const frame = await harness.show(await harness.command("sesh-needs"), Math.min(88, width - 2))
      const heading = frame.split("\n").find((line) => line.includes("Needs input"))
      assert.match(heading, width < 80 ? /Needs input \(12\)\s*$/ : /\(12 · longest waiting first\)\s*$/, frame)
      const row = frame.split("\n").find((line) => line.includes("Session number 11"))
      assert.match(row, /…/, "long titles end in an ellipsis\n" + frame)
      assert.ok(!frame.includes("time unknown"), frame)
      if (width >= 80) assert.match(frame, /waiting \(start/, "the time stays whole while the directory shortens\n" + frame)
    } finally { harness.close() }
  })
}

await check("needs wide directories preserve the complete wait time", async () => {
  const entry = { ...session(0, "Wide directory"), directory: "/工作项目应用程序工作项目应用程序" }
  const harness = await createHarness({ width: 80, height: 24, sessions: [entry], waiting: [entry.id], source })
  harness.panel.__setDb(async () => [{ id: entry.id, reason: "question", question_since: Date.now() - 3600000 }])
  try {
    const frame = await harness.show(await harness.command("sesh-needs"), 78)
    const row = frame.split("\n").find((line) => line.includes("Wide directory"))
    assert.match(row, /….* · waiting 1h\s*$/, "wide directory text must not clip the wait time\n" + frame)
  } finally { harness.close() }
})

for (const title of ["项目应用程序".repeat(4), "e\u0301".repeat(30), "👩‍💻".repeat(20)]) {
  await check(`needs narrow titles truncate whole graphemes by cell width: ${title.slice(0, 6)}`, async () => {
    const entry = session(0, title)
    const harness = await createHarness({ width: 44, height: 24, sessions: [entry], waiting: [entry.id], source })
    try {
      const frame = await harness.show(await harness.command("sesh-needs"), 42)
      const row = frame.split("\n").find((line) => line.includes("answer"))
      assert.ok(row, frame)
      const label = row.split(/\s+answer/)[0].trim()
      assert.ok(label.endsWith("…"), "the title has a visible ellipsis\n" + frame)
      assert.equal(stringWidth(label), 23, "title fitting uses its terminal-cell budget")
      const prefix = label.slice(0, -1)
      const segments = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(title)]
      assert.ok(segments.some(({ index, segment }) => title.slice(0, index + segment.length) === prefix), "no grapheme is split")
    } finally { harness.close() }
  })
}

for (const [width, height] of [[44, 14], [80, 24]]) {
  await check(`picker preview heading and armed delete truncate CJK titles by cell width at ${width}x${height}`, async () => {
    const entry = session(0, "项目应用程序".repeat(10))
    const harness = await createHarness({ width, height, sessions: [entry], source })
    try {
      await harness.show(await harness.command("sesh"), Math.min(116, width - 2))
      if (width >= 80) {
        harness.press("alt+d")
        await harness.setup.flush()
        const armed = harness.setup.captureCharFrame().split("\n").find((line) => line.includes("y confirm"))
        assert.ok(armed, "the armed delete line is shown")
        assert.ok(armed.includes("…"), armed)
        assert.ok(armed.trimEnd().endsWith("y confirm · n cancel"), "the confirm hint stays whole\n" + armed)
        harness.press("n")
        await harness.setup.flush()
      }
      harness.press("alt+p")
      await harness.setup.flush()
      const heading = harness.setup.captureCharFrame().split("\n").find((line) => line.includes("项目"))
      assert.ok(heading, "the preview heading is shown")
      assert.ok(heading.trimEnd().includes("…"), heading)
      assert.ok(heading.includes("esc close"), "the title leaves room for the close hint on its line\n" + heading)
    } finally { harness.close() }
  })
}

await check("picker pins with option+s/r and ctrl+s/d; option+k filters pinned", async () => {
  const harness = await createHarness({ width: 120, height: 40, sessions, source })
  try {
    const dialog = await harness.command("sesh")
    const frame = await harness.show(dialog, 116)
    assert.ok(frame.includes("option+k pinned") && frame.includes("option+s/r pin"), frame)
    assert.ok(!frame.includes("ctrl+s/d"), frame)
    const settle = () => new Promise((resolve) => setTimeout(resolve, 150))
    const last = () => harness.toasts.at(-1)?.message
    harness.press("alt+s")
    await settle()
    assert.equal(last(), "Pinned session")
    harness.press("ctrl+s")
    await settle()
    assert.equal(last(), "Unpinned session")
    harness.press("alt+r")
    await settle()
    assert.equal(last(), "Pinned directory")
    harness.press("ctrl+d")
    await settle()
    assert.equal(last(), "Unpinned directory")
    harness.press("alt+s")
    await settle()
    await harness.setup.flush()
    assert.ok(harness.setup.captureCharFrame().includes("☆ Pinned"), "option+s must not toggle the pinned filter")
    harness.press("alt+k")
    await harness.setup.flush()
    assert.ok(harness.setup.captureCharFrame().includes("★ Pinned"), "option+k toggles the pinned filter")
  } finally { harness.close() }
})

const few = [session(0, "Alpha title"), session(1, "Beta title")]
const settleList = async (harness) => {
  await new Promise((resolve) => setTimeout(resolve, 60))
  await harness.setup.flush()
}
// Right-click a row of the rendered list and release on a menu item.
async function chooseFromMenu(harness, title, item) {
  const row = rowAt(harness.setup.captureCharFrame(), title)
  await harness.setup.mockMouse.click(row.x, row.y, 2)
  await harness.setup.flush()
  const at = rowAt(harness.setup.captureCharFrame(), item)
  await harness.setup.mockMouse.click(at.x, at.y)
  await settleList(harness)
}
async function withPicker(fn) {
  const harness = await createHarness({ width: 100, height: 30, sessions: few, source })
  try {
    await harness.show(await harness.command("sesh"), 96)
    await fn(harness, () => harness.show(harness.dialogs.at(-1), 96))
  } finally { harness.close() }
}

await check("picker rename prefills the title, saves on Enter and returns to the picker", () => withPicker(async (harness, show) => {
  await chooseFromMenu(harness, "Beta title", "Rename")
  assert.ok((await show()).includes("Rename session"))
  assert.ok(harness.setup.captureCharFrame().includes("Beta title"), "prefilled")
  await harness.setup.mockInput.typeText(" v2")
  harness.setup.mockInput.pressEnter()
  await settleList(harness)
  assert.deepEqual(harness.updates, [{ sessionID: "ses_dlg1", title: "Beta title v2" }])
  assert.ok((await show()).includes("Beta title v2"), "the reopened picker shows the new title")
}))

await check("rename refuses a blank title and Esc cancels back to the picker", () => withPicker(async (harness, show) => {
  await chooseFromMenu(harness, "Beta title", "Rename")
  await show()
  for (let i = 0; i < "Beta title".length; i++) harness.setup.mockInput.pressBackspace()
  await harness.setup.mockInput.typeText("   ")
  harness.setup.mockInput.pressEnter()
  await settleList(harness)
  assert.deepEqual(harness.updates, [])
  assert.equal(harness.toasts.at(-1).message, "A title cannot be blank")
  const opened = harness.dialogs.length
  harness.press("escape")
  await settleList(harness)
  assert.equal(harness.dialogs.length, opened + 1)
  assert.ok((await show()).includes("Sessions (2)"))
  assert.deepEqual(harness.updates, [])
}))

await check("rename failure names its cause and leaves a newer dialog alone", () => withPicker(async (harness, show) => {
  harness.api.client.session.update = async () => {
    harness.api.ui.dialog.open = true
    throw new Error("database is locked")
  }
  await chooseFromMenu(harness, "Beta title", "Rename")
  await show()
  const opened = harness.dialogs.length
  await harness.setup.mockInput.typeText("!")
  harness.setup.mockInput.pressEnter()
  await settleList(harness)
  assert.equal(harness.toasts.at(-1).message, "Could not rename session: database is locked")
  assert.equal(harness.dialogs.length, opened, "the picker must not replace a dialog opened meanwhile")
  assert.deepEqual(harness.renamed, [])
}))

await check("rename skips an unchanged title and reports a returned error", () => withPicker(async (harness, show) => {
  await chooseFromMenu(harness, "Beta title", "Rename")
  await show()
  harness.setup.mockInput.pressEnter()
  await settleList(harness)
  assert.deepEqual(harness.updates, [])
  assert.ok((await show()).includes("Sessions (2)"), "the picker reopens")

  harness.api.client.session.update = async () => ({ error: { message: "not found" } })
  await chooseFromMenu(harness, "Beta title", "Rename")
  await show()
  await harness.setup.mockInput.typeText("!")
  harness.setup.mockInput.pressEnter()
  await settleList(harness)
  assert.equal(harness.toasts.at(-1).message, "Could not rename session: not found")
  assert.deepEqual(harness.renamed, [])
}))

await check("rename does not reopen the picker over another host dialog", () => withPicker(async (harness, show) => {
  harness.api.client.session.update = async () => { harness.setMode("modal"); return {} }
  await chooseFromMenu(harness, "Beta title", "Rename")
  await show()
  const opened = harness.dialogs.length
  await harness.setup.mockInput.typeText("!")
  harness.setup.mockInput.pressEnter()
  await settleList(harness)
  assert.deepEqual(harness.toasts.at(-1).message, 'Renamed to "Beta title!"')
  assert.equal(harness.dialogs.length, opened)
}))

await check("archiving goes home only from the archived session", () => withPicker(async (harness) => {
  harness.api.route.current = { name: "session", params: { sessionID: "ses_dlg0" } }
  await chooseFromMenu(harness, "Beta title", "Archive")
  assert.deepEqual(harness.navigations, [])
  await chooseFromMenu(harness, "Alpha title", "Archive")
  assert.deepEqual(harness.navigations, [["home"]])
}))

await check("picker archive removes the row only once the server confirms", () => withPicker(async (harness) => {
  const update = harness.api.client.session.update
  harness.api.client.session.update = async () => { throw new Error("database is locked") }
  await chooseFromMenu(harness, "Beta title", "Archive")
  assert.equal(harness.toasts.at(-1).message, "Could not archive session: database is locked")
  assert.ok(harness.setup.captureCharFrame().includes("Beta title"))
  harness.api.client.session.update = update
  await chooseFromMenu(harness, "Beta title", "Archive")
  assert.deepEqual(harness.updates, [{ sessionID: "ses_dlg1", archived: true }])
  assert.match(harness.toasts.at(-1).message, /sesh --archived/)
  const frame = harness.setup.captureCharFrame()
  assert.ok(!frame.includes("Beta title") && frame.includes("Alpha title"), frame)
}))

await check("short terminals repeat toasts in the picker footer", async () => {
  for (const [height, repeated] of [[24, true], [40, false]]) {
    const harness = await createHarness({ width: 80, height, sessions: few, source })
    try {
      await harness.show(await harness.command("sesh"), 78)
      await chooseFromMenu(harness, "Beta title", "Archive")
      const message = "Archived. To restore: sesh --archived, then Ctrl-O"
      assert.equal(harness.toasts.at(-1).message, message)
      const frame = harness.setup.captureCharFrame()
      assert.equal(frame.includes(message), repeated, frame)
      assert.equal(frame.includes("esc close"), !repeated, frame)
      harness.press("alt+d")
      await harness.setup.flush()
      assert.ok(harness.setup.captureCharFrame().includes("y confirm"), "a delete prompt wins over the message")
    } finally { harness.close() }
  }
})

for (const list of ["sidebar", "home"]) {
  await check(`${list} menu archives and renames`, async () => {
    const harness = await createHarness({ width: 80, height: 24, sessions: few, source })
    try {
      await harness[list]()
      await chooseFromMenu(harness, "Beta title", "Archive")
      assert.deepEqual(harness.forgotten, ["ses_dlg1"])
      assert.ok(!harness.setup.captureCharFrame().includes("Beta title"))
      await chooseFromMenu(harness, "Alpha title", "Rename")
      await harness.show(harness.dialogs.at(-1), 76)
      await harness.setup.mockInput.typeText(" v2")
      harness.setup.mockInput.pressEnter()
      await settleList(harness)
      assert.deepEqual(harness.renamed, [["ses_dlg0", "Alpha title v2"]])
      assert.equal(harness.dialogs.length, 1, "no picker opens for a list rename")
    } finally { harness.close() }
  })
}

await check("failure toasts include the error reason and fall back to plain text", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  try {
    const dialog = await harness.command("sesh")
    await harness.show(dialog, 78)
    harness.api.client.session.delete = async () => { throw new Error("database is locked") }
    harness.press("alt+d")
    harness.press("alt+d")
    for (let i = 0; i < 20 && !harness.toasts.some((toast) => /delete/.test(toast.message)); i++) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(harness.toasts.at(-1).message, "Could not delete session: database is locked")

    harness.api.client.session.fork = async () => { throw new Error("") }
    harness.press("ctrl+f")
    for (let i = 0; i < 20 && !harness.toasts.some((toast) => /fork/.test(toast.message)); i++) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(harness.toasts.at(-1).message, "Could not fork session", "no message: the plain text")
  } finally { harness.close() }
})

await check("loading sessions failure names its cause", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  try {
    harness.api.client.project.list = async () => { throw new Error("server offline") }
    harness.run("sesh")
    for (let i = 0; i < 20 && !harness.toasts.length; i++) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(harness.toasts.at(-1).message, "Could not load sessions: server offline")
  } finally { harness.close() }
})

await check("costs 44x14 and 80x24 label their columns, show a total and drop secondary columns", async () => {
  const costRows = Array.from({ length: 30 }, (_, index) => ({ directory: `/work/deep/path/project${index}${index === 3 ? "-with-an-extremely-long-final-segment-name" : ""}`, cost: index + 0.4 }))
  for (const [width, height] of [[44, 14], [80, 24]]) {
    const harness = await createHarness({ width, height, sessions, costRows, source })
    try {
      const frame = await harness.show(await harness.command("sesh-costs"), Math.min(88, width - 2))
      const lines = frame.split("\n")
      const heading = lines.find((line) => line.includes("Project") && line.includes("Total"))
      assert.ok(heading, frame)
      assert.ok(heading.indexOf("Project") < heading.indexOf("24h") && heading.indexOf("24h") < heading.indexOf("Total"), frame)
      assert.equal(heading.includes("Sess"), width >= 80, `Sess column only when wide\n${frame}`)
      const total = lines.find((line) => line.includes("All projects"))
      assert.match(total, /\$447\.00\s+\$447\.00/, frame)
      const body = lines.filter((line) => /project\d+/.test(line))
      assert.ok(body.length >= (width === 44 ? 3 : 6), `rows visible\n${frame}`)
      const ends = body.map((line) => line.replace(/\s+$/, "").length)
      assert.equal(new Set(ends).size, 1, `money columns right-align\n${frame}`)
      assert.ok(frame.includes("scroll") && frame.includes("esc close"), frame)
    } finally { harness.close() }
  }
})

await check("costs scroll with arrows, page keys, home and end, and keep a long last segment intact", async () => {
  const costRows = Array.from({ length: 30 }, (_, index) => ({ directory: `/work/p${index}`, cost: index + 0.4 }))
  costRows[29].directory = "/work/an-extremely-long-final-directory-segment-that-cannot-fit"
  const harness = await createHarness({ width: 60, height: 20, sessions, costRows, source })
  try {
    await harness.show(await harness.command("sesh-costs"), 58)
    const scrollboxes = []
    const walk = (node) => {
      if (typeof node.scrollTo === "function") scrollboxes.push(node)
      for (const child of node.getChildren?.() ?? []) walk(child)
    }
    walk(harness.setup.renderer.root)
    const box = scrollboxes[0]
    assert.ok(box, "costs have a scrollbox")
    assert.equal(box.scrollTop, 0)
    harness.press("down")
    await harness.setup.flush()
    assert.equal(box.scrollTop, 1)
    harness.press("pagedown")
    await harness.setup.flush()
    assert.ok(box.scrollTop > 1, "page down scrolls further")
    harness.press("end")
    await harness.setup.flush()
    assert.ok(box.scrollTop > 10)
    harness.press("pageup")
    await harness.setup.flush()
    const afterPageUp = box.scrollTop
    harness.press("up")
    await harness.setup.flush()
    assert.equal(box.scrollTop, afterPageUp - 1)
    harness.press("home")
    await harness.setup.flush()
    assert.equal(box.scrollTop, 0)
    const frame = harness.setup.captureCharFrame()
    assert.match(frame, /an-extremely-long-final-d…/, "an overlong last segment ends in an ellipsis\n" + frame)
  } finally { harness.close() }
})

const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))
// Wait for file access, which has no fixed duration; the assertion that follows reports a timeout.
const eventually = async (probe) => {
  for (let i = 0; i < 250 && !(await probe()); i++) await settle(20)
}
const savedLayout = (file) => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).grouping : undefined

await check("picker menu retains its mouse target when hover changes selection during a click", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  try {
    const dialog = await harness.command("sesh")
    const at = rowAt(await harness.show(dialog, 78), "Session number 1")
    await harness.setup.mockMouse.click(at.x, at.y, 2)
    await harness.setup.flush()
    const item = rowAt(harness.setup.captureCharFrame(), "Preview transcript")
    await harness.setup.mockMouse.pressDown(item.x, item.y)
    harness.setup.renderer.recheckHoverState()
    await new Promise((resolve) => process.nextTick(resolve))
    await harness.setup.mockMouse.release(item.x, item.y)
    await settle(150)
    await harness.setup.flush()
    assert.match(harness.setup.captureCharFrame(), /esc back/)
    assert.equal(harness.backdropPresses, 0)
    assert.equal(harness.cleared, 0)
  } finally { harness.close() }
})

await check("picker search closes an open menu and keeps the query and results in sync", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  try {
    const dialog = await harness.command("sesh")
    const at = rowAt(await harness.show(dialog, 78), "Session number 1")
    await harness.setup.mockMouse.click(at.x, at.y, 2)
    await harness.setup.flush()
    const input = rowAt(harness.setup.captureCharFrame(), "Search title")
    await harness.setup.mockMouse.click(input.x, input.y)
    await harness.setup.mockInput.typeText("ZZZZ")
    await settle(150)
    await harness.setup.flush()
    const frame = harness.setup.captureCharFrame()
    assert.match(frame, /ZZZZ/)
    assert.ok(!frame.includes("Preview transcript"), "search closes the menu\n" + frame)
    assert.equal(sessionRows(frame), 0, "the visible query filters the sessions\n" + frame)
    assert.equal(harness.cleared, 0)
  } finally { harness.close() }
})

for (const list of ["sidebar", "home"]) {
  await check(`${list} search matches transcripts and filters like the picker`, async () => {
    const harness = await createHarness({
      width: 80, height: 30, source, indexDelay: 150, texts: { ses_dlg1: "the hidden needle answer" },
      sessions: [session(0, "Alpha title"), session(1, "Beta title"), session(2, "Gamma title", "/work/other")],
    })
    const type = async (text) => {
      await harness.setup.mockInput.typeText(text)
      for (let i = 0; i < 4; i++) await harness.setup.flush()
      return harness.setup.captureCharFrame()
    }
    const clear = async (length) => {
      for (let i = 0; i < length; i++) harness.press("backspace")
      for (let i = 0; i < 4; i++) await harness.setup.flush()
    }
    try {
      const box = rowAt(await harness[list](), "search…")
      await harness.setup.mockMouse.click(box.x, box.y)
      await harness.setup.flush()
      const busy = await type("needle")
      assert.match(busy, /No matches · indexing transcripts 0\/3/, busy)
      await settle(300)
      const found = await type("")
      assert.match(found, /Beta title/, found)
      assert.doesNotMatch(found, /Alpha title|Gamma title|No matches|indexing/, found)
      if (list === "sidebar") assert.match(found, /↳ .*needle/, found)
      await clear("needle".length)
      const filtered = await type("dir:other")
      assert.match(filtered, /Gamma title/, filtered)
      assert.doesNotMatch(filtered, /Alpha title|Beta title/, filtered)
    } finally { harness.close() }
  })
}

await check("sidebar search shows matches inside collapsed groups", async () => {
  const harness = await createHarness({ width: 80, height: 30, source, sessions: [session(0, "Alpha title")] })
  try {
    const group = rowAt(await harness.sidebar(), "▾ /work/project")
    await harness.setup.mockMouse.click(group.x, group.y)
    await harness.setup.flush()
    const collapsed = harness.setup.captureCharFrame()
    assert.doesNotMatch(collapsed, /Alpha title/, collapsed)
    const box = rowAt(collapsed, "search…")
    await harness.setup.mockMouse.click(box.x, box.y)
    await harness.setup.flush()
    await harness.setup.mockInput.typeText("alpha")
    for (let i = 0; i < 4; i++) await harness.setup.flush()
    const frame = harness.setup.captureCharFrame()
    assert.match(frame, /Alpha title/, frame)
  } finally { harness.close() }
})

{
  const mixed = [
    session(0, "Newest", "/work/app"),
    session(1, "Asking", "/work/app"),
    session(2, "Middle", "/other/app"),
    session(3, "In pinned directory", "/work/starred"),
    session(4, "Pinned session", "/work/lib"),
  ]
  const pins = { sessions: ["ses_dlg4"], directories: ["/work/starred"] }
  const titles = (frame) => frame.split("\n").flatMap((line) => line.match(/Newest|Asking|Middle|In pinned|Pinned session/)?.[0] ?? [])

  await check("sidebarGrouping none lists sessions flat with directory labels", async () => {
    const harness = await createHarness({ width: 42, height: 30, source, sessions: mixed, waiting: ["ses_dlg1"], options: { sidebarGrouping: "none" } })
    try {
      const frame = await harness.sidebar(pins)
      assert.deepEqual(titles(frame), ["Asking", "Pinned session", "In pinned", "Newest", "Middle"], frame)
      assert.match(frame, /▾ Needs input/, frame)
      assert.doesNotMatch(frame, /▾ .*\/(work|other)/, frame)
      assert.match(frame, /^○ Newest +now *\n  work\/app *$/m, frame)
      assert.match(frame, /^○ Middle +2m *\n  other\/app *$/m, frame)
      assert.match(frame, /^○ In pinned directory +3m *\n  ★ starred *$/m, frame)
      assert.match(frame, /^○ Asking +1m *\n  work\/app *\n *\n○ ★ Pinned session/m, "a blank line ends Needs input\n" + frame)
      const row = rowAt(frame, "Middle")
      await harness.setup.mockMouse.click(row.x, row.y)
      assert.deepEqual(harness.navigations.at(-1), ["session", { sessionID: "ses_dlg2" }])
    } finally { harness.close() }
  })

  for (const width of [24, 30, 36, 42, 60]) {
    await check(`flat sidebar at ${width} columns gives titles the full width above their directory`, async () => {
      const harness = await createHarness({ width, height: 40, source, sessions, options: { sidebarGrouping: "none" } })
      try {
        const frame = await harness.sidebar()
        const rows = frame.split("\n").filter((line) => line.includes("○"))
        assert.equal(rows.length, sessions.length, frame)
        for (const row of rows) {
          assert.match(row, /^○ Session.*…\s+(now|\d+m)\s*$/, frame)
          assert.ok(row.indexOf("…") >= width - 8, "the title fills the row\n" + frame)
        }
        assert.equal(frame.match(/^  project *$/gm)?.length, sessions.length, frame)
        assert.match(frame, /search… *\n *\n○/, "a blank line separates the search box\n" + frame)
      } finally { harness.close() }
    })
  }

  await check("an unknown sidebarGrouping keeps directory headings", async () => {
    const harness = await createHarness({ width: 42, height: 30, source, sessions: mixed, options: { sidebarGrouping: "invalid" } })
    try {
      const frame = await harness.sidebar(pins)
      assert.match(frame, /▾ \/work\/app/, frame)
    } finally { harness.close() }
  })
}

await check("/sesh-grouping switches the open sidebar and saves the choice", async () => {
  const harness = await createHarness({ width: 42, height: 30, source, sessions })
  const settled = async () => { await settle(30); for (let i = 0; i < 4; i++) await harness.setup.flush(); return harness.setup.captureCharFrame() }
  try {
    assert.match(await harness.sidebar(), /▾ \/work\/project/)
    harness.run("sesh-grouping")
    const flat = await settled()
    assert.doesNotMatch(flat, /▾ \/work\/project/, flat)
    assert.match(flat, /^○ Session.*\n  project/m, flat)
    await eventually(() => savedLayout(harness.groupingFile) === "none")
    assert.deepEqual(JSON.parse(readFileSync(harness.groupingFile, "utf8")), { grouping: "none", option: "directory" })
    assert.equal(harness.toasts.at(-1).message, "Sidebar: one list")
    harness.run("sesh-grouping")
    assert.match(await settled(), /▾ \/work\/project/)
    await eventually(() => savedLayout(harness.groupingFile) === "directory")
    harness.run("sesh-grouping")
    harness.run("sesh-grouping")
    // Time for both writes: the first may be replaced too quickly to observe.
    await settle(400)
    await eventually(() => savedLayout(harness.groupingFile) === "directory")
    assert.equal(JSON.parse(readFileSync(harness.groupingFile, "utf8")).grouping, "directory", "quick toggles save the last choice")
  } finally { harness.close() }
})

for (const [name, savedGrouping, options, flat] of [
  ["a saved choice survives a restart", '{"grouping":"none","option":"directory"}', {}, true],
  ["a saved choice can restore groups", '{"grouping":"directory","option":"none"}', { sidebarGrouping: "none" }, false],
  ["a changed option beats the saved choice", '{"grouping":"directory","option":"directory"}', { sidebarGrouping: "none" }, true],
  ["a corrupt saved choice falls back to the option", "{", { sidebarGrouping: "none" }, true],
]) {
  await check(name, async () => {
    const harness = await createHarness({ width: 42, height: 30, source, sessions, options, savedGrouping })
    try {
      let frame = await harness.sidebar()
      const isFlat = () => !frame.includes("▾ /work/project")
      await eventually(async () => {
        await harness.setup.flush()
        frame = harness.setup.captureCharFrame()
        return isFlat() === flat
      })
      assert.equal(isFlat(), flat, frame)
    } finally { harness.close() }
  })
}

await check("a changed option discards the saved choice for good", async () => {
  const harness = await createHarness({ width: 42, height: 30, source, sessions, options: { sidebarGrouping: "none" }, savedGrouping: '{"grouping":"directory","option":"directory"}' })
  try {
    await eventually(() => !existsSync(harness.groupingFile))
    assert.equal(existsSync(harness.groupingFile), false)
  } finally { harness.close() }
})

await check("/sesh-grouping never writes over the pins file", async () => {
  const harness = await createHarness({ width: 42, height: 30, source, sessions })
  const pinsFile = join(dirname(harness.groupingFile), "sidebar.json")
  process.env.SESH_PINS_FILE = pinsFile
  try {
    writeFileSync(pinsFile, '{"sessions":["ses_dlg0"],"directories":[]}')
    harness.run("sesh-grouping")
    await eventually(() => savedLayout(`${pinsFile}.sidebar.json`) === "none")
    assert.deepEqual(JSON.parse(readFileSync(pinsFile, "utf8")), { sessions: ["ses_dlg0"], directories: [] })
    assert.equal(JSON.parse(readFileSync(`${pinsFile}.sidebar.json`, "utf8")).grouping, "none")
  } finally { harness.close() }
})

await check("a disposed instance cannot apply its late saved choice", async () => {
  const harness = await createHarness({ width: 42, height: 30, source, sessions, savedGrouping: "fifo" })
  try {
    await settle(30)
    harness.dispose()
    // Async: opening a pipe blocks until the plugin opens it for reading.
    await writeFile(harness.groupingFile, '{"grouping":"none","option":"directory"}')
    await settle(50)
    assert.match(await harness.sidebar(), /▾ \/work\/project/)
  } finally { harness.close() }
})

for (const hosted of [false, true]) {
  await check(`switching the layout keeps the selection visible and drops menus and armed deletes (${hosted ? "host" : "own"} scrollbox)`, async () => {
    const many = Array.from({ length: 82 }, (_, index) => session(index, `Title ${index} end`))
    const harness = await createHarness({ width: 37, height: 21, source, sessions: many })
    const settled = async () => { await settle(30); for (let i = 0; i < 4; i++) await harness.setup.flush(); return harness.setup.captureCharFrame() }
    try {
      const heading = rowAt(await harness.sidebar(undefined, hosted), "Sessions (82)")
      await harness.setup.mockMouse.click(heading.x, heading.y)
      await settled()
      harness.press("end")
      await settled()
      harness.press("alt+d")
      assert.match(await settled(), /Title 81 end.*option\+d again/)
      for (let i = 0; i < 2; i++) {
        harness.run("sesh-grouping")
        const frame = await settled()
        assert.match(frame, /▸ Title 81 end/, frame)
        assert.doesNotMatch(frame, /option\+d again/, frame)
        await eventually(() => savedLayout(harness.groupingFile) === (i ? "directory" : "none"))
      }
      assert.throws(() => harness.press("y"), /No binding/, "the armed delete is gone")
      const row = rowAt(harness.setup.captureCharFrame(), "Title 81 end")
      await harness.setup.mockMouse.click(row.x, row.y, 2)
      assert.match(await settled(), /Rename/)
      harness.run("sesh-grouping")
      assert.doesNotMatch(await settled(), /Rename/)
      await eventually(() => savedLayout(harness.groupingFile) === "none")
    } finally { harness.close() }
  })
}

await check("/sesh-grouping is absent without a sidebar list", async () => {
  const harness = await createHarness({ width: 42, height: 30, source, sessions, options: { showSidebar: false } })
  try { assert.deepEqual(harness.slashes, ["sesh", "sesh-costs", "sesh-needs"]) } finally { harness.close() }
})

await check("a long sidebar list never squeezes out the search box", async () => {
  const many = Array.from({ length: 60 }, (_, index) => session(index, `Title ${index}`))
  const harness = await createHarness({ width: 80, height: 30, source, sessions: many })
  try {
    const frame = await harness.sidebar()
    assert.match(frame, /search…/, frame)
    assert.match(frame, /Sessions \(60\).*hide/, frame)
  } finally { harness.close() }
})

for (const sidebarGrouping of ["directory", "none"]) {
  for (const hosted of [false, true]) {
    await check(`sidebar keyboard selection stays on screen (${sidebarGrouping}, ${hosted ? "host" : "own"} scrollbox)`, async () => {
      const many = Array.from({ length: 40 }, (_, index) => session(index, `Title ${index} end`))
      const harness = await createHarness({ width: 37, height: 30, source, sessions: many, options: { sidebarGrouping } })
      const settled = async () => { for (let i = 0; i < 4; i++) await harness.setup.flush(); return harness.setup.captureCharFrame() }
      try {
        const heading = rowAt(await harness.sidebar(undefined, hosted), "Sessions (40)")
        await harness.setup.mockMouse.click(heading.x, heading.y)
        await settled()
        for (const [key, title] of [["end", "Title 39 end"], ["pageup", "Title 34 end"], ["home", "Title 0 end"], ["pagedown", "Title 5 end"], ["end", "Title 39 end"]]) {
          harness.press(key)
          const frame = await settled()
          assert.match(frame, new RegExp(`▸ ${title}`), `${key}\n${frame}`)
          if (sidebarGrouping === "none") assert.match(frame, new RegExp(`▸ ${title}.*\\n  project`), `${key} shows the whole row\n${frame}`)
        }
        harness.press("alt+d")
        const armed = await settled()
        assert.match(armed, /▸ Title 39 end.*option\+d again/, armed)
        harness.press("n")
        const other = rowAt(await settled(), "Title 37 end")
        await harness.setup.mockMouse.moveTo(other.x, other.y)
        assert.match(await settled(), /▸ Title 37 end/, "real pointer movement still selects")
      } finally { harness.close() }
    })
  }
}

for (const hosted of [false, true]) {
  await check(`arming a delete reveals a partly scrolled row (${hosted ? "host" : "own"} scrollbox)`, async () => {
    const many = Array.from({ length: 82 }, (_, index) => session(index, `Title ${index} end`))
    const harness = await createHarness({ width: 37, height: 21, source, sessions: many, options: { sidebarGrouping: "none" } })
    const settled = async () => { for (let i = 0; i < 4; i++) await harness.setup.flush(); return harness.setup.captureCharFrame() }
    try {
      let frame = await harness.sidebar(undefined, hosted)
      const top = hosted ? 0 : 2
      const cut = () => /^  project/.test(frame.split("\n")[top])
      for (let i = 0; i < 40 && !cut(); i++) {
        await harness.setup.mockMouse.scroll(5, 10, "down")
        frame = await settled()
      }
      assert.ok(cut(), "could not scroll a row half out of view\n" + frame)
      await harness.setup.mockMouse.moveTo(4, top)
      await settled()
      harness.press("alt+d")
      const armed = await settled()
      assert.match(armed, /Title \d+ end.*option\+d again/, armed)
    } finally { harness.close() }
  })
}

for (const sidebarGrouping of ["directory", "none"]) {
  for (const hosted of [false, true]) {
    await check(`an armed delete never leaves the screen (${sidebarGrouping}, ${hosted ? "host" : "own"} scrollbox)`, async () => {
      const many = Array.from({ length: 82 }, (_, index) => session(index, `Title ${index} end`))
      const harness = await createHarness({ width: 37, height: 21, source, sessions: many, options: { sidebarGrouping } })
      const settled = async () => { await settle(30); for (let i = 0; i < 4; i++) await harness.setup.flush(); return harness.setup.captureCharFrame() }
      const arm = async () => {
        const row = rowAt(harness.setup.captureCharFrame(), "Title 1 end")
        await harness.setup.mockMouse.moveTo(row.x + 1, row.y)
        await harness.setup.mockMouse.moveTo(row.x, row.y)
        await settled()
        harness.press("alt+d")
        assert.match(await settled(), /Title 1 end.*option\+d again/)
      }
      try {
        await harness.sidebar(undefined, hosted)
        await arm()
        harness.republish((list) => list.map((entry) => entry.id === "ses_dlg1" ? { ...entry, updated: 1 } : entry))
        const moved = await settled()
        assert.match(moved, /Title 1 end.*option\+d again/, "a poll that moves the row scrolls to it\n" + moved)
        harness.republish((list) => list.filter((entry) => entry.id !== "ses_dlg1"))
        assert.doesNotMatch(await settled(), /option\+d again/)
        assert.throws(() => harness.press("y"), /No binding/, "a removed row disarms")
      } finally { harness.close() }
    })
  }
}

for (const sidebarGrouping of ["directory", "none"]) {
  for (const hosted of [false, true]) {
    await check(`an unseen sidebar delete is never confirmed (${sidebarGrouping}, ${hosted ? "host" : "own"} scrollbox)`, async () => {
      const many = Array.from({ length: 82 }, (_, index) => session(index, `Title ${index} end`))
      const harness = await createHarness({ width: 37, height: 21, source, sessions: many, options: { sidebarGrouping } })
      const settled = async () => { await settle(30); for (let i = 0; i < 4; i++) await harness.setup.flush(); return harness.setup.captureCharFrame() }
      const scrollAway = async () => {
        for (let i = 0; i < 12; i++) await harness.setup.mockMouse.scroll(5, 10, "down")
        const frame = await settled()
        assert.doesNotMatch(frame, /option\+d again/, "the armed row must be out of view\n" + frame)
        return frame
      }
      try {
        const heading = rowAt(await harness.sidebar(undefined, hosted), "Sessions (82)")
        await harness.setup.mockMouse.click(heading.x, heading.y)
        await settled()
        harness.press("home")
        harness.press("alt+d")
        assert.match(await settled(), /Title 0 end.*option\+d again/)
        harness.press("end")
        await settled()
        harness.press("enter")
        await settled()
        assert.deepEqual(harness.forgotten, [], "Enter after End must not delete")
        assert.deepEqual(harness.navigations.at(-1), ["session", { sessionID: "ses_dlg81" }])

        // Opening released keyboard navigation: arm again through hover.
        for (let i = 0; i < 200; i++) await harness.setup.mockMouse.scroll(5, 10, "up")
        const row = rowAt(await settled(), "Title 0 end")
        await harness.setup.mockMouse.moveTo(row.x + 1, row.y)
        await harness.setup.mockMouse.moveTo(row.x, row.y)
        await settled()
        harness.press("alt+d")
        await settled()
        const away = await scrollAway()
        harness.republish((list) => list.map((entry) => ({ ...entry })))
        assert.equal(await settled(), away, "an unchanged refresh keeps the scroll position")
        for (const key of ["y", "enter", "alt+d"]) {
          harness.press(key)
          harness.press(key) // before the next frame
          const shown = await settled()
          assert.match(shown, /Title 0 end.*option\+d again/, `${key} shows the session first\n${shown}`)
          assert.deepEqual(harness.forgotten, [], key)
          await scrollAway()
        }
        harness.press("y")
        await settled()
        harness.press("y")
        await settled()
        assert.deepEqual(harness.forgotten, ["ses_dlg0"], "a visible session is deleted")
      } finally { harness.close() }
    })
  }
}

await check("a sidebar delete clipped by the terminal edge is not confirmed", async () => {
  const many = Array.from({ length: 82 }, (_, index) => session(index, `Title ${index} end`))
  const harness = await createHarness({ width: 37, height: 21, source, sessions: many })
  const settled = async () => { await settle(30); for (let i = 0; i < 4; i++) await harness.setup.flush(); return harness.setup.captureCharFrame() }
  try {
    const heading = rowAt(await harness.sidebar(), "Sessions (82)")
    await harness.setup.mockMouse.click(heading.x, heading.y)
    await settled()
    harness.press("end")
    harness.press("alt+d")
    assert.match(await settled(), /option\+d again/)
    // The sidebar keeps its 21 rows, so the armed one falls below the edge.
    harness.setup.resize(37, 8)
    assert.doesNotMatch(await settled(), /option\+d again/)
    harness.press("y")
    await settled()
    assert.deepEqual(harness.forgotten, [])
  } finally { harness.close() }
})

for (const hosted of [false, true]) {
  await check(`the sidebar menu closes when its session leaves the screen (${hosted ? "host" : "own"} scrollbox)`, async () => {
    const many = Array.from({ length: 82 }, (_, index) => session(index, `Title ${index} end`))
    const harness = await createHarness({ width: 37, height: 21, source, sessions: many })
    const settled = async () => { await settle(30); for (let i = 0; i < 4; i++) await harness.setup.flush(); return harness.setup.captureCharFrame() }
    try {
      const row = rowAt(await harness.sidebar(undefined, hosted), "Title 1 end")
      await harness.setup.mockMouse.click(row.x, row.y, 2)
      assert.match(await settled(), /Rename/)
      harness.republish((list) => list.map((entry) => ({ ...entry })))
      assert.match(await settled(), /Rename/, "an unchanged refresh keeps the menu")
      harness.republish((list) => list.map((entry) => entry.id === "ses_dlg1" ? { ...entry, updated: 1 } : entry))
      assert.doesNotMatch(await settled(), /Rename/)
    } finally { harness.close() }
  })
}

for (const hosted of [false, true]) {
  await check(`right-clicking a partly visible sidebar session keeps its menu open (${hosted ? "host" : "own"} scrollbox)`, async () => {
    const many = Array.from({ length: 82 }, (_, index) => session(index, `Title ${index} end`))
    const harness = await createHarness({ width: 37, height: 21, source, sessions: many, options: { sidebarGrouping: "none" } })
    const settled = async () => { await settle(30); for (let i = 0; i < 4; i++) await harness.setup.flush(); return harness.setup.captureCharFrame() }
    // A directory line whose title line is scrolled out above it.
    const clipped = (frame) => {
      const lines = frame.split("\n")
      const y = lines.findIndex((line) => /project/.test(line))
      return y >= 0 && !/Title/.test(lines[y - 1] ?? "") ? { x: lines[y].indexOf("project"), y } : undefined
    }
    try {
      await harness.sidebar(undefined, hosted)
      let row
      for (let i = 0; i < 40 && !row; i++) {
        await harness.setup.mockMouse.scroll(5, 10, "down")
        row = clipped(await settled())
      }
      assert.ok(row, "a row must be partly visible")
      await harness.setup.mockMouse.click(row.x, row.y, 2)
      const frame = await settled()
      assert.match(frame, /Rename/, frame)
    } finally { harness.close() }
  })
}

await check("collapsing a directory cancels a delete armed inside it", async () => {
  const harness = await createHarness({ width: 37, height: 21, source, sessions: [session(0, "Title 0 end")] })
  const settled = async () => { await settle(30); for (let i = 0; i < 4; i++) await harness.setup.flush(); return harness.setup.captureCharFrame() }
  try {
    const row = rowAt(await harness.sidebar(), "Title 0 end")
    await harness.setup.mockMouse.moveTo(row.x, row.y)
    await settled()
    harness.press("alt+d")
    const armed = await settled()
    assert.match(armed, /option\+d again/)
    const group = rowAt(armed, "▾ /work/project")
    await harness.setup.mockMouse.click(group.x, group.y)
    await settled()
    assert.throws(() => harness.press("y"), /No binding/)
    assert.deepEqual(harness.forgotten, [])
  } finally { harness.close() }
})

await check("grouped sidebar truncates wide directory headings by terminal cells", async () => {
  const label = "e\u0301".repeat(20)
  const harness = await createHarness({ width: 42, height: 12, source, sessions: [session(0, "Title", `/${label}`)] })
  try {
    const frame = await harness.sidebar()
    assert.ok(frame.includes(label), "20 combined characters fit whole\n" + frame)
  } finally { harness.close() }
})

await check("flat sidebar ends wide titles and directories with an ellipsis", async () => {
  const harness = await createHarness({ width: 37, height: 12, source, options: { sidebarGrouping: "none" },
    sessions: [session(0, "会話".repeat(20), `/work/${"資料".repeat(20)}`)] })
  try {
    const lines = (await harness.sidebar()).split("\n")
    assert.match(lines.find((line) => line.includes("会話")), /話?会?…\s+now/, lines.join("\n"))
    assert.match(lines.find((line) => line.includes("資料")), /…\s*$/, lines.join("\n"))
  } finally { harness.close() }
})

await check("flat sidebar directory lines and search excerpts belong to their session", async () => {
  const harness = await createHarness({ width: 80, height: 40, source, options: { sidebarGrouping: "none" },
    sessions: [session(0, "Alpha title"), session(1, "Beta title", "/work/other")],
    texts: { ses_dlg0: "nothing here", ses_dlg1: "a lead before the needle and more" } })
  const settled = async () => { for (let i = 0; i < 4; i++) await harness.setup.flush(); return harness.setup.captureCharFrame() }
  try {
    let line = rowAt(await harness.sidebar(), "other")
    await harness.setup.mockMouse.moveTo(line.x, line.y)
    assert.match(await settled(), /▸ Beta title/)
    await harness.setup.mockMouse.click(line.x, line.y, 2)
    const menu = await settled()
    assert.match(menu, /Rename/, menu)
    harness.press("escape")
    const box = rowAt(await settled(), "search…")
    await harness.setup.mockMouse.click(box.x, box.y)
    await harness.setup.flush()
    await harness.setup.mockInput.typeText("needle")
    await settle(150)
    const found = await settled()
    assert.match(found, /Beta title.*\n  other *\n  ↳ .*needle/, found)
    assert.doesNotMatch(found, /Alpha title/, found)
    line = rowAt(found, "↳")
    await harness.setup.mockMouse.click(line.x, line.y)
    assert.deepEqual(harness.navigations.at(-1), ["session", { sessionID: "ses_dlg1" }])
  } finally { harness.close() }
})

await check("sidebar excerpts show the match at the host's sidebar width", async () => {
  const harness = await createHarness({ width: 38, height: 30, source, sessions: [session(0, "Alpha title")],
    texts: { ses_dlg0: "a long lead of words that comes before the needle and then some more words after it" } })
  try {
    const box = rowAt(await harness.sidebar(), "search…")
    await harness.setup.mockMouse.click(box.x, box.y)
    await harness.setup.flush()
    await harness.setup.mockInput.typeText("needle")
    await settle(150)
    for (let i = 0; i < 4; i++) await harness.setup.flush()
    const frame = harness.setup.captureCharFrame()
    assert.match(frame, /↳ .*needle/, frame)
  } finally { harness.close() }
})

await check("needs resize keeps a noninitial selected session visible", async () => {
  const entries = Array.from({ length: 30 }, (_, index) => session(index, `Unique title ${index}`))
  const harness = await createHarness({ width: 100, height: 40, sessions: entries, waiting: entries.map((entry) => entry.id), source })
  try {
    await harness.show(await harness.command("sesh-needs"), 88)
    for (let i = 0; i < 8; i++) harness.press("down")
    await harness.setup.flush()
    const frame = await harness.resize(100, 14, 88)
    assert.match(frame, /Unique title 21\b/, "the selected row remains visible\n" + frame)
    harness.press("enter")
    assert.deepEqual(harness.navigations.at(-1), ["session", { sessionID: entries[21].id }])
  } finally { harness.close() }
})

await check("needs manual scrolling does not snap back to the selected session", async () => {
  const entries = Array.from({ length: 30 }, (_, index) => session(index, `Unique title ${index}`))
  const harness = await createHarness({ width: 100, height: 24, sessions: entries, waiting: entries.map((entry) => entry.id), source })
  try {
    await harness.show(await harness.command("sesh-needs"), 88)
    const findScrollbox = (node) => typeof node.scrollTo === "function"
      ? node
      : (node.getChildren?.() ?? []).map(findScrollbox).find(Boolean)
    const box = findScrollbox(harness.setup.renderer.root)
    assert.ok(box, "needs have a scrollbox")
    box.scrollTo(10000)
    await harness.setup.flush()
    assert.ok(box.scrollTop > 0, "manual scrolling stays away from the selected first row")
    assert.match(harness.setup.captureCharFrame(), /Unique title 0\b/)
  } finally { harness.close() }
})

await check("picker 44x14 menu with the status line visible keeps the selected item on screen", async () => {
  const harness = await createHarness({ width: 44, height: 14, sessions, waiting: sessions.slice(0, 6).map((entry) => entry.id), source })
  harness.setCmux(true)
  try {
    const dialog = await harness.command("sesh")
    await harness.show(dialog, 42)
    harness.press("alt+w")
    await settle()
    await harness.setup.flush()
    const filtered = harness.setup.captureCharFrame()
    assert.ok(filtered.includes("needs input") && sessionRows(filtered) >= 1, "the status line is visible\n" + filtered)
    const at = rowAt(filtered, "Session number")
    await harness.setup.mockMouse.click(at.x, at.y, 2)
    await harness.setup.flush()
    const frame = () => harness.setup.captureCharFrame()
    // An item outside the menu box (past its bottom border) is clipped.
    const inside = (label) => {
      const lines = frame().split("\n")
      const at = lines.findIndex((line) => line.includes(label))
      const border = lines.findIndex((line) => line.includes("╰"))
      assert.ok(at >= 0, `${label} missing\n${frame()}`)
      assert.ok(border < 0 || at < border, `${label} sits outside the menu box\n${frame()}`)
    }
    inside("Open")
    assert.ok(frame().includes("▼") && !frame().includes("▲"), "items hide below the first window\n" + frame())
    for (let i = 0; i < 7; i++) harness.press("down")
    await harness.setup.flush()
    inside("Delete")
    assert.ok(frame().includes("▲") && !frame().includes("▼"), "only earlier items are hidden at the end\n" + frame())
    assert.ok(frame().includes("Sessions (") && frame().includes("Search title"), "header intact\n" + frame())
    harness.press("enter")
    await harness.setup.flush()
    inside("Cancel")
    harness.press("up")
    await harness.setup.flush()
    inside("Confirm delete")
    harness.press("down")
    harness.press("enter")
    await harness.setup.flush()
    assert.ok(!frame().includes("Confirm delete"), "Cancel closes the menu")
    assert.equal(harness.spawns.length, 0)
  } finally { harness.close() }
})

await check("picker clipped menu keeps a visible action under the pointer until release", async () => {
  const harness = await createHarness({ width: 44, height: 14, sessions, waiting: sessions.slice(0, 6).map((entry) => entry.id), source })
  harness.setCmux(true)
  let forks = 0
  harness.api.client.session.fork = async () => { forks++; return { data: { id: "ses_menuFork" } } }
  try {
    await harness.show(await harness.command("sesh"), 42)
    harness.press("alt+w")
    await settle()
    await harness.setup.flush()
    const at = rowAt(harness.setup.captureCharFrame(), "Session number")
    await harness.setup.mockMouse.click(at.x, at.y, 2)
    await harness.setup.flush()
    const item = rowAt(harness.setup.captureCharFrame(), "Fork")
    await harness.setup.mockMouse.pressDown(item.x, item.y)
    harness.setup.renderer.recheckHoverState()
    await harness.setup.flush()
    const frame = harness.setup.captureCharFrame()
    assert.equal(rowAt(frame, "Fork").y, item.y, "hover must not move Fork away from the pointer\n" + frame)
    await harness.setup.mockMouse.release(item.x, item.y)
    await settle()
    assert.equal(forks, 1)
    assert.deepEqual(harness.navigations.at(-1), ["session", { sessionID: "ses_menuFork" }])
    assert.equal(harness.spawns.length, 0)
  } finally { harness.close() }
})

for (const excerpts of [false, true]) {
  await check(`picker resize reveals its retained selection${excerpts ? " with transcript excerpts" : ""}`, async () => {
    const entries = sessions.map((entry, index) => ({ ...entry, title: `Pick${index}` }))
    const harness = await createHarness({ width: 120, height: 40, sessions: entries, source, transcript: excerpts ? "needle in the transcript" : undefined })
    try {
      await harness.show(await harness.command("sesh"), 116)
      if (excerpts) {
        await harness.setup.mockInput.typeText("needle")
        await settle(150)
        await harness.setup.flush()
      }
      for (let i = 0; i < 5; i++) harness.press("down")
      await harness.setup.flush()
      const frame = await harness.resize(44, 14, 42)
      assert.match(frame, /Pick5\b/, "retained selection stays visible\n" + frame)
      if (excerpts) assert.match(frame, /↳/, "transcript excerpts remain visible\n" + frame)
      harness.press("enter")
      assert.deepEqual(harness.navigations.at(-1), ["session", { sessionID: sessions[5].id }])
    } finally { harness.close() }
  })
}

await check("picker wheel scrolling stays independent of selection until resize", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  try {
    const frame = await harness.show(await harness.command("sesh"), 78)
    const at = rowAt(frame, "Session number 0")
    for (let i = 0; i < 12; i++) await harness.setup.mockMouse.scroll(at.x, at.y, "down")
    await harness.setup.flush()
    const scrolled = harness.setup.captureCharFrame()
    assert.ok(!scrolled.includes("Session number 0 "), "wheel scroll may hide the retained selection\n" + scrolled)
    await harness.setup.flush()
    assert.equal(harness.setup.captureCharFrame(), scrolled, "an ordinary frame must not re-center selection")
    const resized = await harness.resize(60, 24, 58)
    assert.match(resized, /Session number 0\b/, "resize reveals the retained selection\n" + resized)
  } finally { harness.close() }
})

await check("picker resize re-derives its layout", async () => {
  const harness = await createHarness({ width: 120, height: 40, sessions, source })
  try {
    const dialog = await harness.command("sesh")
    await harness.show(dialog, 116)
    assert.ok(harness.setup.captureCharFrame().includes("option+k pinned"), "tall footer")
    const small = await harness.resize(44, 14, 42)
    assert.ok(!small.includes("option+k pinned"), small)
    assert.ok(small.includes("esc close"), small)
    assert.ok(sessionRows(small) >= 3, small)
  } finally { harness.close() }
})

await check("picker closes its action menu on resize and brings the footer back", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  try {
    const dialog = await harness.command("sesh")
    const at = rowAt(await harness.show(dialog, 78), "Session number 1")
    await harness.setup.mockMouse.click(at.x, at.y, 2)
    await harness.setup.flush()
    assert.ok(harness.setup.captureCharFrame().includes("Preview transcript"))
    const resized = await harness.resize(60, 24, 58)
    assert.ok(!resized.includes("Preview transcript"), "the menu closes on resize\n" + resized)
    assert.ok(resized.includes("esc close"), "footer is back\n" + resized)
  } finally { harness.close() }
})

await check("picker status-row changes keep the retained selection visible", async () => {
  const entries = sessions.map((entry, index) => ({ ...entry, title: `Pick${index}` }))
  const harness = await createHarness({ width: 80, height: 24, sessions: entries, waiting: entries.map((entry) => entry.id), source })
  try {
    await harness.show(await harness.command("sesh"), 78)
    for (let i = 0; i < 5; i++) harness.press("down")
    await harness.setup.flush()
    harness.press("alt+w")
    await settle()
    await harness.setup.flush()
    const frame = harness.setup.captureCharFrame()
    assert.match(frame, /needs input/, "the filter adds a status row\n" + frame)
    assert.match(frame, /Pick5\b/, "the retained selection stays visible\n" + frame)
    harness.press("enter")
    assert.deepEqual(harness.navigations.at(-1), ["session", { sessionID: entries[5].id }])
  } finally { harness.close() }
})

await check("picker closes its action menu when a status row changes the list bounds", async () => {
  const harness = await createHarness({ width: 44, height: 14, sessions, waiting: sessions.map((entry) => entry.id), source })
  harness.setCmux(true)
  try {
    const at = rowAt(await harness.show(await harness.command("sesh"), 42), "Session number 1")
    await harness.setup.mockMouse.click(at.x, at.y, 2)
    await harness.setup.flush()
    assert.match(harness.setup.captureCharFrame(), /Preview transcript/)
    harness.press("alt+w")
    await settle()
    await harness.setup.flush()
    const frame = harness.setup.captureCharFrame()
    assert.match(frame, /needs input/, "the filter adds a status row\n" + frame)
    assert.ok(!frame.includes("Preview transcript"), "the menu closes when its bounds change\n" + frame)
    assert.match(frame, /Project: all/, "the controls remain unobscured\n" + frame)
    assert.match(frame, /esc close/, "the footer returns\n" + frame)
    assert.equal(harness.spawns.length, 0)
  } finally { harness.close() }
})

await check("costs and needs re-derive their columns on resize", async () => {
  const costRows = Array.from({ length: 5 }, (_, index) => ({ directory: `/work/p${index}`, cost: index + 1 }))
  const harness = await createHarness({ width: 80, height: 24, sessions, costRows, waiting: sessions.map((entry) => entry.id), source })
  try {
    await harness.show(await harness.command("sesh-costs"), 78)
    assert.match(harness.setup.captureCharFrame(), /Sess/)
    const narrow = await harness.resize(44, 14, 42)
    assert.ok(!narrow.includes("Sess") && narrow.includes("Total"), narrow)
  } finally { harness.close() }
  const needs = await createHarness({ width: 80, height: 24, sessions, waiting: sessions.map((entry) => entry.id), source })
  try {
    await needs.show(await needs.command("sesh-needs"), 78)
    assert.ok(needs.setup.captureCharFrame().includes("longest waiting first"))
    const narrow = await needs.resize(44, 14, 42)
    assert.ok(!narrow.includes("longest waiting first") && narrow.includes("Needs input (12)"), narrow)
  } finally { needs.close() }
})

await check("a fork finishing after the picker closed does not clear another dialog", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  try {
    const dialog = await harness.command("sesh")
    await harness.show(dialog, 78)
    let finish
    harness.api.client.session.fork = () => new Promise((resolve) => { finish = resolve })
    harness.press("ctrl+f")
    await settle()
    dialog.onClose()
    const before = harness.cleared
    finish({ data: { id: "ses_forked" } })
    await settle()
    assert.equal(harness.cleared, before, "no dialog is cleared by a late fork")
  } finally { harness.close() }
})

await check("costs total row shows $0.00 where project rows show a dash", async () => {
  const costRows = [{ directory: "/work/old1", cost: 2, age: 3 * 86400000 }, { directory: "/work/old2", cost: 3, age: 4 * 86400000 }]
  const harness = await createHarness({ width: 80, height: 24, sessions, costRows, source })
  try {
    const frame = await harness.show(await harness.command("sesh-costs"), 78)
    assert.match(frame.split("\n").find((line) => line.includes("All projects")), /\$0\.00\s+\$5\.00/, frame)
    assert.match(frame.split("\n").find((line) => line.includes("old1")), /—\s+\$2\.00/, frame)
  } finally { harness.close() }
})

for (const view of ["home", "sidebar", "picker"]) {
  for (const key of ["y", "alt+d"]) {
    await check(`${view} right-click cancels another session's armed deletion before ${key}`, async () => {
      const harness = await createHarness({ width: 80, height: 24, sessions, source })
      const deleted = []
      const deleteSession = harness.api.client.session.delete
      harness.api.client.session.delete = async (args) => { deleted.push(args.sessionID); return deleteSession(args) }
      try {
        const frame = view === "picker"
          ? await harness.show(await harness.command("sesh"), 78)
          : await harness[view]()
        const first = rowAt(frame, "Session number 0")
        await harness.setup.mockMouse.moveTo(first.x, first.y)
        await harness.setup.flush()
        harness.press("alt+d")
        await harness.setup.flush()
        assert.ok([...harness.layers].some((layer) => layer.bindings?.some((binding) => binding.key === "y")), "the first session is armed")
        const second = rowAt(harness.setup.captureCharFrame(), "Session number 1")
        await harness.setup.mockMouse.moveTo(second.x, second.y)
        await harness.setup.mockMouse.click(second.x, second.y, 2)
        await harness.setup.flush()
        assert.match(harness.setup.captureCharFrame(), /Preview transcript/)
        assert.ok(![...harness.layers].some((layer) => layer.bindings?.some((binding) => binding.key === "y")), "opening another menu cancels the old confirmation")
        if (key === "alt+d") harness.press(key)
        await harness.setup.flush()
        assert.deepEqual(deleted, [], "the old session must not be deleted")
        for (let i = 0; i < 7; i++) harness.press("down")
        harness.press("enter")
        await harness.setup.flush()
        assert.match(harness.setup.captureCharFrame(), /Confirm delete/)
        harness.press("up")
        harness.press("enter")
        await settle()
        await harness.setup.flush()
        assert.deepEqual(deleted, [sessions[1].id], "only the menu's session is deleted")
      } finally { harness.close() }
    })
  }
}

for (const view of ["home", "sidebar"]) {
  await check(`${view} menu closes when the host enters native modal mode`, async () => {
    const harness = await createHarness({ width: 80, height: 24, sessions, source })
    try {
      const at = rowAt(await harness[view](), "Session number 1")
      await harness.setup.mockMouse.click(at.x, at.y, 2)
      await harness.setup.flush()
      assert.match(harness.setup.captureCharFrame(), /Preview transcript/)
      assert.equal(harness.api.ui.dialog.open, false, "native dialogs are outside the adapter")
      harness.setMode("modal")
      await harness.setup.flush()
      assert.ok(!harness.setup.captureCharFrame().includes("Preview transcript"))
      assert.ok(![...harness.layers].some((layer) => layer.bindings?.some((binding) => binding.desc === "Choose menu item")), "the menu's key layer is released")
      await harness.setup.mockMouse.click(at.x, at.y, 2)
      await harness.setup.flush()
      assert.ok(!harness.setup.captureCharFrame().includes("Preview transcript"), "modal mode blocks reopening")
      harness.setMode("base")
      await harness.setup.flush()
      assert.ok(!harness.setup.captureCharFrame().includes("Preview transcript"), "returning to base does not reopen the menu")
    } finally { harness.close() }
  })
}

await check("picker menu remains usable in host modal mode", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  try {
    harness.setMode("modal")
    const at = rowAt(await harness.show(await harness.command("sesh"), 78), "Session number 1")
    await harness.setup.mockMouse.click(at.x, at.y, 2)
    await harness.setup.flush()
    assert.match(harness.setup.captureCharFrame(), /Preview transcript/)
    harness.press("down")
    harness.press("enter")
    await settle(150)
    await harness.setup.flush()
    assert.match(harness.setup.captureCharFrame(), /esc back/)
  } finally { harness.close() }
})

await check("an errored session list is a load failure, not an empty list", async () => {
  const harness = await createHarness({ width: 80, height: 24, sessions, source })
  try {
    harness.api.client.experimental.session.list = async () => ({ error: { message: "backend down" } })
    harness.run("sesh")
    for (let i = 0; i < 20 && !harness.toasts.length; i++) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(harness.toasts.at(-1).message, "Could not load sessions: backend down")
    harness.toasts.length = 0
    let calls = 0
    harness.api.client.experimental.session.list = async () => (++calls === 1 ? { data: sessions, cursor: { next: "page2" } } : { error: { message: "page 2 failed" } })
    harness.run("sesh")
    for (let i = 0; i < 20 && !harness.toasts.length; i++) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(harness.toasts.at(-1).message, "Could not load sessions: page 2 failed", "a partial list is not shown")
    harness.toasts.length = 0
    harness.api.client.experimental.session.list = async () => ({ data: { bogus: true } })
    harness.run("sesh")
    for (let i = 0; i < 20 && !harness.toasts.length; i++) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.match(harness.toasts.at(-1).message, /^Could not load sessions/)
  } finally { harness.close() }
})

for (const view of ["home", "sidebar", "picker"]) {
  await check(`${view} delete followed by a failed refresh is reported as deleted, not as a delete failure`, async () => {
    const harness = await createHarness({ width: 80, height: 24, sessions, source })
    try {
      const frame = view === "picker" ? await harness.show(await harness.command("sesh"), 78) : await harness[view]()
      const first = rowAt(frame, "Session number 0")
      await harness.setup.mockMouse.moveTo(first.x, first.y)
      await harness.setup.flush()
      const deleteSession = harness.api.client.session.delete
      harness.api.client.session.delete = async (args) => {
        const result = await deleteSession(args)
        harness.api.client.experimental.session.list = async () => ({ error: { message: "list timeout" } })
        return result
      }
      harness.press("alt+d")
      await harness.setup.flush()
      harness.press("alt+d")
      await settle(150)
      await harness.setup.flush()
      const message = harness.toasts.at(-1)?.message ?? ""
      assert.match(message, /^Deleted "Session number 0.*", but could not refresh the list: list timeout$/, message)
      assert.ok(!harness.toasts.some((toast) => /Could not delete/.test(toast.message)))
      // The picker footer repeats the toast, which names the session.
      const rows = harness.setup.captureCharFrame().split("\n").filter((line) => !line.includes('Deleted "'))
      assert.ok(!rows.some((line) => line.includes("Session number 0 ")), "the deleted row is gone")
      if (view !== "picker") assert.deepEqual(harness.forgotten, [sessions[0].id], "the poll is told to suppress the deleted row")
    } finally { harness.close() }
  })
}

await check("picker structured filters hide non-matching rows and suppress transcript excerpts", async () => {
  const filteredSessions = [
    session(0, "Alpha auth fix", "/work/api"),
    session(1, "Beta docs", "/work/docs"),
  ]
  const harness = await createHarness({
    width: 100,
    height: 30,
    sessions: filteredSessions,
    transcript: "alpha appears inside every transcript",
    source,
  })
  try {
    await harness.show(await harness.command("sesh"), 98)
    await harness.setup.mockInput.typeText("title:alpha")
    await settle(150)
    await harness.setup.flush()
    let frame = harness.setup.captureCharFrame()
    assert.ok(frame.includes("Sessions (1)"), frame)
    assert.ok(frame.includes("Alpha auth fix"), frame)
    assert.ok(!frame.includes("Beta docs"), frame)
    assert.ok(!frame.includes("↳"), "title filter must not show transcript excerpt\n" + frame)
    assert.ok(!frame.includes("transcript match"), "title filter must not label row as transcript match\n" + frame)
    assert.ok(frame.includes("title:alpha"), "active filter shown in status line\n" + frame)

    harness.press("escape")
    await harness.setup.flush()
    const dirHarness = await createHarness({
      width: 100,
      height: 30,
      sessions: filteredSessions,
      transcript: "docs appears inside every transcript",
      source,
    })
    try {
      await dirHarness.show(await dirHarness.command("sesh"), 98)
      await dirHarness.setup.mockInput.typeText("dir:docs")
      await settle(150)
      await dirHarness.setup.flush()
      frame = dirHarness.setup.captureCharFrame()
      assert.ok(frame.includes("Sessions (1)"), frame)
      assert.ok(frame.includes("Beta docs"), frame)
      assert.ok(!frame.includes("Alpha auth fix"), frame)
      assert.ok(!frame.includes("↳"), "dir filter must not show transcript excerpt\n" + frame)
      assert.ok(!frame.includes("transcript match"), "dir filter must not label row as transcript match\n" + frame)
      assert.ok(frame.includes("dir:docs"), "active dir filter shown in status line\n" + frame)
      await dirHarness.setup.mockInput.typeText(" after:2020-01-02 before:999999999w")
      await settle(150)
      await dirHarness.setup.flush()
      frame = dirHarness.setup.captureCharFrame()
      assert.ok(frame.includes("dir:docs · after:2020-01-02 · before:1970-01-01"), "date filters show their values\n" + frame)
    } finally { dirHarness.close() }
  } finally { harness.close() }
})

process.exit(failures.length ? 1 : 0)
