#!/usr/bin/env bash
# Delete stale sessions: not updated within
# the threshold, never pinned, never waiting on the user, never already
# archived, never a child (subagent) session.
#
# Usage: sesh-prune.sh [--older-than 30d] [--dry-run] [--yes]
#   --older-than Nd|Nh|Nw (bare N means days; default 30d)
#   --dry-run lists candidates and changes nothing
#   without --dry-run, a TTY run confirms first; a non-TTY run needs --yes
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OPENCODE_BIN=${SESH_OPENCODE:-opencode}

older_than=30d
dry_run=0
assume_yes=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --older-than) older_than=${2:-}; shift ;;
    --older-than=*) older_than=${1#--older-than=} ;;
    --dry-run) dry_run=1 ;;
    --yes|-y) assume_yes=1 ;;
    --help) echo "usage: ${0##*/} [--older-than 30d] [--dry-run] [--yes]"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

if [[ "$older_than" =~ ^([0-9]+)([dhw])?$ ]]; then
  amount=$((10#${BASH_REMATCH[1]}))
  unit=${BASH_REMATCH[2]:-d}
  [ "$amount" -gt 0 ] || { echo "--older-than must be positive" >&2; exit 2; }
else
  echo "--older-than takes Nd, Nh or Nw (bare N means days)" >&2
  exit 2
fi
case "$unit" in
  h) threshold_ms=$((amount * 3600000)) ;;
  d) threshold_ms=$((amount * 86400000)) ;;
  w) threshold_ms=$((amount * 604800000)) ;;
esac
NOW_MS=$(python3 -c 'import time; print(int(time.time() * 1000))' 2>/dev/null || echo "$(( $(date +%s) * 1000 ))")
CUTOFF=$((NOW_MS - threshold_ms))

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

[ -n "$SQLITE_BIN" ] || { echo 'sesh: sqlite3 is required' >&2; exit 1; }
query() { "$SQLITE_BIN" -json -readonly "$DB_PATH" "$1"; }

JQ_BIN=${SESH_JQ:-$(command -v jq || true)}
[ -n "$JQ_BIN" ] || { echo 'sesh: jq is required' >&2; exit 1; }

# A stale session row can hide recent work: skip sessions with a recent own
# message, or a direct child session updated (or with a message) since the cutoff.
# Each message lookup uses the (session_id, seq) index; children are scanned once.
CANDIDATES=$(query "WITH recent_parents AS (
  SELECT DISTINCT c.parent_id AS id FROM session_v2 c
  WHERE COALESCE(c.parent_id, '') <> ''
    AND (c.time_updated >= $CUTOFF
      OR EXISTS (SELECT 1 FROM session_message cm WHERE cm.session_id = c.id AND cm.time_updated >= $CUTOFF))
)
SELECT s.id AS id, s.directory AS directory, s.title AS title, s.time_updated AS updated
FROM session_v2 s
WHERE s.time_updated < $CUTOFF AND COALESCE(s.time_archived, 0) = 0 AND COALESCE(s.parent_id, '') = ''
  AND NOT EXISTS (SELECT 1 FROM session_message m WHERE m.session_id = s.id AND m.time_updated >= $CUTOFF)
  AND s.id NOT IN (SELECT id FROM recent_parents)
ORDER BY s.time_updated ASC;")
# sqlite3 -json prints nothing (not []) when no rows match.
[ -n "$CANDIDATES" ] || CANDIDATES='[]'
PINS=$("$SCRIPT_DIR/sesh-pins.sh" read) || { echo 'sesh: refusing prune: pins protection unavailable' >&2; exit 1; }
WAITING_IDS=$(bash "$SCRIPT_DIR/sesh-waiting.sh" --json | "$JQ_BIN" -er '
  if type == "array" and all(.[]; (.id | type) == "string")
  then map(.id) | join("\n") else error("invalid waiting sessions") end
') || { echo 'sesh: refusing prune: waiting-session protection unavailable' >&2; exit 1; }
[ -n "$WAITING_IDS" ] || WAITING_IDS='__none__'

ELIGIBLE=$(printf '%s' "$CANDIDATES" | "$JQ_BIN" -c --slurpfile _pins <(printf '%s' "$PINS") --arg waiting "$WAITING_IDS" '
  ($waiting | split("\n") | map(select(. != "" and . != "__none__"))) as $waiting_ids
  | [ .[]
      | .id as $id
      | .directory as $dir
      | select($id | test("^ses_[A-Za-z0-9]+$"))
      | select(([$_pins[0].sessions[]] | index($id) | not))
      | select(([$_pins[0].directories[]] | index($dir) | not))
      | select(($waiting_ids | index($id) | not))
    ]
')
COUNT=$(printf '%s' "$ELIGIBLE" | "$JQ_BIN" -r 'length')
VERB=Delete

if [ "$COUNT" = 0 ]; then
  echo "Nothing to prune older than $older_than."
  exit 0
fi

printf '%s' "$ELIGIBLE" | "$JQ_BIN" -r --argjson now "$NOW_MS" '
  def ago(ms): ((($now - ms) / 1000) | floor) as $s
    | if $s < 3600 then "\($s / 60 | floor)m"
      elif $s < 86400 then "\($s / 3600 | floor)h"
      else "\($s / 86400 | floor)d" end;
  .[] | "\(.id)\t\(.title // "untitled")\t\(ago(.updated)) ago"
' | while IFS=$'\t' read -r id title age; do
  printf '%s  %s  \033[90m%s\033[0m\n' "$id" "$title" "$age"
done

if [ "$dry_run" = 1 ]; then
  printf '%s %s session(s) older than %s (--dry-run: nothing changed).\n' "$VERB" "$COUNT" "$older_than" >&2
  exit 0
fi

if [ "$assume_yes" = 0 ]; then
  if [ -t 0 ]; then
    printf '%s' "$VERB $COUNT session(s) older than $older_than? [y/N] "
    reply=''
    IFS= read -r -n 1 reply || reply=''
    printf '\n'
    case "$reply" in
      y|Y) ;;
      *) echo 'Cancelled; nothing was changed.'; exit 0 ;;
    esac
  else
    echo "Refusing to prune $COUNT session(s): pass --yes when stdin is not a terminal." >&2
    exit 2
  fi
