#!/usr/bin/env bash
# Build and render a picker-local opencode session snapshot.
# Source of truth is the opencode SQLite database: no transcript files to
# walk, no live-agent poller to consult. Only --refresh publishes
# snapshot.jsonl; readers only render it.
# TSV: agentId, sessionId, liveState, display, cwd, trackingId.
# Every row, including headers/notices, requires a unique nonempty trackingId.
set -euo pipefail
umask 077

LIMIT=0
LIMIT_SET=0
SCOPE_SET=0
REFRESH=0
REFRESH_ONLY=0
HEADER=0
SEARCH_TEXT=0
MATCHES=0
WAIT_LOCK=0
TOGGLE_SCOPE=0
INCLUDE_ARCHIVED=0
ARCHIVED_SET=0
STATE_DIR=''
QUERY=''
SELECTED_ID=''
SCOPE_CWD=''
usage() { echo "usage: ${0##*/} [--refresh [--refresh-only]] [--header] [--search-text] [--matches] [--wait-lock SECONDS] --state-dir DIR [--cwd] [--limit N] [--archived] [--toggle-scope] [--query TEXT]" >&2; }
while [ "$#" -gt 0 ]; do
  case "$1" in
    --wait-lock|--state-dir|--limit|--query|--selected-id)
      [ "$#" -ge 2 ] || { echo "$1 requires an argument" >&2; exit 2; } ;;
  esac
  case "$1" in
    --refresh) REFRESH=1 ;;
    --refresh-only) REFRESH=1; REFRESH_ONLY=1 ;;
    --header) HEADER=1 ;;
    --search-text) SEARCH_TEXT=1 ;;
    --matches) MATCHES=1 ;;
    --wait-lock) WAIT_LOCK=${2:-}; shift ;;
    --state-dir) STATE_DIR=${2:-}; shift ;;
    --cwd) SCOPE_CWD=$PWD; SCOPE_SET=1 ;;
    --limit) LIMIT=${2:-}; LIMIT_SET=1; shift ;;
    --archived) INCLUDE_ARCHIVED=1; ARCHIVED_SET=1 ;;
    --toggle-scope) TOGGLE_SCOPE=1 ;;
    --query) QUERY=${2:-}; shift ;;
    --selected-id) SELECTED_ID=${2:-}; shift ;;
    --help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage; exit 2 ;;
  esac
  shift
done
case "$LIMIT" in ''|*[!0-9]*) echo "--limit must be a non-negative integer" >&2; exit 2;; esac
case "$WAIT_LOCK" in ''|*[!0-9]*) echo "--wait-lock must be a non-negative integer" >&2; exit 2;; esac
[ -n "$STATE_DIR" ] || { usage; exit 2; }

SNAPSHOT="$STATE_DIR/snapshot.jsonl"
STATUS="$STATE_DIR/status"
LOCK="$STATE_DIR/refresh.lock"
SETTINGS="$STATE_DIR/settings.json"
JQ_BIN=${SESH_JQ:-jq}
OPENCODE_BIN=${SESH_OPENCODE:-opencode}
CACHE_DIR=${SESH_CACHE_DIR:-"${XDG_CACHE_HOME:-"$HOME/.cache"}/sesh"}
EXTRACTIONS="$CACHE_DIR/extractions"

# Search grammar, kept in lockstep with parseSearchQuery in the TUI panel
# (tests/tui.mjs runs both). Quotes are removed only when they wrap a filter
# value or the entire free text; an unclosed quote makes the rest literal.
# Invalid filters stay literal. Whitespace is ASCII-only so both engines agree.
read -r -d '' QUERY_JQ <<'JQ' || true
def ws: " \t\n\r\f\u000b";
def quoted_re: "\"(?:[^\"\\\\]|\\\\[\\s\\S])*\"";
def closed_re: "(?:" + quoted_re + "|[^\"" + ws + "])+";
def unquote:
  if test("\\A" + quoted_re + "\\z") then .[1:-1] | gsub("\\\\(?<c>[\"\\\\])"; .c) else . end;
def query_tokens:
  [scan(closed_re + "(?=[" + ws + "]|\\z)|[^" + ws + "][\\s\\S]*")];
def parse_date_cutoff($now_ms):
  ascii_downcase as $v
  | if ($v | test("\\A(?:19[7-9][0-9]|[2-9][0-9]{3})-[0-9]{2}-[0-9]{2}\\z")) then
      (try (($v + "T00:00:00Z") | fromdateiso8601 | floor) catch null) as $secs
      | if $secs != null and ($secs | strftime("%Y-%m-%d")) == $v then $secs * 1000 else null end
    elif ($v | test("\\A[0-9]+[mhdw]\\z")) then
      ($v[:-1] | tonumber) as $n
      | {m: 60000, h: 3600000, d: 86400000, w: 604800000}[$v[-1:]] as $unit
      | if $n > 999999999 then null else $now_ms - $n * $unit end
    else null end;
def parse_filter_token($now_ms):
  . as $token
  | {kind: "text", value: $token} as $text
  | if ($token | test("\\A[A-Za-z]+:") and test("\\A" + closed_re + "\\z")) then
      ($token | index(":")) as $at
      | ($token[:$at] | ascii_downcase) as $k
      | ($token[$at + 1:] | unquote | ascii_downcase) as $v
      | if ($k == "dir" or $k == "title") and ($v | test("[^" + ws + "]")) then {kind: $k, value: $v}
        elif $k == "is" and $v == "pinned" then {kind: "pinned"}
        elif $k == "after" or $k == "before" then
          ($v | parse_date_cutoff($now_ms)) as $cutoff
          | if $cutoff != null then {kind: $k, cutoff: $cutoff} else $text end
        else $text end
    else $text end;
