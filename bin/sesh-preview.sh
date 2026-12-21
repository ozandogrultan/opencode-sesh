#!/usr/bin/env bash
# Usage: sesh-preview.sh STATE_DIR SESSION_ID [QUERY]
# Renders an opencode session transcript, newest messages first. When the
# query's search text occurs in it, starts at the newest matching message.
set -euo pipefail

state_dir=${1:-}
session_id=${2:-}
query=${3:-}
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
snapshot="$state_dir/snapshot.jsonl"
JQ_BIN=${SESH_JQ:-jq}

[ -n "$state_dir" ] && [ -n "$session_id" ] || { echo "(no session selected)"; exit 0; }
[ -f "$snapshot" ] || { echo "(no session snapshot available)"; exit 0; }
[[ "$session_id" =~ ^ses_[A-Za-z0-9]+$ ]] || { echo "(no transcript for this row)"; exit 0; }
"$JQ_BIN" -se --arg sid "$session_id" 'any(.sessionId == $sid)' "$snapshot" >/dev/null 2>&1 \
  || { echo "(selected session is no longer in this snapshot)"; exit 0; }

OPENCODE_BIN=${SESH_OPENCODE:-opencode}
DB_PATH=${SESH_DB:-"${XDG_DATA_HOME:-$HOME/.local/share}/opencode/opencode.db"}
if [ -z "${SESH_DB:-}" ] && [ ! -f "$DB_PATH" ] && command -v "$OPENCODE_BIN" >/dev/null 2>&1; then
  DB_PATH=$("$OPENCODE_BIN" debug paths 2>/dev/null | awk '$1 == "db" { sub(/^db[ \t]+/, ""); print; exit }' || true)
fi
[ -f "$DB_PATH" ] || { echo "(opencode database is unavailable)"; exit 0; }

SQLITE_BIN=${SESH_SQLITE:-}
if [ -z "$SQLITE_BIN" ] && command -v sqlite3 >/dev/null 2>&1; then SQLITE_BIN=sqlite3; fi
[ -n "$SQLITE_BIN" ] || { echo "(sqlite3 is required for previews)"; exit 0; }
needle=''
[ -z "$query" ] || needle=$("$SCRIPT_DIR/sesh-list.sh" --search-text --state-dir "$state_dir" --query "$query" 2>/dev/null) || needle=''
# A match can be anywhere in the transcript, so only plain previews are capped.
limit_sql='LIMIT 200'
[ -z "$needle" ] || limit_sql=''
# Newer databases keep assistant content in session_part, older ones inline.
PARTS_SQL=''
has_parts=$("$SQLITE_BIN" -readonly "$DB_PATH" "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'session_part';" 2>/dev/null) \
  || { echo "(opencode database is unavailable)"; exit 0; }
[ "$has_parts" = 0 ] || PARTS_SQL="UNION ALL SELECT json_object('role', m.type), p.data, m.seq, p.ordinal FROM session_part p JOIN session_message m ON m.id = p.message_id WHERE p.session_id = '$session_id' AND p.type = 'text' AND m.type = 'assistant'"
SQL="SELECT json_object('role', type) AS msg, json_object('type', 'text', 'text', json_extract(data, '\$.text')) AS part, seq, -1 AS ordinal FROM session_message WHERE session_id = '$session_id' AND type = 'user' AND json_type(data, '\$.text') = 'text'
UNION ALL SELECT json_object('role', m.type) AS msg, c.value AS part, m.seq, CAST(c.key AS INTEGER) AS ordinal FROM session_message m, json_each(m.data, '\$.content') c WHERE m.session_id = '$session_id' AND m.type = 'assistant' AND json_extract(c.value, '\$.type') = 'text' $PARTS_SQL ORDER BY seq DESC, ordinal DESC $limit_sql;"
rows=$("$SQLITE_BIN" -json -readonly "$DB_PATH" "$SQL" 2>/dev/null) || rows=''
[ -n "$rows" ] || { echo "(no displayable transcript messages)"; exit 0; }