fi

command -v "$OPENCODE_BIN" >/dev/null 2>&1 || { echo 'sesh: opencode executable is unavailable for deletes.' >&2; exit 1; }

# Recheck each confirmed id just before deletion. A failed check aborts the batch.
still_eligible() {
  local id=$1 expected=$2 row fresh_pins
  fresh_pins=$("$SCRIPT_DIR/sesh-pins.sh" read 2>/dev/null) || { echo 'pins unavailable'; return 1; }
  row=$(query "SELECT directory, time_updated AS updated, COALESCE(time_archived, 0) AS archived, COALESCE(parent_id, '') AS parent,
    (EXISTS (SELECT 1 FROM session_message m WHERE m.session_id = '$id' AND m.time_updated >= $CUTOFF)
      OR EXISTS (SELECT 1 FROM session_v2 c WHERE c.parent_id = '$id' AND (c.time_updated >= $CUTOFF
        OR EXISTS (SELECT 1 FROM session_message cm WHERE cm.session_id = c.id AND cm.time_updated >= $CUTOFF)))) AS active
    FROM session_v2 WHERE id = '$id';" 2>/dev/null) || { echo 'could not re-read'; return 1; }
  [ -n "$row" ] || { echo 'no longer present'; return; }
  local reason waiting
  reason=$(printf '%s' "$row" | "$JQ_BIN" -r --argjson exp "$expected" --argjson cutoff "$CUTOFF" \
    --arg id "$id" --slurpfile pins <(printf '%s' "$fresh_pins") '
    .[0] as $r
    | if $r.updated != $exp or $r.updated >= $cutoff then "updated since scan"
      elif $r.archived != 0 then "archived since scan"
      elif $r.parent != "" then "has a parent"
      elif $r.active != 0 then "recent activity since scan"
      elif ([$pins[0].sessions[]] | index($id)) != null then "pinned since scan"
      elif ([$pins[0].directories[]] | index($r.directory)) != null then "directory pinned since scan"
      else empty end' 2>/dev/null) || { echo 'could not validate'; return 1; }
  [ -z "$reason" ] || { echo "$reason"; return; }
  waiting=$(bash "$SCRIPT_DIR/sesh-waiting.sh" --json --session "$id" 2>/dev/null | "$JQ_BIN" -er '
    if type == "array" and all(.[]; (.id | type) == "string") then length else error("invalid") end' 2>/dev/null) \
    || { echo 'could not check waiting state'; return 1; }
  [ "$waiting" = 0 ] || echo 'waiting on you'
}

failed=0
done_count=0
skipped=0
while IFS=$'\t' read -r id expected; do
  [[ "$id" =~ ^ses_[A-Za-z0-9]+$ ]] || { echo "Refusing: unexpected session id shape; deleted $done_count session(s) before stopping." >&2; exit 1; }
  [[ "$expected" =~ ^[0-9]+$ ]] || { echo "Refusing: unexpected timestamp shape; deleted $done_count session(s) before stopping." >&2; exit 1; }
  if ! reason=$(still_eligible "$id" "$expected"); then
    echo "Refusing to continue prune at $id: $reason; deleted $done_count session(s) before stopping." >&2
    exit 1
  fi
  if [ -n "$reason" ]; then
    echo "Skipped $id: $reason." >&2
    skipped=$((skipped + 1))
    continue
  fi
  if "$OPENCODE_BIN" session delete "$id" </dev/null >/dev/null 2>&1; then
    done_count=$((done_count + 1))
  else
    echo "Could not delete $id." >&2
    failed=$((failed + 1))
  fi
done < <(printf '%s' "$ELIGIBLE" | "$JQ_BIN" -r '.[] | "\(.id)\t\(.updated)"')
echo "Deleted $done_count session(s) older than $older_than."
[ "$skipped" = 0 ] || echo "Skipped $skipped session(s) that changed since the scan." >&2
[ "$failed" = 0 ] || exit 1
