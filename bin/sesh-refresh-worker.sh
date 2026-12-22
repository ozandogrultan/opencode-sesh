#!/usr/bin/env bash
# A short-lived worker owned by one picker.  It serializes expensive refreshes;
# fzf only ever asks the list script to render the last published snapshot.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The list script can be overridden for reuse; default is the opencode list.
LIST="${SESH_LIST:-$SCRIPT_DIR/sesh-list.sh}"
JQ_BIN=${SESH_JQ:-jq}
STATE_DIR=''
MODE=${1:-}
[ "$#" -gt 0 ] && shift
SCOPE=''
LIMIT=60
TARGET=''
TIMEOUT=12
SELECTED_ID=''
TICK=0
START=0
ROWS=''
FORK=0

usage() { echo "usage: ${0##*/} init|worker|render|publish|apply|position|accept|request|wait --state-dir DIR [options]" >&2; exit 2; }
while [ "$#" -gt 0 ]; do
  case "$1" in
    --state-dir) [ "$#" -ge 2 ] || usage; STATE_DIR=$2; shift ;;
    --scope) [ "$#" -ge 2 ] || usage; SCOPE=$2; shift ;;
    --limit) [ "$#" -ge 2 ] || usage; LIMIT=$2; shift ;;
    --query) [ "$#" -ge 2 ] || usage; QUERY=$2; shift ;;
    --tick) TICK=1 ;;
    --start) START=1 ;;
    --fork) FORK=1 ;;
    --rows) [ "$#" -ge 2 ] || usage; ROWS=$2; shift ;;
    # Last in fzf bindings, where {6} expands to nothing without a current row.
    --selected-id) SELECTED_ID=${2:-}; [ "$#" -lt 2 ] || shift ;;
    --target) [ "$#" -ge 2 ] || usage; TARGET=$2; shift ;;
    --timeout) [ "$#" -ge 2 ] || usage; TIMEOUT=$2; shift ;;
    *) usage ;;
  esac
  shift
done
[ -n "$STATE_DIR" ] || usage
case "$LIMIT" in ''|*[!0-9]*) usage;; esac

atomic_text() {
  local dest=$1 contents=$2 tmp
  tmp=$(mktemp "$STATE_DIR/.worker.XXXXXX") || return 1
  printf '%s\n' "$contents" > "$tmp"
  mv -f "$tmp" "$dest"
}
# fzf runs commands with the user's $SHELL; printf %q is bash-specific.
shell_quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\"'\"'/g")"; }
request_number() {
  local n=0
  { IFS= read -r n < "$STATE_DIR/worker-request"; } 2>/dev/null || true
  case "$n" in ''|*[!0-9]*) n=0;; esac
  printf '%s\n' "$n"
}

# apply leaves "n<TAB>id" in position: the row `load` should move the cursor to.
# fzf swaps a reloaded list in before it runs `load`, and can handle a key (or an
# earlier reload's `load`) in between.
read_position() {
  n='' wanted=''
  { IFS=$'\t' read -r n wanted < "$STATE_DIR/position"; } 2>/dev/null || [ -n "$n" ]
}
# Whether the list on screen is the reloaded one, with the cursor not yet moved.
awaiting_position() {
  [ "$SELECTED_ID" != "$wanted" ] &&
    awk -F '\t' -v n="${FZF_POS:-0}" -v total="${FZF_MATCH_COUNT:-0}" -v id="$SELECTED_ID" \
      'NR == n { row = $6 } END { exit !(NR == total && (id == "" || id == row)) }' "$STATE_DIR/rows-applied"
}

render_rows() {
  "$LIST" --state-dir "$STATE_DIR" --query "${QUERY:-}" --selected-id "$SELECTED_ID"
  # An empty, first snapshot should not look like a broken picker.
  if [ ! -f "$STATE_DIR/status" ] && [ -f "$STATE_DIR/worker.pid" ]; then
    printf '\t\tunknown\tLoading sessions…\t\tnotice:loading\n'
  fi
}