def has_filters:
  (.dirs | length) > 0 or (.titles | length) > 0 or .pinned or (.afters | length) > 0 or (.befores | length) > 0;
def parse_query($now_ms):
  (capture("\\A[" + ws + "]*(?<q>[^" + ws + "](?:[\\s\\S]*[^" + ws + "])?)").q // "") as $raw
  | reduce ($raw | query_tokens[]) as $token (
    {free: [], dirs: [], titles: [], pinned: false, afters: [], befores: []};
    ($token | parse_filter_token($now_ms)) as $f
    | if $f.kind == "dir" then .dirs += [$f.value]
      elif $f.kind == "title" then .titles += [$f.value]
      elif $f.kind == "pinned" then .pinned = true
      elif $f.kind == "after" then .afters += [$f.cutoff]
      elif $f.kind == "before" then .befores += [$f.cutoff]
      else .free += [$f.value] end
  )
  | .free = ((if (.free | length) == 1 then (.free[0] | unquote)
      elif has_filters then (.free | join(" "))
      else $raw end) | ascii_downcase);
def query_active:
  .free != "" or has_filters;
# "~" and "~/..." also match from the start of the home directory.
def dir_matches($pattern; $home):
  ascii_downcase as $dir
  | if ($dir | contains($pattern)) then true
    elif ($pattern | startswith("~") | not) then false
    else ($home | ascii_downcase | sub("/+\\z"; "")) as $h
    | ($h != "" and (($pattern == "~" and $dir == $h)
      or (($pattern == "~" or ($pattern | startswith("~/")))
        and ($dir | startswith($h + (if $pattern == "~" then "/" else $pattern[1:] end))))))
    end;
def matches_parsed($f; $pins; $home):
  . as $s
  | (($s.updatedEpoch // 0) * 1000) as $updated
  | ($f.free == "" or (($s.searchText // "") | contains($f.free)))
    and (reduce $f.dirs[] as $d (true; . and (($s.cwd // "") | dir_matches($d; $home))))
    and (reduce $f.titles[] as $t (true; . and (($s.title // "") | ascii_downcase | contains($t))))
    and (($f.pinned | not) or (($pins.sessions | index($s.sessionId)) != null))
    and (reduce $f.afters[] as $c (true; . and $updated >= $c))
    and (reduce $f.befores[] as $c (true; . and $updated < $c));
JQ


# The picker shows ALL sessions across every directory by default; --cwd (or
# the Ctrl-G toggle) narrows to one. Scope and limit apply at assembly time,
# so metadata always covers the whole database and cache pruning is safe.
SCOPE_CWD_SETTING=''
if [ -f "$SETTINGS" ]; then
  "$JQ_BIN" -e '
    type == "object" and (.scope | type) == "string"
    and (.limit | type) == "number" and .limit >= 0 and .limit == (.limit | floor)
    and ((.archived // 0) == 0 or .archived == 1)
    and ((.cwd // "") | type) == "string"
  ' "$SETTINGS" >/dev/null 2>&1 || { echo 'sesh: invalid settings' >&2; exit 2; }
  # A render only needs the snapshot; avoid four extra jq calls per keystroke.
  if [ "$REFRESH" = 1 ] || [ "$TOGGLE_SCOPE" = 1 ] || [ "$HEADER" = 1 ]; then
    [ "$LIMIT_SET" = 1 ] || LIMIT=$("$JQ_BIN" -r '.limit' "$SETTINGS")
    [ "$SCOPE_SET" = 1 ] || SCOPE_CWD=$("$JQ_BIN" -r '.scope' "$SETTINGS")
    [ "$ARCHIVED_SET" = 1 ] || INCLUDE_ARCHIVED=$("$JQ_BIN" -r '.archived // 0' "$SETTINGS" 2>/dev/null || printf '0')
    SCOPE_CWD_SETTING=$("$JQ_BIN" -r '.cwd // ""' "$SETTINGS" 2>/dev/null || true)
  fi
fi
[ "$SCOPE_SET" = 1 ] || [ -n "$SCOPE_CWD_SETTING" ] || SCOPE_CWD_SETTING=$PWD
# An explicit --cwd both scopes and remembers the directory, so a later
# scope toggle can return to it. A toggle back to global leaves it intact.
if [ "$SCOPE_SET" = 1 ] && [ -n "$SCOPE_CWD" ] && [ "$TOGGLE_SCOPE" = 0 ]; then SCOPE_CWD_SETTING=$SCOPE_CWD; fi

if [ "$TOGGLE_SCOPE" = 1 ]; then
  if [ -n "$SCOPE_CWD" ]; then SCOPE_CWD=''; else SCOPE_CWD=$SCOPE_CWD_SETTING; fi
  SCOPE_SET=1
fi

GREEN=$'\033[32m'; CYAN=$'\033[36m'; GRAY=$'\033[90m'; MAGENTA=$'\033[35m'; RED=$'\033[31m'; BOLD=$'\033[1m'; YELLOW=$'\033[33m'; RESET=$'\033[0m'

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

db_json() { "$SQLITE_BIN" -json -readonly "$DB_PATH" "$1"; }

valid_session_id() { [[ "$1" =~ ^ses_[A-Za-z0-9]+$ ]]; }

atomic_text() {
  local dest=$1 contents=$2 tmp
  tmp=$(mktemp "$STATE_DIR/.tmp.XXXXXX") || return 1
  printf '%s\n' "$contents" > "$tmp"
  mv -f "$tmp" "$dest"
}
set_status() { atomic_text "$STATUS" "$1"; }

# One-line fzf --header: the effective scope, how many sessions the snapshot
# holds and whether it is fresh. Reads published state only, so it stays cheap
# enough to run on fzf's 3s poll without touching the database.
header() {
  local state='' count=0 scope='all dirs' line=''
  [ -f "$STATUS" ] && state=$(cat "$STATUS" 2>/dev/null || true)
  if [ -f "$SNAPSHOT" ]; then
    count=$(wc -l < "$SNAPSHOT" 2>/dev/null || printf '0')
    count=${count//[!0-9]/}
    [ -n "$count" ] || count=0
  fi
  if [ -n "$SCOPE_CWD" ]; then
    case "$SCOPE_CWD" in
      "$HOME") scope='~' ;;
      "$HOME"/*) scope="~${SCOPE_CWD#"$HOME"}" ;;
      *) scope=$SCOPE_CWD ;;
    esac
  fi
  line="${CYAN}${scope}${RESET}  ${GRAY}·${RESET}  ${GRAY}${count} sessions${RESET}"
  [ "$INCLUDE_ARCHIVED" = 1 ] && line="${line}  ${GRAY}·${RESET}  ${YELLOW}archived shown${RESET}"
  [ -n "$state" ] && [ "$state" != fresh ] && line="${line}  ${GRAY}·${RESET}  ${YELLOW}${state}${RESET}"
  printf '%s' "$line"
}

render() {
  local state='' notice=''
  [ -f "$STATUS" ] && state=$(cat "$STATUS" 2>/dev/null || true)
  # A non-actionable selection (a directory header, a stale notice) leaves a
  # one-shot message here so the reopened picker explains itself instead of
  # repainting the same list as if the key had been ignored.
  if [ -f "$STATE_DIR/action-notice" ]; then
    notice=$(cat "$STATE_DIR/action-notice" 2>/dev/null || true)
    rm -f "$STATE_DIR/action-notice" 2>/dev/null || true
  fi
  if [ ! -f "$SNAPSHOT" ]; then
    [ -n "$notice" ] && printf '\t\tunknown\t%s%s%s\t\tnotice:action\n' "$YELLOW" "$notice" "$RESET"
    [ -n "$state" ] && [ "$state" != fresh ] && printf '\t\tunknown\t%s%s%s\t\tnotice:live-state\n' "$YELLOW" "$state" "$RESET"
    return 0
  fi
  {
    [ -n "$notice" ] && printf '\t\tunknown\t%s%s%s\t\tnotice:action\n' "$YELLOW" "$notice" "$RESET"
    [ -n "$state" ] && [ "$state" != fresh ] && printf '\t\tunknown\t%s%s%s\t\tnotice:live-state\n' "$YELLOW" "$state" "$RESET"
    # Buffer only rendered TSV so a failed prefilter cannot leak partial rows.
    local rows
    if [ -n "$QUERY" ] && command -v rg >/dev/null 2>&1 && rows=$(filter_snapshot | render_rows); then
      printf '%s\n' "$rows"
    else
      render_rows < "$SNAPSHOT"
    fi
  } || printf '\t\tunknown\t%sSnapshot rendering failed; retry refresh%s\t\tnotice:render-error\n' "$YELLOW" "$RESET"
}

# Match the JSON encoding used in searchText. Include the selected row even
# when filtered out so jq can distinguish it from a deleted session.
filter_snapshot() {
  local needle
  needle=$("$JQ_BIN" -nr --arg query "$QUERY" "${QUERY_JQ}"'
    ($query | parse_query((now * 1000 | floor))) as $f
    | if ($f.free | length) > 0 then ($f.free | tojson | .[1:-1]) else empty end') || return 1
  # Filter-only queries have no free-text prefilter; jq will narrow the snapshot.
  if [ -z "$needle" ]; then cat "$SNAPSHOT"; return 0; fi
  local patterns=(-e "$needle")
  if valid_session_id "$SELECTED_ID"; then
    patterns+=(-e "\"sessionId\":\"$SELECTED_ID\"")
  fi
  rg --no-config --color never -F "${patterns[@]}" -- "$SNAPSHOT" 2>/dev/null || [ "$?" = 1 ]
}

render_rows() {
    "$JQ_BIN" -sr --argjson pins "$("${BASH_SOURCE[0]%/*}/sesh-pins.sh" read)" --arg green "$GREEN" --arg cyan "$CYAN" --arg gray "$GRAY" --arg magenta "$MAGENTA" --arg red "$RED" --arg bold "$BOLD" --arg yellow "$YELLOW" --arg reset "$RESET" --arg query "$QUERY" --arg home "$HOME" --arg cwd "$PWD" --arg selected "$SELECTED_ID" "${QUERY_JQ}"'
      def ago($epoch):
        ((now - ($epoch | tonumber)) | floor) as $s
        | if $s < 60 then "now" elif $s < 3600 then "\($s / 60 | floor)m" elif $s < 86400 then "\($s / 3600 | floor)h" else "\($s / 86400 | floor)d" end;
      def homepath:
        . as $p | if $p == "" then "?" elif $p == $home then "~" elif ($home != "" and startswith($home + "/")) then "~" + .[($home|length):] else . end;
      # Non-actionable rows: an empty field 2 makes Enter/Ctrl-F/Ctrl-X no-ops,
      # and the unique id keeps fzf from falling back to a neighbouring session.
      def notice_row($msg; $id): (["", "", "unknown", ($yellow + $msg + $reset), "", $id] | @tsv);
      (now * 1000 | floor) as $now_ms
      | ($query | parse_query($now_ms)) as $f
      | ($f | query_active) as $active
      | ($f.free) as $q
      | # Preserve a vanished selection so the picker keeps its identity instead
      # of jumping to a different session; keep it until the user moves away.
      (if ($selected | test("^ses_[A-Za-z0-9]+$")) and (any(.sessionId == $selected) | not)
       then notice_row("Selected session is no longer available; choose another session"; $selected)
       else empty end),
      # An empty result set must say so: with the info line hidden and an empty
      # preview, a filtered-to-nothing list is otherwise an indistinguishable
      # blank screen.
      ([.[] | select(matches_parsed($f; $pins; $home))] as $matched
      | (if ($matched | length) == 0
         then notice_row(if ($active | not) then "No sessions in this store" else "No sessions match \"" + $query + "\"" end; "notice:no-match")
         else empty end),
        ($matched
       | group_by(.cwd)
       # Search relevance, not just recency: a title hit outranks a
       # transcript-only hit, and the current project rises while a query is
       # active. Both are query-gated so the idle list keeps pure pin+recency
       # ordering (the scope toggle, not this, is what narrows the list).
       | map({cwd: .[0].cwd, updated: (map(.updatedEpoch) | max),
              pinDirectory: (.[0].cwd as $dir | $pins.directories | index($dir) != null),
              pinSession: (any(.[]; .sessionId as $id | $pins.sessions | index($id) != null)),
              current: ($active and (.[0].cwd == $cwd)),
              titleHit: (($q != "") and any(.[]; (.title | ascii_downcase | contains($q)))),
              items: (sort_by([(.sessionId as $id | $pins.sessions | index($id) != null),
                               (if $q != "" then (.title | ascii_downcase | contains($q)) else false end),
                               .updatedEpoch]) | reverse)})
       | sort_by([.pinDirectory, .pinSession, .current, .titleHit, .updated]) | reverse
       | .[] as $g
       | (["", "", "unknown", ($magenta + (if $g.pinDirectory then "★ " else "" end) + ($g.cwd | homepath | gsub("[\u0000-\u001f\u007f-\u009f]";" ")) + $reset), $g.cwd, ("hdr:" + $g.cwd)] | @tsv),
        ($g.items | to_entries[] | .key as $i | .value as $s
         # Archived rows are opt-in and need to look like it; nothing else about
         # a row is knowable here (live agent state is not exposed by opencode).
         | (if $s.archived == 1 then $yellow else $gray end) as $c
         | ($gray + (if $i == (($g.items|length)-1) then "└" else "├" end) + $reset) as $branch
          | [$s.agentId, $s.sessionId, $s.liveState, ($branch + " " + $c + (if ($s.sessionId as $id | $pins.sessions | index($id)) != null then "★ " else "" end) + ($s.title | gsub("[\u0000-\u001f\u007f-\u009f]";" ")) + (if $s.archived == 1 then " · archived" else "" end) + $reset + "  " + $gray + ago($s.updatedEpoch) + $reset), $s.cwd, $s.sessionId] | @tsv)))
    '
}

# Sessions matching the query as a JSON array, newest first, for sesh search.
# Titles and excerpts come from the database: snapshots keep shortened titles
# and lowercase text. --limit counts matches here.
matches() {
  local rows ids needle hex parts_sql='' has_parts text_sql excerpts='[]' details='[]'
  rows=$("$JQ_BIN" -sc --argjson pins "$("${BASH_SOURCE[0]%/*}/sesh-pins.sh" read)" --arg query "$QUERY" --arg home "$HOME" --argjson limit "$LIMIT" "${QUERY_JQ}"'
    ($query | parse_query((now * 1000 | floor))) as $f
    | [.[] | select(matches_parsed($f; $pins; $home))]
    | sort_by(.updatedEpoch, .sessionId) | reverse
    | if $limit == 0 then . else .[:$limit] end
    | map({id: .sessionId, title, directory: .cwd, updated: (.updatedEpoch * 1000), archived: (.archived == 1),
           pinned: (.sessionId as $id | $pins.sessions | index($id) != null)})' "$SNAPSHOT") || return 1
  ids=$("$JQ_BIN" -r 'map(select(.id | test("^ses_[A-Za-z0-9]+$")) | "\u0027" + .id + "\u0027") | join(",")' <<< "$rows") || return 1
  if [ -n "$ids" ]; then
    details=$(printf '%s\n' "SELECT id, title, time_updated AS updated FROM session_v2 WHERE id IN ($ids);" | "$SQLITE_BIN" -json -readonly "$DB_PATH") || return 1
    needle=$("$JQ_BIN" -nr --arg query "$QUERY" "${QUERY_JQ}"'$query | parse_query((now * 1000 | floor)) | .free') || return 1
    if [ -n "$needle" ]; then
      # Hex keeps arbitrary query text out of the SQL syntax.
      hex=$(printf '%s' "$needle" | od -An -v -tx1 | tr -d ' \n')
      has_parts=$(db_json "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'session_part';" | "$JQ_BIN" '.[0].n') || return 1
      [ "$has_parts" = 0 ] || parts_sql="UNION ALL SELECT m.session_id, m.seq, p.ordinal, CASE WHEN json_valid(p.data) THEN json_extract(p.data, '\$.text') END FROM session_part p JOIN session_message m ON m.id = p.message_id WHERE m.session_id IN ($ids) AND m.type = 'assistant' AND p.type = 'text'"
      text_sql="WITH needle(q) AS (SELECT CAST(X'$hex' AS TEXT)), msg AS (
        SELECT session_id, seq, type, CASE WHEN json_valid(data) THEN data END AS doc FROM session_message WHERE session_id IN ($ids) AND type IN ('user', 'assistant')
      ), part(sid, seq, ordinal, text) AS (
        SELECT session_id, seq, -1, json_extract(doc, '\$.text') FROM msg WHERE type = 'user' AND json_type(doc, '\$.text') = 'text'
        UNION ALL SELECT m.session_id, m.seq, CAST(c.key AS INTEGER), CASE WHEN c.type = 'object' THEN CASE WHEN json_extract(c.value, '\$.type') = 'text' THEN json_extract(c.value, '\$.text') END END
          FROM msg m, json_each(m.doc, '\$.content') c WHERE m.type = 'assistant'
        $parts_sql
      ), hit AS (
        SELECT sid, text, instr(lower(text), q) AS at, length(q) AS len, ROW_NUMBER() OVER (PARTITION BY sid ORDER BY seq DESC, ordinal DESC) AS newest
        FROM part, needle WHERE instr(lower(text), q) > 0
      )
      SELECT sid AS id, substr(text, max(1, at - 40), min(at - 1, 40) + len + 80) AS excerpt, at > 41 AS more_before,
        length(text) > max(1, at - 40) + min(at - 1, 40) + len + 79 AS more_after FROM hit WHERE newest = 1;"
      excerpts=$(printf '%s\n' "$text_sql" | "$SQLITE_BIN" -json -readonly "$DB_PATH") || return 1
    fi
  fi
  # sqlite3 -json prints nothing for zero rows.
  "$JQ_BIN" --slurpfile details <(printf '%s' "${details:-[]}") --slurpfile excerpts <(printf '%s' "${excerpts:-[]}") '
    ($details[0] // [] | map({key: .id, value: .}) | from_entries) as $byId
    | ($excerpts[0] // [] | map({key: .id, value: ((if .more_before == 1 then "…" else "" end)
        + (.excerpt | gsub("[\u0000-\u0020\u007f-\u009f]+"; " ") | ltrimstr(" ") | rtrimstr(" "))
        + (if .more_after == 1 then "…" else "" end))}) | from_entries) as $excerptById
    | map(. as $row | ($byId[$row.id] // {}) as $detail
        | .title = (if ($detail.title // "") == "" then $row.title else $detail.title end)
        | .updated = ($detail.updated // $row.updated)
        | .excerpt = ($excerptById[$row.id] // null))' <<< "$rows"
}

release_lock() { rm -f "$LOCK/pid" 2>/dev/null || true; rmdir "$LOCK" 2>/dev/null || true; }
acquire_lock() {
  if mkdir "$LOCK" 2>/dev/null; then printf '%s\n' "$$" > "$LOCK/pid"; return 0; fi
  # Only the owner removes a lock; stale reclamation can race a new owner.
  return 1
}

lock_error() { printf 'sesh: refresh lock is busy: %s; if it persists, stop all sesh pickers before removing this lock directory\n' "$LOCK" >&2; }

acquire_lock_wait() {
  local remaining=$WAIT_LOCK
  while ! acquire_lock; do
    [ "$remaining" -gt 0 ] || { lock_error; return 75; }
    sleep 1
    remaining=$((remaining - 1))
  done
}

private_dir() {
  # These are dedicated sesh directories, never the shared XDG parent. Refuse
  # symlinks/foreign ownership rather than changing permissions on their target.
  [ ! -L "$1" ] || { echo "sesh: private directory is a symlink: $1" >&2; return 1; }
  mkdir -p "$1"
  [ -O "$1" ] || { echo "sesh: private directory is not owned by this user: $1" >&2; return 1; }
  chmod 700 "$1"
}

cleanup_batches() {
  # Pickers share this cache. Age alone cannot distinguish a slow writer
  # from a crashed one, and legacy staging names have no owner PID.
  local batch pid
  for batch in "$EXTRACTIONS"/.batch.*; do
    [[ -d "$batch" && ! -L "$batch" && -O "$batch" ]] || continue
    [[ ${batch##*/} =~ ^\.batch\.([1-9][0-9]{0,8})\.[a-zA-Z0-9]{6}$ ]] || continue
    pid=${BASH_REMATCH[1]}
    if ! kill -0 "$pid" 2>/dev/null; then
      find "$batch" -maxdepth 0 -type d -mmin +60 -exec rm -rf {} + 2>/dev/null || true
    fi
  done
}

refresh() {
  private_dir "$STATE_DIR"
  private_dir "$CACHE_DIR"
  private_dir "$EXTRACTIONS"
  cleanup_batches
  # Migrate warm caches too, including temporary files left by older versions.
  # Do not follow symlinks or chmod unrelated files outside our extraction store.
  find "$EXTRACTIONS" -maxdepth 1 -type f -user "$(id -u)" \( -name 'ses_*.json' -o -name 'ses_*.json.tmp' -o -name 'ses_*.json.??????' \) ! -perm 600 -exec chmod 600 {} +
  if [ "${SESH_LOCK_HELD:-}" != "$STATE_DIR" ]; then
    if [ "$WAIT_LOCK" -gt 0 ]; then acquire_lock_wait || return $?; else acquire_lock || { lock_error; return 75; }; fi
  fi
  refresh_scratch=''
  refresh_batch=''
  if [ "${SESH_LOCK_HELD:-}" = "$STATE_DIR" ]; then
    trap '[ -z "$refresh_batch" ] || rm -rf "$refresh_batch"; [ -z "$refresh_scratch" ] || rm -rf "$refresh_scratch"' EXIT
  else
    trap '[ -z "$refresh_batch" ] || rm -rf "$refresh_batch"; [ -z "$refresh_scratch" ] || rm -rf "$refresh_scratch"; release_lock' EXIT
  fi
  trap 'exit 130' HUP INT TERM
  # Persist the effective scope (after any toggle) so renders and workers agree.
  if [ "$SCOPE_SET" = 1 ] || [ ! -f "$SETTINGS" ]; then
    atomic_text "$SETTINGS" "$("$JQ_BIN" -cn --arg scope "$SCOPE_CWD" --argjson limit "$LIMIT" --arg cwd "$SCOPE_CWD_SETTING" --argjson archived "$INCLUDE_ARCHIVED" '{scope:$scope,limit:$limit,cwd:$cwd,archived:$archived}')"
  fi
  DB_PATH=$(resolve_db) || {
    if [ -f "$SNAPSHOT" ]; then set_status 'stale: opencode database is unavailable; showing last good snapshot'; else set_status 'unavailable: opencode database is unavailable'; fi
    return 1
  }
  [ -f "$DB_PATH" ] || {
    if [ -f "$SNAPSHOT" ]; then set_status 'stale: opencode database is unavailable; showing last good snapshot'; else set_status 'unavailable: opencode database is unavailable'; fi
    return 1
  }
  if [ -z "$SQLITE_BIN" ]; then
    if [ -f "$SNAPSHOT" ]; then set_status 'stale: sqlite3 is not available; showing last good snapshot'; else set_status 'unavailable: sqlite3 is not available'; fi
    return 1
  fi
  local scratch sessions parts cache_records cache_state historical needs_extract out
  scratch=$(mktemp -d "$STATE_DIR/.refresh.XXXXXX")
  refresh_scratch=$scratch
  sessions="$scratch/sessions.json"; parts="$scratch/parts.json"
  cache_records="$scratch/caches.json"; cache_state="$scratch/cache-state.json"
  historical="$scratch/historical.jsonl"; needs_extract="$scratch/needs-extract.json"
  out="$scratch/snapshot.jsonl"

  db_json "SELECT id, directory, title, time_created, time_updated, COALESCE(time_archived, 0) AS archived, COALESCE(parent_id, '') AS parent FROM session_v2 ORDER BY time_updated DESC;" > "$sessions" 2>/dev/null || {
    if [ -f "$SNAPSHOT" ]; then set_status 'stale: opencode database query failed; showing last good snapshot'; else set_status 'unavailable: opencode database query failed'; fi
    return 1
  }
  # sqlite3 emits no bytes for zero rows. Publish an empty snapshot so removal
  # of the final session also produces the non-actionable selection notice.
  [ -s "$sessions" ] || printf '[]\n' > "$sessions"
  "$JQ_BIN" -e 'type == "array"' "$sessions" >/dev/null 2>&1 || {
    if [ -f "$SNAPSHOT" ]; then set_status 'stale: opencode database query failed; showing last good snapshot'; else set_status 'unavailable: opencode database query failed'; fi
    return 1
  }
  local stats_failed='stale: opencode database query failed; showing last good snapshot'
  [ -f "$SNAPSHOT" ] || stats_failed='unavailable: opencode database query failed'
  db_json "SELECT session_id, COUNT(*) AS n, MAX(time_updated) AS m FROM session_message GROUP BY session_id;" > "$parts" 2>/dev/null || { set_status "$stats_failed"; return 1; }
  [ -s "$parts" ] || printf '[]\n' > "$parts"
  "$JQ_BIN" -e 'type == "array"' "$parts" >/dev/null 2>&1 || { set_status "$stats_failed"; return 1; }

  # Everything the snapshot is built from, in one exact-compare manifest. An
  # unchanged fresh snapshot is reused only while the extraction cache is also
  # untouched since the manifest was published.
  local pins_json manifest="$STATE_DIR/input-manifest" published="$STATE_DIR/snapshot.published"
  pins_json=$("${BASH_SOURCE[0]%/*}/sesh-pins.sh" read) || { set_status 'stale: snapshot construction failed; showing last good snapshot'; return 1; }
  printf '%s\0' sesh-manifest-2 "$DB_PATH" "$CACHE_DIR" "$SCOPE_CWD" "$LIMIT" "$INCLUDE_ARCHIVED" "$pins_json" > "$scratch/manifest"
  cat "$sessions" "$parts" >> "$scratch/manifest"
  if [ -f "$manifest" ] && [ -f "$SNAPSHOT" ] && [ "$SNAPSHOT" -ef "$published" ] \
     && [ "$(cat "$STATUS" 2>/dev/null || true)" = fresh ] && cmp -s "$scratch/manifest" "$manifest" \
     && find "$SNAPSHOT" "$EXTRACTIONS" -maxdepth 1 -newer "$manifest" -print -quit > "$scratch/changed" 2>/dev/null \
     && [ ! -s "$scratch/changed" ]; then
    return 0
  fi
  rm -f "$manifest"

  # Same bulk cache validation as the full list: every cache arrives as its
  # own file argument (ARG_MAX), records match on session id plus the two
  # change signals, and only vanished sessions are pruned — metadata always
  # covers the whole database, so pruning is safe under any scope or limit.
  find "$EXTRACTIONS" -maxdepth 1 -type f -name '*.json' -print0 2>/dev/null \
    | xargs -0 "$JQ_BIN" -c '. + {cachePath: input_filename}' 2>/dev/null \
    | "$JQ_BIN" -s '.' > "$cache_records" || printf '[]\n' > "$cache_records"
  "$JQ_BIN" -s --slurpfile sessions "$sessions" --slurpfile parts "$parts" --slurpfile caches "$cache_records" '
    ($sessions[0]) as $all
    | ($parts[0] | map({key:.session_id, value:.}) | from_entries) as $stats
    | [$sessions[0][] | . + {partCount: ($stats[.id].n // 0), partMax: ($stats[.id].m // 0)}] as $meta
    | ($meta | map({key:.id, value:.}) | from_entries) as $byId
    | [$caches[0][]? | select(.cacheSchema == 4 and (.sessionId | type) == "string")
       | select($byId[.sessionId] as $m | $m != null and .cacheUpdated == $m.time_updated and .cacheParts == $m.partCount and .cacheMax == $m.partMax)] as $cached
    | ($cached | map({key: .sessionId, value:true}) | from_entries) as $cachedIds
    | {cached: $cached,
       stale: [$meta[] | select($cachedIds[.id] != true) | {id, directory, title, time_created, time_updated, archived, partCount, partMax}],
       prune: [$caches[0][]? | select(if (.sessionId | type) != "string" then true else $byId[.sessionId] == null end) | .cachePath],
       meta: $meta}
  ' "$cache_records" > "$cache_state" || {
    set_status 'stale: snapshot construction failed; showing last good snapshot'
    return 1
  }
  "$JQ_BIN" -c '.cached[]? | del(.cachePath)' "$cache_state" > "$historical"
  "$JQ_BIN" -c '.stale[]? | select(.id | type == "string" and test("^ses_[A-Za-z0-9]+\\z"))' "$cache_state" > "$needs_extract"
  while IFS= read -r cache; do [ -n "$cache" ] && rm -f "$cache"; done < <("$JQ_BIN" -r '.prune[]?' "$cache_state")

  local stale_ids=() sid chunk j i
  "$JQ_BIN" -r '.id' "$needs_extract" > "$scratch/ids"
  while IFS= read -r sid; do
    valid_session_id "$sid" || continue
    stale_ids+=("$sid")
  done < "$scratch/ids"

  # Batch the transcript read: one SQL query per chunk of sessions and a single
  # jq pass to assemble every record, instead of a query plus three jq processes
  # per session. Text still travels through files, never argv. Any failure leaves
  # every stale session uncached, so the next refresh retries them.
  local has_parts docs parts_sql=''
  has_parts=$("$SQLITE_BIN" -readonly "$DB_PATH" "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'session_part';" 2>/dev/null) || { set_status "$stats_failed"; return 1; }
  local extract_failed=0 parts_raw="$scratch/parts.jsonl" records="$scratch/records.jsonl"
  : > "$parts_raw"
  j=0
  while [ "$j" -lt "${#stale_ids[@]}" ]; do
    chunk=''
    for ((i = j; i < j + 200 && i < ${#stale_ids[@]}; i++)); do
      chunk="${chunk:+$chunk,}'${stale_ids[$i]}'"
    done
    # A malformed message is skipped; it would otherwise fail every refresh.
    docs="SELECT session_id, seq, type, CASE WHEN json_valid(data) THEN data END AS doc FROM session_message WHERE session_id IN ($chunk)"
    # Newer databases keep assistant content in session_part, older ones inline.
    [ "$has_parts" = 0 ] || parts_sql="UNION ALL SELECT p.session_id, p.data, m.seq, p.ordinal FROM session_part p JOIN session_message m ON m.id = p.message_id WHERE p.session_id IN ($chunk) AND p.type = 'text' AND m.type = 'assistant'"
    if ! db_json "SELECT session_id, json_object('type', 'text', 'text', json_extract(doc, '\$.text')) AS data, seq, -1 AS ordinal FROM ($docs) WHERE type = 'user' AND json_type(doc, '\$.text') = 'text'
      UNION ALL SELECT m.session_id, c.value AS data, m.seq, CAST(c.key AS INTEGER) AS ordinal FROM ($docs) m, json_each(m.doc, '\$.content') c WHERE m.type = 'assistant' AND CASE WHEN c.type = 'object' THEN json_extract(c.value, '\$.type') END = 'text' $parts_sql ORDER BY session_id, seq, ordinal;" 2>/dev/null \
      | "$JQ_BIN" -c '.[]?' >> "$parts_raw"; then
      extract_failed=1
      break
    fi
    j=$((j + 200))
  done

  if [ "$extract_failed" = 0 ]; then
    "$JQ_BIN" -cnr --slurpfile stale "$needs_extract" --slurpfile parts "$parts_raw" '
      ($parts
       | map({sid: .session_id,
              text: ((.data | try fromjson catch null)
                     | if type == "object" and .type == "text" and (.text | type) == "string" then .text else empty end)})
       | group_by(.sid)
       | map({key: .[0].sid, value: ([.[].text] | join(" "))})
       | from_entries) as $bySid
      | $stale[]
      | . as $s
      | ($bySid[$s.id] // "") as $text
      | (if ($s.title // "") == ""
         then (($text | gsub("[\r\n]+"; " ") | if length > 70 then .[0:67] + "..." else . end) | select(length > 0) // "(untitled)")
         else $s.title end) as $title
      | {cacheSchema: 4, cacheSession: $s.id,
         cacheUpdated: ($s.time_updated // 0), cacheParts: ($s.partCount // 0), cacheMax: ($s.partMax // 0),
         sessionId: $s.id, transcriptPath: "", source: "opencode",
         cwd: ($s.directory // ""),
         title: ($title | gsub("[\r\n]+"; " ") | if length > 70 then .[0:67] + "..." else . end),
         updatedEpoch: ((($s.time_updated // 0) / 1000 | floor) | if . > 0 then . else ((($s.time_created // 0) / 1000) | floor) end)}
      | [.sessionId, tojson, (($title + " " + $text) | tojson)] | join("\t")' > "$records" || extract_failed=1
  fi

  if [ "$extract_failed" = 0 ] && [ -s "$records" ]; then
    # JSON escapes tabs and newlines. Fold only the encoded search string:
    # C-locale tolower matches jq ascii_downcase and preserves JSON escapes.
    refresh_batch=$(mktemp -d "$EXTRACTIONS/.batch.$$.XXXXXX")
    if ! (CDPATH='' cd "$refresh_batch" && LC_ALL=C awk -F '\t' '
      NF != 3 || $1 !~ /^ses_[A-Za-z0-9]+$/ { exit 1 }
      {
        file = $1 ".json"
        record = substr($2, 1, length($2) - 1) ",\"fulltextLower\":" tolower($3) "}"
        print record > file
        if (close(file) != 0) exit 1
        print record
      }
    ') < "$records" >> "$historical" ||
      ! find "$refresh_batch" -type f -name '*.json' -exec sh -c 'dest=$1; shift; exec mv "$@" "$dest"' sh "$EXTRACTIONS/" {} +; then
      set_status 'stale: cache publication failed; showing last good snapshot'
      return 1
    fi
    rmdir "$refresh_batch"
    refresh_batch=''
  fi

  if ! "$JQ_BIN" -c --slurpfile hist "$historical" --argjson pins "$pins_json" --arg scope "$SCOPE_CWD" --argjson limit "$LIMIT" --argjson archived "$INCLUDE_ARCHIVED" '
    .meta as $meta
    | ($hist | map({key: .sessionId, value: .}) | from_entries) as $histById
    | [$meta[]
       | select((.id | type) == "string" and (.id | test("^ses_[A-Za-z0-9]+$")))
       # Child sessions (spawned subagents) surface only with --archived;
       # metadata still sees them, so cache pruning stays safe.
       | select($archived == 1 or (.archived == 0 and .parent == ""))
       | select($scope == "" or .directory == $scope)
       | . as $m | ($histById[$m.id] // {}) as $h
       | {sessionId: $m.id, malformedRecords: 0, agentId: "", agentState: "",
          liveState: "unknown", transcriptPath: "", source: "opencode",
          archived: (if (($m.archived // 0) | tonumber) == 0 then 0 else 1 end),
          cwd: (if ($h.cwd // "") != "" then $h.cwd else $m.directory end),
          updatedEpoch: ($h.updatedEpoch // (($m.time_updated / 1000 | floor))),
          title: (if ($h.title // "") != "" then $h.title else ($m.title // "(untitled)") end)}
       | .searchText = ((.title | ascii_downcase) + " " + ($histById[.sessionId].fulltextLower // ""))]
     | sort_by([(.cwd as $dir | $pins.directories | index($dir) != null), (.sessionId as $id | $pins.sessions | index($id) != null), .updatedEpoch]) | reverse
    | (if $limit == 0 then . else .[:$limit] end)[]
  ' "$cache_state" > "$out"; then
    set_status 'stale: snapshot construction failed; showing last good snapshot'
    return 1
  fi
  mv -f "$out" "$SNAPSHOT"
  rm -f "$published"
  if [ "$extract_failed" = 1 ]; then
    # Publish what we have, but say the index is incomplete and keep the
    # failed sessions uncached so the next refresh retries them.
    set_status 'stale: transcript extraction incomplete; refresh to retry' || true
  else
    # Hard links are optional: without one the next scan rebuilds normally.
    set_status fresh
    if ln "$SNAPSHOT" "$published" 2>/dev/null && touch "$scratch/manifest"; then
      mv -f "$scratch/manifest" "$manifest"
    fi
  fi
}

if [ "$HEADER" = 1 ]; then header; exit 0; fi
# The query without its filters, for the preview.
if [ "$SEARCH_TEXT" = 1 ]; then
  exec "$JQ_BIN" -nr --arg query "$QUERY" "${QUERY_JQ}"'$query | parse_query((now * 1000 | floor)) | .free'
fi
if [ "$MATCHES" = 1 ]; then
  DB_PATH=$(resolve_db) || exit 1
  matches
  exit
fi
if [ "$REFRESH" = 1 ] || [ "$TOGGLE_SCOPE" = 1 ]; then refresh; fi
[ "$REFRESH_ONLY" = 1 ] && exit 0
render
