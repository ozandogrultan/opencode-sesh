#!/usr/bin/env bash
# List sessions waiting on the user: unanswered agent questions and runs
# stuck with a tool still marked running. Server-independent: it reads the
# opencode SQLite store directly, so it sees every session — not just ones
# owned by a running TUI server, whose in-memory permission/question state
# is invisible cross-project.
#
# A session waits when it is not archived, is not a child (subagent) session,
# and either
#   - has a `question` tool part still pending or running with no later user
#     message in the same session (awaiting an answer; a dismissed question
#     that errored is not waiting), or
#   - has a `tool` part still marked `running` older than STUCK_AFTER_MS with
#     no message activity in the session or its direct children since then
#     (a long-running subagent/shell tool with recent activity is not stuck;
#     V2 resumes interrupted runs server-side, so `running` with no activity
#     means orphaned or awaiting approval).
# Only a turn in flight can be waiting (time_suspended is set while a turn
# runs), so message payloads are scanned only for those candidate sessions;
# databases without the in-flight columns scan every assistant message.
#
# Usage: sesh-waiting.sh [--json] [--session ID]
#   --session ID restricts the scan to one session (internal; prune revalidation)
#   default prints a human table; --json prints [{id,reason,title,directory,updated}]
# Keep NEEDS_INPUT_SQL in sync with the TUI sidebar copy in tui-plugins/sesh-panel/tui.tsx.
set -euo pipefail

OPENCODE_BIN=${SESH_OPENCODE:-opencode}
JSON=0
SESSION=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --json) JSON=1 ;;
    --session)
      SESSION=${2:-}
      [[ "$SESSION" =~ ^ses_[A-Za-z0-9]+$ ]] || { echo 'sesh: invalid session id' >&2; exit 2; }
      shift ;;
    --help) echo "usage: ${0##*/} [--json] [--session ID]"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

resolve_db() {
  if [ -n "${SESH_DB:-}" ]; then printf '%s\n' "$SESH_DB"; return 0; fi
  local default="${XDG_DATA_HOME:-$HOME/.local/share}/opencode/opencode.db" from_cli=''
  if [ -f "$default" ]; then printf '%s\n' "$default"; return 0; fi
  if command -v "$OPENCODE_BIN" >/dev/null 2>&1; then
    from_cli=$("$OPENCODE_BIN" debug paths 2>/dev/null | awk '$1 == "db" { sub(/^db[ \t]+/, ""); print; exit }' || true)
  fi
  if [ -n "$from_cli" ] && [ -f "$from_cli" ]; then printf '%s\n' "$from_cli"; return 0; fi
  return 1
}

SQLITE_BIN=''
if [ -n "${SESH_SQLITE:-}" ]; then
  SQLITE_BIN=$SESH_SQLITE
elif command -v sqlite3 >/dev/null 2>&1; then
  SQLITE_BIN=sqlite3
fi

DB_PATH=$(resolve_db) || { echo 'sesh: session database unavailable' >&2; exit 1; }
[ -f "$DB_PATH" ] || { echo 'sesh: session database unavailable' >&2; exit 1; }

NOW_MS=$(python3 -c 'import time; print(int(time.time() * 1000))' 2>/dev/null || date +%s000)
STUCK_BEFORE=$((NOW_MS - 600000))

# NEEDS_INPUT_SQL (shared heuristic — keep in sync with tui-plugins/sesh-panel/tui.tsx).
CANDIDATES=''
PREFILTER=''
SESSION_FILTER=''
[ -z "$SESSION" ] || SESSION_FILTER="AND s.id = '$SESSION'"
HAS_COLUMNS=0
HAS_PARTS=0
if [ -n "$SQLITE_BIN" ]; then
  HAS_COLUMNS=$("$SQLITE_BIN" -readonly "$DB_PATH" "SELECT count(*) = 3 FROM pragma_table_info('session_v2') WHERE name IN ('time_busy', 'time_idle', 'time_suspended');" 2>/dev/null || echo 0)
  # Fail rather than guess: prune treats an empty result as nothing waiting.
  HAS_PARTS=$("$SQLITE_BIN" -readonly "$DB_PATH" "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'session_part';") \
    || { echo 'sesh: could not read the session database' >&2; exit 1; }
fi
if [ "$HAS_COLUMNS" = 1 ]; then
  CANDIDATES="cand AS (
  SELECT id FROM session_v2
  WHERE time_suspended IS NOT NULL AND COALESCE(parent_id, '') = '' AND COALESCE(time_archived, 0) = 0
    AND time_busy > COALESCE(time_idle, 0)${SESSION:+ AND id = '$SESSION'}
), "
  PREFILTER="AND m.session_id IN (SELECT id FROM cand)"
