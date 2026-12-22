#!/usr/bin/env bash
# Search sessions without the picker, with the same index and filter grammar.
#
# Usage: sesh-search.sh [--json] [--cwd] [--archived] [--limit N] [--] QUERY...
#   Arguments are joined with spaces. --limit counts results, after filtering.
#   default prints a readable list, newest first;
#   --json prints [{id,title,directory,updated,archived,pinned,excerpt}], where
#   updated is in milliseconds and excerpt is null when no single text part contains the text.
# No match is not an error. Failures print nothing on stdout.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIST="$SCRIPT_DIR/sesh-list.sh"
usage="usage: sesh search [--json] [--cwd] [--archived] [--limit N] [--] QUERY..."

emit_json=0
limit=0
query=''
list_args=()
add_word() { query="${query:+$query }$1"; }
while [ "$#" -gt 0 ]; do
  case "$1" in
    --json) emit_json=1 ;;
    --cwd|--archived) list_args+=("$1") ;;
    --limit) limit=${2:-}; [ "$#" -lt 2 ] || shift ;;
    --help|-h) echo "$usage"; exit 0 ;;
    --) shift; while [ "$#" -gt 0 ]; do add_word "$1"; shift; done; break ;;
    -*) printf 'unknown option: %s (put -- before a query that starts with a dash)\n' "$1" >&2; exit 2 ;;
    *) add_word "$1" ;;
  esac
  shift
done
case "$limit" in ''|*[!0-9]*) echo '--limit must be a non-negative integer' >&2; exit 2 ;; esac
limit=$((10#$limit))
case "$query" in *[![:space:]]*) ;; *) echo "$usage" >&2; exit 2 ;; esac

JQ_BIN=${SESH_JQ:-jq}
command -v "$JQ_BIN" >/dev/null 2>&1 || { echo 'sesh: jq is required' >&2; exit 1; }

state_dir=$(mktemp -d "${TMPDIR:-/tmp}/sesh-search.XXXXXX")
trap 'rm -rf "$state_dir"' EXIT
trap 'exit 130' HUP INT TERM

refreshed=1
"$LIST" --refresh --refresh-only --state-dir "$state_dir" ${list_args[@]+"${list_args[@]}"} >/dev/null || refreshed=0
status=$(cat "$state_dir/status" 2>/dev/null || echo 'could not read the session database')
# Scripts rely on the results, so an incomplete index is an error here.
if [ "$refreshed" = 0 ] || [ "$status" != fresh ]; then
  # Drop the picker's advice, such as "showing last good snapshot".
  status=${status#*: }
  echo "sesh: ${status%%;*}" >&2
  exit 1
fi

results="$state_dir/results.json"
"$LIST" --matches --state-dir "$state_dir" --query "$query" --limit "$limit" > "$results" \
  || { echo 'sesh: search failed' >&2; exit 1; }

if [ "$emit_json" = 1 ]; then
  cat "$results"
  exit 0
fi
color=false
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then color=true; fi
"$JQ_BIN" -r --argjson color "$color" --arg home "$HOME" --arg query "$query" '
  def ago: (now - . / 1000 | floor) as $s
    | if $s < 60 then "now" elif $s < 3600 then "\($s / 60 | floor)m ago" elif $s < 86400 then "\($s / 3600 | floor)h ago" else "\($s / 86400 | floor)d ago" end;
  def clean: gsub("[\u0000-\u001f\u007f-\u009f]+"; " ");
  def homepath: if $home != "" and (. == $home or startswith($home + "/")) then "~" + .[($home | length):] else . end;
  def gray: if $color then "\u001b[90m" + . + "\u001b[0m" else . end;
  if length == 0 then "No sessions match \"\($query | clean)\"." else .[]
  | .id + "  " + (if .pinned then "★ " else "" end) + (.title | clean) + (if .archived then " · archived" else "" end)
    + "  " + ((.directory | homepath | clean) + " · " + (.updated | ago) | gray),
    (if .excerpt then "  " + ("↳ " + .excerpt | gray) else empty end)
  end
' "$results"
