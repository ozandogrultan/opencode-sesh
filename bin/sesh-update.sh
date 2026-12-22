#!/usr/bin/env bash
# Usage: sesh-update.sh rename STATE_DIR SESSION_ID [TITLE]
#        sesh-update.sh archive STATE_DIR SESSION_ID
# Ctrl-R renames and Ctrl-O archives, or restores an archived session, through
# the opencode API. Without TITLE, rename reads one line. Rows with no session
# id (headers, notices) stay silent no-ops.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
action=${1:-}
state_dir=${2:-}
session_id=${3:-}
snapshot="$state_dir/snapshot.jsonl"
lock="$state_dir/refresh.lock"
OPENCODE_BIN=${SESH_OPENCODE:-opencode}
JQ_BIN=${SESH_JQ:-jq}

case "$action" in
  rename|archive) ;;
  *) echo "usage: ${0##*/} rename|archive STATE_DIR SESSION_ID [TITLE]" >&2; exit 2 ;;
esac

lock_owned=0
pause() { release_lock; read -r -n 1 -s -p "Press any key to return..." _ || true; echo; }
release_lock() {
  [ "$lock_owned" = 1 ] || return 0
  rm -f "$lock/pid" 2>/dev/null || true
  rmdir "$lock" 2>/dev/null || true
  lock_owned=0
}
# Only the owner removes a lock; stale reclamation can race a new owner.
# Wait for a running scan rather than lose a typed title.
acquire_lock() {
  local tries=12
  until mkdir "$lock" 2>/dev/null; do
    [ "$tries" -gt 0 ] || return 1
    sleep 1
    tries=$((tries - 1))
  done
  printf '%s\n' "$$" > "$lock/pid"
}

[ -n "$session_id" ] || exit 0
[[ "$session_id" =~ ^ses_[A-Za-z0-9]+$ ]] || { echo "Invalid session identity."; pause; exit 0; }
[ -n "$state_dir" ] && [ -f "$snapshot" ] || { echo "No session snapshot available."; pause; exit 0; }

# Ask before taking the lock, so a waiting prompt never blocks the publisher.
body=''
if [ "$action" = rename ]; then
  if [ "$#" -ge 4 ]; then
    title=$4
  else
    current=$("$JQ_BIN" -r --arg sid "$session_id" 'select(.sessionId == $sid) | .title // "" | gsub("[\u0000-\u001f\u007f-\u009f]"; " ")' "$snapshot" 2>/dev/null || true)
    printf 'Current title: %s\n' "${current:-untitled}"
    title=''
    if [ -t 0 ]; then
      IFS= read -e -r -p 'New title (empty cancels): ' title || title=''
    else
      IFS= read -r title || true
    fi
  fi
  # The server accepts a whitespace-only title, so blank is refused here.
  body=$("$JQ_BIN" -cn --arg title "$title" '$title | gsub("^\\s+|\\s+$"; "") | select(. != "") | {title: .}')
  [ -n "$body" ] || { echo "Cancelled; the title was not changed."; pause; exit 0; }
fi

if ! acquire_lock; then
  printf 'sesh: refresh lock is busy: %s; if it persists, stop all sesh pickers before removing this lock directory\n' "$lock" >&2
  pause
  exit 75
fi
lock_owned=1
trap 'release_lock' EXIT
trap 'exit 130' HUP INT TERM

if ! "$JQ_BIN" -se --arg sid "$session_id" 'any(.sessionId == $sid)' "$snapshot" >/dev/null 2>&1; then
  echo "The selected session is no longer in this snapshot."
  pause
  exit 0
fi

if [ "$action" = archive ]; then
  body=$("$JQ_BIN" -sc --arg sid "$session_id" '{archived: (any(.[]; .sessionId == $sid and .archived == 1) | not)}' "$snapshot")
fi

command -v "$OPENCODE_BIN" >/dev/null 2>&1 || { echo "opencode executable is unavailable; nothing was changed."; pause; exit 0; }
"$OPENCODE_BIN" api session.update --param "sessionID=$session_id" -d "$body" || { echo "opencode could not update the session."; pause; exit 1; }

SESH_LOCK_HELD="$state_dir" "$SCRIPT_DIR/sesh-list.sh" --refresh --state-dir "$state_dir" >/dev/null || true
if [ "$action" = archive ] && ! "$JQ_BIN" -se --arg sid "$session_id" 'any(.sessionId == $sid)' "$snapshot" >/dev/null 2>&1; then
  printf '%s' 'Archived. To restore: sesh --archived, then Ctrl-O' > "$state_dir/action-notice"
fi
release_lock
trap - EXIT HUP INT TERM