elif [ -n "$SESSION" ]; then
  PREFILTER="AND m.session_id = '$SESSION'"
fi

# Newer databases keep tool parts in session_part, older ones inline.
PARTS_LIVE=''
if [ "$HAS_PARTS" != 0 ]; then
  PARTS_LIVE="UNION ALL
  SELECT m.session_id, m.seq,
    json_extract(p.data, '\$.name'),
    json_extract(p.data, '\$.state.status'),
    COALESCE(json_extract(p.data, '\$.time.created'), p.time_created)
  FROM session_message m JOIN session_part p ON p.message_id = m.id
  WHERE m.type = 'assistant' AND p.type = 'tool'
    AND CASE WHEN json_valid(p.data) THEN json_extract(p.data, '\$.state.status') END IN ('pending', 'running')
    $PREFILTER"
fi

read -r -d '' QUERY <<SQL || true
WITH ${CANDIDATES}live AS (
  SELECT m.session_id AS session_id, m.seq AS seq,
    json_extract(c.value, '\$.name') AS name,
    json_extract(c.value, '\$.state.status') AS status,
    COALESCE(json_extract(c.value, '\$.time.created'), m.time_created) AS created
  FROM session_message m, json_each(m.data, '\$.content') c
  WHERE m.type = 'assistant'
    AND (m.data LIKE '%"status":"running"%' OR m.data LIKE '%"status":"pending"%')
    AND json_extract(c.value, '\$.type') = 'tool'
    AND json_extract(c.value, '\$.state.status') IN ('pending', 'running')
    $PREFILTER
  $PARTS_LIVE
)
SELECT s.id AS id, s.directory AS directory, s.title AS title, s.time_updated AS updated,
  CASE WHEN EXISTS (
    SELECT 1 FROM live
    WHERE live.session_id = s.id AND live.name = 'question'
      AND NOT EXISTS (
        SELECT 1 FROM session_message u
        WHERE u.session_id = live.session_id AND u.type = 'user' AND u.seq > live.seq)
  ) THEN 'question' ELSE 'stuck' END AS reason
FROM session_v2 s
WHERE COALESCE(s.time_archived, 0) = 0
  $SESSION_FILTER
  AND COALESCE(s.parent_id, '') = ''
  AND (EXISTS (
    SELECT 1 FROM live
    WHERE live.session_id = s.id AND live.name = 'question'
      AND NOT EXISTS (
        SELECT 1 FROM session_message u
        WHERE u.session_id = live.session_id AND u.type = 'user' AND u.seq > live.seq)
  ) OR (EXISTS (
    SELECT 1 FROM live
    WHERE live.session_id = s.id AND live.status = 'running' AND live.created < $STUCK_BEFORE)
    AND NOT EXISTS (
      SELECT 1 FROM session_message r JOIN session_v2 f ON f.id = r.session_id
      WHERE (f.id = s.id OR f.parent_id = s.id) AND r.time_updated >= $STUCK_BEFORE)))
ORDER BY s.time_updated DESC;
SQL

[ -n "$SQLITE_BIN" ] || { echo 'sesh: sqlite3 is required' >&2; exit 1; }
ROWS=$("$SQLITE_BIN" -json -readonly "$DB_PATH" "$QUERY")

# sqlite3 -json prints nothing (not []) when no rows match.
[ -n "$ROWS" ] || ROWS='[]'

if [ "$JSON" = 1 ]; then
  printf '%s\n' "$ROWS"
  exit 0
fi

JQ_BIN=${SESH_JQ:-$(command -v jq || true)}
[ -n "$JQ_BIN" ] || { echo 'sesh: jq is required for the table view (or use --json)' >&2; exit 1; }
COUNT=$(printf '%s' "$ROWS" | "$JQ_BIN" -r 'length')
if [ "$COUNT" = 0 ]; then
  echo 'No sessions are waiting on you.'
  exit 0
fi
printf '%s' "$ROWS" | "$JQ_BIN" -r --argjson now "$NOW_MS" '
  def ago(ms): ((($now - ms) / 1000) | floor) as $s
    | if $s < 60 then "now"
      elif $s < 3600 then "\($s / 60 | floor)m"
      elif $s < 86400 then "\($s / 3600 | floor)h"
      else "\($s / 86400 | floor)d" end;
  def reason(t): if t == "question" then "awaiting answer" else "run stuck" end;
  .[] | "\(.id)\t\(reason(.reason))\t\(.title // "untitled")\t\(.directory)\t\(ago(.updated)) ago"
' | while IFS=$'\t' read -r id reason title dir age; do
  printf '%s  \033[33m%s\033[0m  %s  \033[90m%s · %s\033[0m\n' "$id" "$reason" "$title" "$dir" "$age"
done