# Text parts only, newest first, with role headers. The 120-block cap is applied
# inside jq so nothing closes the pipe early (a `head` here would trip pipefail
# with SIGPIPE and blank the preview). Control bytes are stripped with tr
# (byte-safe for UTF-8: only 0x00-0x1F and 0x7F are removed).
rendered=$(printf '%s' "$rows" | "$JQ_BIN" -r --arg needle "$needle" '
  def hits: $needle != "" and (.text | ascii_downcase | contains($needle));
  # Start at most three lines before the last match, at a line or word break,
  # reopening a code block the cut would otherwise leave unbalanced.
  def from_match:
    . as $text
    | (ascii_downcase | split($needle) | .[:-1] | join($needle) | length) as $at
    | if $at <= 300 and ($text[:$at] | split("\n") | length) <= 4 then . else
        ($text[:$at][-160:] | split("\n")
          | if length > 1 then .[1:][-4:] | join("\n")
            else .[0] | split(" ") | if length > 1 then .[1:] else . end | join(" ") end) as $lead
        | [$text[:$at - ($lead | length)] | split("\n")[] | select(test("^ {0,3}~~~|^ {0,3}`{3}"))] as $fences
        | "…\n\n" + (if ($fences | length) % 2 == 1 then $fences[-1] + "\n" else "" end) + $lead + $text[$at:]
      end;
  (if type == "array" then . else [] end)
  | map(
      .seq as $seq
      | ((.msg | try fromjson catch {}) | .role? // "") as $role
      | (.part | try fromjson catch {}) as $p
      | select(($p.type? // "") == "text")
      | ($p.text? // "") | select(type == "string" and length > 0)
      | {seq: $seq, text: ., role: (if $role == "user" then "# You" elif $role == "assistant" then "# Opencode" else "# Message" end)}
    )
  | . as $all
  | (first(range(length) | select($all[.] | hits)) // null) as $start
  | (if $start == null then .
     else ([.[] | select(hits) | .seq] | unique | length) as $n
       | .[$start].role |= (if $n == 1 then "1 matching message" else "Newest of \($n) matching messages" end) + "\n\n" + .
       | .[$start].text |= from_match
       | .[$start:] end)
  | .[0:120][]
  | .role + "\n\n" + .text
' 2>/dev/null | tr -d '\000-\010\013\014\016-\037\177') || rendered=''
[ -n "$rendered" ] || { echo "(no displayable transcript messages)"; exit 0; }

resolve_glow() {
  local configured=${SESH_GLOW:-} candidate
  if [ -n "$configured" ]; then
    case "$configured" in /*) [ -x "$configured" ] && printf '%s\n' "$configured" ;; esac
    return 0
  fi
  candidate=$(command -v glow 2>/dev/null || true)
  case "$candidate" in /*) [ -x "$candidate" ] && printf '%s\n' "$candidate" ;; esac
  return 0
}
GLOW_BIN="$(resolve_glow)"
# Reverse video survives the renderer's colours; escape sequences are consumed
# first so a search never matches inside one. Matches that the renderer wrapped
# onto two lines stay plain.
highlight() {
  "$JQ_BIN" -Rr --arg needle "$needle" '
    ($needle | [splits("\\s+") | select(. != "") | gsub("(?<c>[\\[\\]\\\\.^$*+?(){}|])"; "\\\(.c)")] | join("(?:\\s|\u001b\\[[0-9;]*m)+")) as $re
    | if $re == "" then . else gsub("(?<e>\u001b\\[[0-9;]*m|\u001b\\][^\u0007\u001b]*(?:\u0007|\u001b\\\\))|(?<m>\($re))";
        if .e then .e else "\u001b[7m" + (.m | gsub("(?<c>\u001b\\[[0-9;]*m)"; .c + "\u001b[7m")) + "\u001b[27m" end; "i") end'
}
if [ -n "$GLOW_BIN" ] && [ -f "$SCRIPT_DIR/../themes/glow-dark-clean.json" ]; then
  glow_rendered=$(printf '%s\n' "$rendered" | "$GLOW_BIN" -s "$SCRIPT_DIR/../themes/glow-dark-clean.json" -w "${FZF_PREVIEW_COLUMNS:-80}" - 2>/dev/null) && rendered=$glow_rendered
fi
if [ -n "$needle" ]; then
  highlighted=$(printf '%s\n' "$rendered" | highlight 2>/dev/null) && rendered=$highlighted
fi
printf '%s\n' "$rendered"