case "$MODE" in
  init)
    mkdir -p "$STATE_DIR"
    # Settings exist before the first concurrent cache render.
    settings=$("$JQ_BIN" -cn --arg scope "$SCOPE" --argjson limit "$LIMIT" '{scope:$scope,limit:$limit}')
    atomic_text "$STATE_DIR/settings.json" "$settings"
    atomic_text "$STATE_DIR/worker-request" 1
    atomic_text "$STATE_DIR/worker-complete" 0
    ;;
  render)
    # The first scan usually takes a few hundred milliseconds; showing its rows
    # beats leaving the picker empty until the next tick.
    if [ "$START" = 1 ]; then
      for ((i = 0; i < 40; i++)); do
        [ ! -f "$STATE_DIR/status" ] || break
        sleep 0.05
      done
    fi
    rm -f "$STATE_DIR/position"
    render_rows | tee "$STATE_DIR/rows-applied"
    ;;
  # Render in the background, then print the fzf actions that show the result.
  # fzf drops keys while a tracked reload is in flight, so reloads for a new
  # query are untracked and restore the cursor themselves. Ticks are tracked,
  # but wait for a pause in typing and skip rows already on screen.
  publish)
    now=$(date +%s)
    if [ "$TICK" = 1 ]; then
      typed=$(cat "$STATE_DIR/typed" 2>/dev/null || printf 0)
      [ "$((now - ${typed:-0}))" -ge 2 ] || exit 0
      # Superseded renders are never shown.
      find "$STATE_DIR" -name 'rows.*' -mmin +1 -exec rm -f {} + 2>/dev/null || true
    else
      atomic_text "$STATE_DIR/typed" "$now"
    fi
    rows=$(mktemp "$STATE_DIR/rows.XXXXXX")
    render_rows > "$rows"
    if [ "$TICK" = 1 ] && cmp -s "$rows" "$STATE_DIR/rows-applied"; then rm -f "$rows"; exit 0; fi
    # Without a current row, track-current would turn on global tracking, which
    # untrack-current cannot undo, and fzf would skip a command that uses {6}.
    track='untrack-current' position=''
    if [ -n "$SELECTED_ID" ]; then
      if [ "$TICK" = 1 ]; then track='track-current'; else position=' --selected-id {6}'; fi
    fi
    # fzf expands {6} when it reloads, so a cursor moved meanwhile is kept.
    printf '%s+reload-sync:%s apply --state-dir %s --rows %s%s' "$track" "$(shell_quote "$SCRIPT_DIR/${0##*/}")" \
      "$(shell_quote "$STATE_DIR")" "$(shell_quote "$rows")" "$position"
    ;;
  apply)
    mv -f "$ROWS" "$STATE_DIR/rows-applied"
    rm -f "$STATE_DIR/position"
    if [ -n "$SELECTED_ID" ]; then
      id=$SELECTED_ID awk -F '\t' '$6 == ENVIRON["id"] { printf "%d\t%s", NR, $6; exit }' "$STATE_DIR/rows-applied" > "$STATE_DIR/position"
    fi
    cat "$STATE_DIR/rows-applied"
    ;;
  position)
    read_position || exit 0
    if awaiting_position; then
      printf 'pos(%d)' "$n"
    elif [ "$SELECTED_ID" != "$wanted" ] ||
      [ "$(awk -F '\t' -v n="$n" 'NR == n { print $6 }' "$STATE_DIR/rows-applied")" != "$wanted" ] ||
      [ "${FZF_POS:-0}" != "$n" ]; then
      # Still the old list; its successor needs the position.
      exit 0
    fi
    rm -f "$STATE_DIR/position"
    ;;
  # The list can also be swapped while this runs, so name the accepted row
  # instead of leaving it to whatever is under the cursor afterwards.
  accept)
    target=$SELECTED_ID
    if read_position && awaiting_position; then target=$wanted; fi
    case "$target" in
      hdr:*) target=hdr: ;;
      notice:*) target=notice: ;;
      *) [[ "$target" =~ ^ses_[A-Za-z0-9]+$ ]] || target='' ;;
    esac
    key=''
    [ "$FORK" = 0 ] || key=ctrl-f
    printf 'print(%s)+print(%s)+accept' "$key" "$target"
    ;;
  request)
    current=$(request_number)
    current=$((current + 1))
    atomic_text "$STATE_DIR/worker-request" "$current"
    # Wake an idle worker.  Opening read-write never blocks, even when no
    # worker holds the FIFO; unread bytes vanish with the last open end.
    if [ -p "$STATE_DIR/worker-wake" ]; then
      { printf '\n' >&8; } 8<>"$STATE_DIR/worker-wake" 2>/dev/null || true
    fi
    printf '%s\n' "$current"
    ;;
  wait)
    case "$TARGET" in ''|*[!0-9]*) usage;; esac
    case "$TIMEOUT" in ''|*[!0-9]*) usage;; esac
    deadline=$((SECONDS + TIMEOUT))
    while [ "$SECONDS" -lt "$deadline" ]; do
      complete=$(cat "$STATE_DIR/worker-complete" 2>/dev/null || printf 0)
      case "$complete" in ''|*[!0-9]*) complete=0;; esac
      if [ "$complete" -ge "$TARGET" ]; then
        case "$(cat "$STATE_DIR/status" 2>/dev/null || true)" in
          fresh|'stale: transcript extraction incomplete; refresh to retry') ;;
          *) exit 1 ;;
        esac
        exit 0
      fi
      worker=$(cat "$STATE_DIR/worker.pid" 2>/dev/null || true)
      case "$worker" in ''|*[!0-9]*) exit 1;; esac
      kill -0 "$worker" 2>/dev/null || exit 1
      sleep 1
    done
    exit 1
    ;;
  worker)
    # Monitor mode gives each background scan its own process group, so cleanup
    # can terminate exactly the list process and its foreground children.  It is
    # enabled only across that fork: while job control is on, Bash hands the
    # controlling terminal to every foreground child's new process group and
    # never hands it back, which would take the terminal away from the picker's
    # fzf and kill it as soon as this worker ran its next ordinary command.
    scan_pid=''; sleep_pid=''
    # Idle polling backs off while consecutive fresh scans publish nothing new:
    # 10s after three unchanged scans, 30s after six. A changed or failed
    # scan, or any new request, returns to fast.
    # SESH_WORKER_POLL="fast mid slow" overrides the seconds.
    read -r FAST MID SLOW <<< "${SESH_WORKER_POLL:-3 10 30}" || true
    STEPS=3
    for v in "${FAST:-}" "${MID:-}" "${SLOW:-}"; do
      [[ "$v" =~ ^[1-9][0-9]{0,5}$ ]] || { echo "sesh-refresh-worker: invalid SESH_WORKER_POLL" >&2; exit 2; }
    done
    wake="$STATE_DIR/worker-wake"; mark="$STATE_DIR/worker-snapshot.mark"
    wake_ok=0
    cleanup() {
      # Only signal and reap children started by this worker; never search for
      # processes by name or touch another picker's state directory.
      if [ -n "$scan_pid" ]; then kill -TERM -- "-$scan_pid" 2>/dev/null || kill -TERM "$scan_pid" 2>/dev/null || true; wait "$scan_pid" 2>/dev/null || true; fi
      if [ -n "$sleep_pid" ]; then kill -TERM "$sleep_pid" 2>/dev/null || true; wait "$sleep_pid" 2>/dev/null || true; fi
      rm -f "$STATE_DIR/worker-scan.pid" "$STATE_DIR/worker-sleep.pid" "$STATE_DIR/worker.pid" \
        "$mark" "$wake"
    }
    trap cleanup EXIT
    trap 'exit 130' HUP INT TERM
    atomic_text "$STATE_DIR/worker.pid" "$$"
    # The worker holds the FIFO read-write on fd 9 so requesters never block;
    # without one, idle waits fall back to one-second sleeps.
    if { [ -p "$wake" ] || mkfifo "$wake"; } 2>/dev/null && { exec 9<>"$wake"; } 2>/dev/null; then wake_ok=1; fi
    # Waits up to $1 seconds, returning early once a request newer than $2
    # exists.  FIFO path: one timed read per wake, so stale newlines from
    # already-served requests only cost a loop pass.  Without a FIFO, one-second
    # sleeps poll the request file.
    idle_wait() {
      local end=$((SECONDS + $1)) left
      while :; do
        left=$((end - SECONDS))
        [ "$left" -gt 0 ] || return 0
        if [ "$wake_ok" = 1 ]; then
          read -r -t "$left" -u 9 _ 2>/dev/null || true
        else
          sleep 1 &
          sleep_pid=$!
          atomic_text "$STATE_DIR/worker-sleep.pid" "$sleep_pid"
          wait "$sleep_pid" || true
          sleep_pid=''
          rm -f "$STATE_DIR/worker-sleep.pid"
        fi
        [ "$(request_number)" = "$2" ] || return 0
      done
    }
    expedited=0; streak=0; last_serving=''
    while :; do
      # Capture the request before the scan. A request arriving during it is
      # deliberately served by the next scan, never mistaken for this one.
      serving=$(request_number)
      [ "$serving" = "$last_serving" ] || streak=0
      last_serving=$serving
      set -m
      "$LIST" --refresh --refresh-only --wait-lock 3 --state-dir "$STATE_DIR" >/dev/null 9<&- &
      scan_pid=$!
      set +m
      atomic_text "$STATE_DIR/worker-scan.pid" "$scan_pid"
      scan_rc=0
      wait "$scan_pid" || scan_rc=$?
      if [ "$scan_rc" = 0 ]; then
        atomic_text "$STATE_DIR/worker-complete" "$serving"
      else
        # Nothing was published, so no waiting dispatcher can be satisfied by a
        # later scan either: answer every outstanding request now.  Discredit the
        # previous "fresh" marker FIRST -- a reader that sees the advanced
        # counter must never still see the old status -- and only release the
        # counter once that stale marker is actually on disk.
        if [ "$scan_rc" = 75 ]; then
          scan_status='stale: refresh deferred; another action holds the refresh lock'
        else
          scan_status='stale: refresh worker scan failed'
        fi
        answered=$(request_number)
        [ "$answered" -ge "$serving" ] || answered=$serving
        if atomic_text "$STATE_DIR/status" "$scan_status"; then
          atomic_text "$STATE_DIR/worker-complete" "$answered"
        fi
      fi
      scan_pid=''
      rm -f "$STATE_DIR/worker-scan.pid"
      # Unchanged means the snapshot is still the very file the previous scan
      # left (reuse keeps its inode; a rebuild renames a new one into place),
      # so external edits, removals and failures all land on the fast path.
      snap="$STATE_DIR/snapshot.jsonl"; status_now=''
      { { IFS= read -r status_now < "$STATE_DIR/status"; } 2>/dev/null; } || true
      if [ "$scan_rc" = 0 ] && [ "$status_now" = fresh ] && [ -f "$snap" ] && [ -f "$mark" ] && [ "$snap" -ef "$mark" ]; then
        streak=$((streak + 1))
      else
        streak=0
        rm -f "$mark"
        if [ "$scan_rc" = 0 ] && [ -f "$snap" ]; then ln -f "$snap" "$mark" 2>/dev/null || true; fi
      fi
      # A request that arrived during the scan just missed it, and making it
      # wait out the idle sleep first costs (rest of that scan) + 3 + (a full
      # scan) -- past the dispatcher's 12s budget on a cold history, where a
      # scan alone measures ~4.6s.  Serve it immediately instead.
      #
      # Bounded twice over, so this cannot become a busy loop: the next scan
      # answers the request whether it succeeds or fails, and each request
      # number can skip the sleep only once, so a request that somehow stays
      # outstanding (an unwritable status, say) still falls back to the sleep.
      pending=$(request_number)
      served=$(cat "$STATE_DIR/worker-complete" 2>/dev/null || printf 0)
      case "$served" in ''|*[!0-9]*) served=0;; esac
      if [ "$pending" -gt "$served" ] && [ "$pending" != "$expedited" ]; then
        expedited=$pending
        continue
      fi
      if [ "$streak" -ge $((STEPS * 2)) ]; then interval=$SLOW
      elif [ "$streak" -ge "$STEPS" ]; then interval=$MID
      else interval=$FAST; fi
      idle_wait "$interval" "$serving"
    done
    ;;
  *) usage ;;
esac
