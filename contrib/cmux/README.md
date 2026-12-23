# sesh ↔ cmux

Optional glue for running sesh inside [cmux](https://cmux.dev). Nothing here is
bundled into the picker: these recipes are caller-side. The only place sesh
calls cmux is the TUI's right-click **Open in new workspace** action, which runs
`cmux new-workspace` unless a
[workspace command](../../README.md#workspace-command) with higher precedence
applies.

## Command palette + shortcuts

Merge [`cmux.json.snippet`](cmux.json.snippet) into `~/.config/cmux/cmux.json`
(or `.cmux/cmux.json` in a project), then `cmux reload-config` (Cmd+Shift+,).
You get:

| Action | Shortcut | What it does |
| --- | --- | --- |
| `sesh.picker` | Cmd+Shift+S | Open the picker in a new tab |
| `sesh.needs` | Cmd+Shift+I | List sessions waiting on you |
| `sesh.costs` | — | Per-project spend digest |

Paste only the actions you want; the `ui.newWorkspace` block is optional.

## Resume a session in its own cmux workspace

The picker runs opencode in the selected session's directory and returns to the
picker when opencode exits. To instead open a
session in a **new cmux workspace** at its directory, shell out to cmux after
resolving the session with sesh's scriptable lookup:

```bash
sesh --print --json --query "auth refactor" \
  | jq -r '[.sessionId, .cwd] | @tsv' \
  | while IFS=$'\t' read -r id cwd; do
      cmux new-workspace --cwd "$cwd" --command "opencode --session $id"
    done
```

Wrap that in a cmux `command` action (as above) or a shell function; it is
caller-side on purpose, so sesh stays terminal-agnostic.

## Keep workspace names in step

sesh no longer renames workspaces — that's cmux's own concern (its auto-naming,
or a title-mirroring hook on the session title). The sidebar only shows the
session; naming stays caller-side like everything else here.

## Needs-input triage from cmux

`sesh --needs-input` prints (or `--json` emits) the sessions with unanswered
agent questions or runs stuck mid-tool. Bind it to a shortcut and it becomes
the "what is blocked on me right now" view without opening the picker.

## Global hotkey (resume from anywhere)

sesh is a normal CLI, so any system-wide launcher works — a cmux `shortcut`, an
`skhd` binding, a Raycast/Hammerspoon script:

```bash
# skhd example: Cmd+Shift+S opens the picker in a new cmux workspace
cmd + shift - s : cmux new-workspace --command "sesh"
```

`--print --json` still opens the interactive picker; `--query` initializes its
search and `--limit` caps the list rather than automatically accepting a result.
To resume a known session without the picker, use its id and directory directly:

```bash
cmd + alt - r : cmux new-workspace --cwd /path/to/project --command "opencode --session ses_EXAMPLE"
```
