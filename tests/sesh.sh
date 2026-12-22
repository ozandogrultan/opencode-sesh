#!/bin/bash
# Regression checks for the opencode session picker against a fixture database.
set -euo pipefail
PACKAGE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
command -v sqlite3 >/dev/null 2>&1 || { echo "sqlite3 is required for these tests" >&2; exit 1; }

fixture=$(mktemp -d "${TMPDIR:-/tmp}/sesh-test.XXXXXX")
# Never read or write the user's real database or extraction cache.
export SESH_CACHE_DIR="$fixture/cache"
export SESH_PINS_FILE="$fixture/pins.json"
export SESH_DB="$fixture/opencode.db"
export SESH_JQ=${SESH_JQ:-$(command -v jq)}
SESH_SQLITE=$(command -v sqlite3)
export SESH_SQLITE
# Force the plain-text preview path: glow restyles markdown headings, which
# would hide the literal role markers asserted below.
export SESH_GLOW=/nonexistent/glow
trap 'rm -rf "$fixture"' EXIT

# 0. The opencode CLI surface sesh shells out to still exists (skipped when
# opencode is not installed; every later test uses a stub).
if command -v opencode >/dev/null 2>&1; then
  real_opencode=$(command -v opencode)
  "$real_opencode" --help 2>&1 | grep -Fq -e '--session' || { echo "opencode lost --session" >&2; exit 1; }
  "$real_opencode" session --help 2>&1 | grep -Fq 'delete' || { echo "opencode lost 'session delete'" >&2; exit 1; }
  "$real_opencode" api --help 2>&1 | grep -Fq -e '--param' || { echo "opencode lost 'api --param'" >&2; exit 1; }
  "$real_opencode" debug paths 2>/dev/null | awk '$1 == "db" { found = 1 } END { exit !found }' || { echo "opencode debug paths lost the db line" >&2; exit 1; }
fi

mkdir -p "$fixture/one" "$fixture/two"
one="$(cd "$fixture/one" && pwd -P)"
two="$(cd "$fixture/two" && pwd -P)"

sqlite3 "$SESH_DB" < "$PACKAGE_DIR/tests/fixture-v2.sql"

add_part() { # session msg role type text created
  local ses=$1 msg=$2 role=$3 type=$4 text=$5 created=$6
  local msg_json part_json
  msg_json=$(jq -cn --arg role "$role" '{role:$role}')
  part_json=$(jq -cn --arg type "$type" --arg text "$text" '{type:$type,text:$text}')
  sqlite3 "$SESH_DB" \
    "INSERT INTO fixture_message (id, session_id, time_created, time_updated, data) VALUES ('$msg', '$ses', $created, $created, '$msg_json');
     INSERT INTO fixture_part (id, message_id, session_id, time_created, time_updated, data) VALUES ('p-$msg', '$msg', '$ses', $created, $created, '$part_json');"
}
add_session() { # id dir title created updated [archived]
  sqlite3 "$SESH_DB" \
    "INSERT INTO session_v2 (id, directory, title, time_created, time_updated, time_archived) VALUES ('$1', '$2', '$3', $4, $5, ${6:-NULL});"
}

add_session 'ses_alpha' "$one" 'Alpha work' 1700000000000 1700000100000
add_part 'ses_alpha' 'msg_a1' 'user' 'text' 'fix the widget search ranking' 1700000050000
add_part 'ses_alpha' 'msg_a2' 'assistant' 'text' 'ranking fixed and tested' 1700000100000
add_part 'ses_alpha' 'msg_a3' 'assistant' 'tool' 'SECRET_TOOL_OUTPUT_MUST_NOT_INDEX' 1700000101000
add_session 'ses_beta' "$two" 'Beta notes' 1700000200000 1700000300000
add_part 'ses_beta' 'msg_b1' 'user' 'text' 'hello world from beta' 1700000300000
add_session 'ses_old' "$one" 'Old archived' 1600000000000 1600000100000 1600000200000
add_part 'ses_old' 'msg_o1' 'user' 'text' 'ancient history' 1600000100000
add_session 'ses_notitle' "$two" '' 1700000400000 1700000500000
add_part 'ses_notitle' 'msg_n1' 'user' 'text' 'Untitled Session BODY words' 1700000500000

list="$PACKAGE_DIR/bin/sesh-list.sh"
preview="$PACKAGE_DIR/bin/sesh-preview.sh"
pins="$PACKAGE_DIR/bin/sesh-pins.sh"
state="$fixture/state"

# 1. Default refresh shows ALL sessions across every directory, newest first;
# archived stays hidden unless requested.
"$list" --refresh --state-dir "$state" > "$fixture/all.tsv"
"$SESH_JQ" -s -e '
  ([.[] | .sessionId]) as $ids
  | ($ids | length == 3)
  and ($ids[0] == "ses_notitle") and ($ids[1] == "ses_beta") and ($ids[2] == "ses_alpha")
  and ($ids | index("ses_old") | not)
  and any(.[]; .sessionId == "ses_notitle" and .title == "Untitled Session BODY words" and (.searchText | contains("untitled session body words")))
' "$state/snapshot.jsonl" >/dev/null
grep -Fq 'hdr:'"$one" "$fixture/all.tsv"
grep -Fq 'hdr:'"$two" "$fixture/all.tsv"
[ "$(cat "$state/status")" = fresh ]

# 2. TSV contract: six fields, stable nonempty tracking ids, headers carry no
# session id. Tool payloads never enter the searchable index.
awk -F'\t' 'NF != 6 { bad=1 } $6 == "" { empty=1 } END { exit (bad || empty) }' "$fixture/all.tsv"
awk -F'\t' '$1 == "" && $2 == "" { headers++ } $2 != "" { rows++ } END { exit !(headers == 2 && rows == 3) }' "$fixture/all.tsv"
"$list" --state-dir "$state" --query "widget" > "$fixture/search.tsv"
grep -Fq 'ses_alpha' "$fixture/search.tsv"
grep -Fq 'ses_beta' "$fixture/search.tsv" && { echo "title/body search leaked" >&2; exit 1; }
"$list" --state-dir "$state" --query "SECRET_TOOL_OUTPUT" > "$fixture/tool.tsv"
grep -Fq 'ses_alpha' "$fixture/tool.tsv" && { echo "tool payload indexed" >&2; exit 1; }

# A selected row outside the matches still exists. Only a genuinely missing
# selection gets a notice, even when the query matches nothing.
"$list" --state-dir "$state" --query WiDgEt --selected-id ses_beta > "$fixture/filtered.tsv"
cmp "$fixture/search.tsv" "$fixture/filtered.tsv"
"$list" --state-dir "$state" --query ses_beta --selected-id ses_missing > "$fixture/missing.tsv"
grep -Fq 'Selected session is no longer available' "$fixture/missing.tsv"
grep -Fq 'No sessions match' "$fixture/missing.tsv"
awk -F'\t' '$2 != "" { exit 1 }' "$fixture/missing.tsv"
mkdir "$fixture/broken-rg"
cat > "$fixture/broken-rg/rg" <<'RG'
#!/bin/bash
head -n 1 "$SNAPSHOT_FIXTURE"
exit 2
RG
chmod +x "$fixture/broken-rg/rg"
SNAPSHOT_FIXTURE="$state/snapshot.jsonl" PATH="$fixture/broken-rg:$PATH" \
  "$list" --state-dir "$state" --query widget > "$fixture/retry.tsv"
cmp "$fixture/search.tsv" "$fixture/retry.tsv"

# Structured search: shared filter syntax composes with plain phrase search.
op_db="$fixture/op.db"; op_state="$fixture/op-state"; op_cache="$fixture/op-cache"
sqlite3 "$op_db" < "$PACKAGE_DIR/tests/fixture-v2.sql"
sqlite3 "$op_db" <<'SQL'
INSERT INTO session_v2 (id, directory, title, time_created, time_updated, time_archived, parent_id) VALUES
  ('ses_opa', '/work/Alpha Project', 'Widget Notes', 1700006400000, 1700006400000, NULL, ''),
  ('ses_opb', '/work/beta', 'Deploy Notes', 1699920000000, 1699920000000, NULL, ''),
  ('ses_opc', '/work/Alpha Project/sub', 'Other', 1699833600000, 1699833600000, NULL, '');
INSERT INTO session_message VALUES
  ('msg_opa', 'ses_opa', 'user', 1, 1700006400000, 1700006400000, '{"text":"deploy guide for widget"}'),
  ('msg_opb', 'ses_opb', 'user', 1, 1699920000000, 1699920000000, '{"text":"beta transcript only is:waiting after:2023-02-31 console.log(\"x\")"}'),
  ('msg_opc', 'ses_opc', 'user', 1, 1699833600000, 1699833600000, '{"text":"widget body"}');
SQL
SESH_DB="$op_db" SESH_CACHE_DIR="$op_cache" "$list" --refresh --state-dir "$op_state" >/dev/null
# A failed render must never look like an empty result.
op_ids() {
  "$list" --state-dir "$op_state" --query "$1" | awk -F'\t' '$6 == "notice:render-error" { print "RENDER-ERROR" } $2 ~ /^ses_/ { print $2 }' | LC_ALL=C sort | tr '\n' ' ' | sed 's/ $//'
}
[ "$(op_ids 'widget')" = 'ses_opa ses_opc' ]
[ "$(op_ids 'deploy guide')" = 'ses_opa' ]
[ -z "$(op_ids 'widget guide')" ] || { echo 'plain query stopped being a phrase' >&2; exit 1; }
[ "$(op_ids 'DIR:"alpha project"')" = 'ses_opa ses_opc' ]
[ "$(op_ids 'dir:beta')" = 'ses_opb' ]
[ "$(HOME=/work op_ids 'dir:~/beta')" = 'ses_opb' ]
[ "$(HOME=/work op_ids 'dir:"~/alpha project/"')" = 'ses_opc' ]
[ -z "$(HOME=/work op_ids 'dir:~/project')" ]
"$PACKAGE_DIR/bin/sesh-shortcuts.sh" > "$fixture/shortcuts.txt"
for op_filter in dir: title: is:pinned after: before:; do grep -Fq "  $op_filter" "$fixture/shortcuts.txt"; done
[ "$(op_ids 'title:widget')" = 'ses_opa' ]
[ "$(op_ids 'title:deploy')" = 'ses_opb' ]
[ "$(op_ids 'dir:"alpha project" title:"widget notes"')" = 'ses_opa' ]
[ "$(op_ids 'dir:project')" = 'ses_opa ses_opc' ]
[ "$(op_ids 'title:deploy dir:beta notes')" = 'ses_opb' ]
[ "$(op_ids 'after:2023-11-14')" = 'ses_opa ses_opb' ]
[ "$(op_ids 'before:2023-11-14')" = 'ses_opc' ]
[ "$(op_ids 'after:2023-11-15')" = 'ses_opa' ]
[ "$(op_ids 'before:2023-11-15')" = 'ses_opb ses_opc' ]
[ "$(op_ids 'after:2023-11-13 before:2023-11-15')" = 'ses_opb ses_opc' ]
[ -z "$(op_ids 'after:2w')" ]
[ "$(op_ids 'before:1m')" = 'ses_opa ses_opb ses_opc' ]
# Invalid filters are literal text and leave the valid ones in force.
[ "$(op_ids 'is:waiting')" = 'ses_opb' ]
[ "$(op_ids 'after:2023-02-31')" = 'ses_opb' ]
[ "$(op_ids 'dir:beta after:2023-02-31')" = 'ses_opb' ]
[ -z "$(op_ids 'dir:project after:2023-02-31')" ]
[ "$(op_ids 'console.log("x")')" = 'ses_opb' ]
# sesh search finds the same sessions, without fzf.
search() { SESH_FZF=/nonexistent SESH_DB="$op_db" SESH_CACHE_DIR="$op_cache" "$PACKAGE_DIR/bin/sesh" search "$@"; }
for op_query in widget 'deploy guide' 'dir:beta' 'title:deploy dir:beta notes' 'after:2023-11-14' 'before:1m' 'dir:project after:2023-02-31' 'console.log("x")' 'widget guide' "it's; DROP TABLE session_v2; --" '\' '%' 'é🙂'; do
  search_ids=$(search --json -- "$op_query" | "$SESH_JQ" -r '[.[].id] | sort | join(" ")')
  [ "$search_ids" = "$(op_ids "$op_query")" ] || { echo "sesh search differs from the picker for: $op_query ($search_ids)" >&2; exit 1; }
done
[ "$(search --json dir:project --limit 1 | "$SESH_JQ" -c 'map([.id, .title, .directory, .updated, .archived, .pinned, .excerpt])')" = '[["ses_opa","Widget Notes","/work/Alpha Project",1700006400000,false,false,null]]' ]
[ "$(search deploy guide --json | "$SESH_JQ" -c 'map(.excerpt)')" = '["deploy guide for widget"]' ]
[ "$(search --json 'no such text')" = '[]' ]
search 'no such text' | grep -Fq 'No sessions match "no such text".'
search widget | grep -Eq '^ses_opa  Widget Notes  /work/Alpha Project · [0-9]+d ago$'
for search_args in '' '--limit x widget' '--bogus'; do
  # shellcheck disable=SC2086
  if search $search_args > "$fixture/search.out" 2>/dev/null; then echo "sesh search accepted: $search_args" >&2; exit 1; fi
  [ ! -s "$fixture/search.out" ]
done
if SESH_DB="$fixture/none.db" "$PACKAGE_DIR/bin/sesh" search --json x > "$fixture/search.out" 2> "$fixture/search.err"; then exit 1; fi
[ ! -s "$fixture/search.out" ]
[ -s "$fixture/search.err" ]
# Control characters in the query never reach the terminal.
[ "$(search $'no\033[31msuch\ttext')" = 'No sessions match "no [31msuch text".' ]
# Pins are reported but do not reorder results.
printf '{"sessions":["ses_opc"],"directories":[]}\n' > "$fixture/search-pins.json"
[ "$(SESH_PINS_FILE="$fixture/search-pins.json" search --json widget | "$SESH_JQ" -c 'map([.id, .pinned])')" = '[["ses_opa",false],["ses_opc",true]]' ]
[ "$(SESH_PINS_FILE="$fixture/search-pins.json" search --json is:pinned | "$SESH_JQ" -c 'map(.id)')" = '["ses_opc"]' ]
SESH_PINS_FILE="$fixture/search-pins.json" search is:pinned | grep -Fq 'ses_opc  ★ Other'
# Any failure exits nonzero with nothing on stdout, and leaves no state behind.
search_db="$fixture/search.db"; search_tmp="$fixture/search-tmp"; search_cwd="$fixture/search cwd"
mkdir "$search_tmp" "$search_cwd"
search_cwd=$(cd "$search_cwd" && pwd)
cp "$op_db" "$search_db"
sqlite3 "$search_db" "INSERT INTO session_v2 (id, directory, title, time_created, time_updated, parent_id) VALUES ('ses_here', '$search_cwd', 'Widget here', 1, 1, '');"
try_search() { TMPDIR="$search_tmp" SESH_DB="$search_db" SESH_CACHE_DIR="$fixture/search-cache" bash "$PACKAGE_DIR/bin/sesh" search "$@"; }
[ "$(cd "$search_cwd" && try_search --json --cwd widget | "$SESH_JQ" -c 'map(.id)')" = '["ses_here"]' ]
search_fails() {
  local label=$1; shift
  if "$@" > "$fixture/search.out" 2> "$fixture/search.err"; then echo "sesh search succeeded: $label" >&2; exit 1; fi
  [ ! -s "$fixture/search.out" ] && [ -s "$fixture/search.err" ] || { echo "sesh search output: $label" >&2; exit 1; }
  [ -z "$(ls -A "$search_tmp")" ] || { echo "sesh search left its state: $label" >&2; exit 1; }
}
SESH_JQ=/nonexistent search_fails 'missing jq' try_search --json widget
SESH_SQLITE=/nonexistent search_fails 'missing sqlite3' try_search --json widget
cat > "$fixture/locked-search" <<LOCKED
#!/bin/bash
code=0
TMPDIR="$search_tmp" SESH_DB="$search_db" SESH_CACHE_DIR="$fixture/search-cache" bash "$PACKAGE_DIR/bin/sesh" search --json widget > "$fixture/search.out" 2> "$fixture/search.err" || code=\$?
echo "\$code" > "$fixture/locked-code"
LOCKED
chmod +x "$fixture/locked-search"
sqlite3 "$search_db" 'BEGIN EXCLUSIVE;' ".shell '$fixture/locked-search'"
[ "$(cat "$fixture/locked-code")" = 1 ]
[ ! -s "$fixture/search.out" ]
grep -Fq 'database query failed' "$fixture/search.err"
# Malformed messages are skipped; a failed transcript read is an error.
sqlite3 "$search_db" "INSERT INTO session_message VALUES ('msg_bad1', 'ses_here', 'user', 1, 1, 1, '{bad'), ('msg_bad2', 'ses_here', 'assistant', 2, 1, 1, '{bad'),
  ('msg_bad3', 'ses_here', 'assistant', 3, 1, 1, '{\"content\":[\"bare\",{\"type\":\"text\",\"text\":\"intact reply\"}]}');"
cat > "$fixture/fail-extract" <<FAILSQL
#!/bin/bash
case "\$*" in *json_each*) exit 1;; esac
exec "$SESH_SQLITE" "\$@"
FAILSQL
chmod +x "$fixture/fail-extract"
SESH_SQLITE="$fixture/fail-extract" search_fails 'partial extraction' try_search --json widget
grep -Fq 'transcript extraction incomplete' "$fixture/search.err"
[ "$(try_search --json intact | "$SESH_JQ" -c 'map([.id, .excerpt])')" = '[["ses_here","intact reply"]]' ]
# An interrupted search removes its state once the running query returns.
cat > "$fixture/slow-sqlite" <<SLOW
#!/bin/bash
touch "$fixture/slow-started"
for _ in {1..300}; do [ -e "$fixture/slow-go" ] && break; sleep 0.05; done
exec "$SESH_SQLITE" "\$@"
SLOW
chmod +x "$fixture/slow-sqlite"
TMPDIR="$search_tmp" SESH_SQLITE="$fixture/slow-sqlite" SESH_DB="$search_db" SESH_CACHE_DIR="$fixture/search-cache" bash "$PACKAGE_DIR/bin/sesh-search.sh" --json widget > "$fixture/search.out" 2>/dev/null &
search_pid=$!
until [ -e "$fixture/slow-started" ]; do kill -0 "$search_pid"; sleep 0.05; done
kill -TERM "$search_pid"; touch "$fixture/slow-go"
search_code=0; wait "$search_pid" || search_code=$?
[ "$search_code" = 130 ] && [ ! -s "$fixture/search.out" ] && [ -z "$(ls -A "$search_tmp")" ] || { echo "interrupted search: exit $search_code" >&2; exit 1; }
# The installer refuses a bundle that lacks any script.
for search_script in "$PACKAGE_DIR"/bin/*; do
  grep -Fq "  bin/${search_script##*/} \\" "$PACKAGE_DIR/install.sh" || { echo "install.sh does not check ${search_script##*/}" >&2; exit 1; }
done
# Every state while typing a date renders, with and without a working rg.
for op_query in 'dir:beta after:2023-11-14' 'after:7d dir:beta' 'title:"deploy notes" beta' 'console.log("x")'; do
  for ((op_len = 1; op_len <= ${#op_query}; op_len++)); do
    "$list" --state-dir "$op_state" --query "${op_query:0:op_len}" > "$fixture/op-typed.tsv"
    SNAPSHOT_FIXTURE="$op_state/snapshot.jsonl" PATH="$fixture/broken-rg:$PATH" \
      "$list" --state-dir "$op_state" --query "${op_query:0:op_len}" > "$fixture/op-typed-norg.tsv"
    if grep -Fq 'notice:render-error' "$fixture/op-typed.tsv"; then echo "render failed while typing: ${op_query:0:op_len}" >&2; exit 1; fi
    cmp "$fixture/op-typed.tsv" "$fixture/op-typed-norg.tsv"
  done
done
"$list" --state-dir "$op_state" --query 'title:"deploy notes"' > "$fixture/op-quoted.tsv"
# Title matching is case-insensitive, and the quoted value keeps its space.
grep -Fq 'ses_opb' "$fixture/op-quoted.tsv"
grep -Fq 'ses_opa' "$fixture/op-quoted.tsv" && { echo 'title filter matched another row' >&2; exit 1; }
# Session pins count; directory pins do not turn every session into is:pinned.
"$pins" toggle-session ses_opb >/dev/null
"$pins" toggle-directory '/work/Alpha Project' >/dev/null
[ "$(op_ids 'is:pinned')" = 'ses_opb' ]
"$pins" toggle-session ses_opb >/dev/null
"$pins" toggle-directory '/work/Alpha Project' >/dev/null
[ -z "$(op_ids 'is:pinned')" ]
# Selected rows outside the match are not vanished; genuinely missing ids still notice.
"$list" --state-dir "$op_state" --query 'dir:beta' --selected-id ses_opa > "$fixture/op-sel.tsv"
grep -Fq 'ses_opb' "$fixture/op-sel.tsv"
grep -Fq 'no longer available' "$fixture/op-sel.tsv" && { echo 'filtered selection reported vanished' >&2; exit 1; }
"$list" --state-dir "$op_state" --query 'dir:beta' --selected-id ses_missing > "$fixture/op-missing.tsv"
grep -Fq 'ses_opb' "$fixture/op-missing.tsv"
grep -Fq 'Selected session is no longer available' "$fixture/op-missing.tsv"
"$list" --state-dir "$op_state" --query 'dir:nope' --selected-id ses_opa > "$fixture/op-none.tsv"
grep -Fq 'No sessions match' "$fixture/op-none.tsv"
grep -Fq 'no longer available' "$fixture/op-none.tsv" && { echo 'filter-only miss reported selection vanished' >&2; exit 1; }

# Pins survive refreshes, prioritize directories and sessions independently,
# and never change the six-field TSV or the search/scope contract.
"$pins" toggle-session ses_alpha > /dev/null
"$pins" toggle-directory "$two" > /dev/null
"$list" --state-dir "$state" > "$fixture/pinned.tsv"
"$SESH_JQ" -e --arg dir "$two" '.sessions == ["ses_alpha"] and .directories == [$dir]' "$SESH_PINS_FILE" > /dev/null
awk -F'\t' -v two="$two" '$6 == "hdr:" two { exit(NR != 1) }' "$fixture/pinned.tsv"
grep -Fq '★ Alpha work' "$fixture/pinned.tsv"
grep -Fq '★ '"$two" "$fixture/pinned.tsv"
"$list" --refresh --state-dir "$state" --limit 1 > /dev/null
"$SESH_JQ" -s -e 'length == 1 and .[0].sessionId == "ses_notitle"' "$state/snapshot.jsonl" > /dev/null
"$list" --refresh --state-dir "$state" --limit 0 > /dev/null
"$list" --state-dir "$state" --query widget > "$fixture/pinned-search.tsv"
grep -Fq 'ses_alpha' "$fixture/pinned-search.tsv"
"$pins" toggle-directory "$two" > /dev/null
"$list" --state-dir "$state" > "$fixture/pinned-session.tsv"
awk -F'\t' -v one="$one" '$6 == "hdr:" one { exit(NR != 1) }' "$fixture/pinned-session.tsv"
"$list" --refresh --state-dir "$state" --limit 1 > /dev/null
"$SESH_JQ" -s -e 'length == 1 and .[0].sessionId == "ses_alpha"' "$state/snapshot.jsonl" > /dev/null
"$list" --refresh --state-dir "$state" --limit 0 > /dev/null
"$pins" toggle-session ses_alpha > /dev/null
"$SESH_JQ" -e '.sessions == [] and .directories == []' "$SESH_PINS_FILE" > /dev/null
mkdir "$SESH_PINS_FILE.lock"
printf '99999999\n' > "$SESH_PINS_FILE.lock/pid"
if "$pins" toggle-session ses_alpha > /dev/null 2> "$fixture/dead-pins-error"; then echo 'reclaimed a dead pins lock' >&2; exit 1; fi
grep -Fq 'stop all sesh' "$fixture/dead-pins-error"
[ "$(cat "$SESH_PINS_FILE.lock/pid")" = 99999999 ]
rm "$SESH_PINS_FILE.lock/pid"
rmdir "$SESH_PINS_FILE.lock"
"$pins" toggle-session ses_alpha > /dev/null
"$SESH_JQ" -e '.sessions == ["ses_alpha"]' "$SESH_PINS_FILE" > /dev/null
"$pins" toggle-session ses_alpha > /dev/null

# 3. Scope narrows to one directory; the toggle flips back to global.
( cd "$one"; "$list" --refresh --state-dir "$state" --cwd > /dev/null )
"$SESH_JQ" -s -e 'length == 1 and .[0].sessionId == "ses_alpha"' "$state/snapshot.jsonl" >/dev/null
"$list" --state-dir "$state" --toggle-scope > /dev/null
"$SESH_JQ" -s -e 'length == 3' "$state/snapshot.jsonl" >/dev/null
"$list" --state-dir "$state" --toggle-scope > /dev/null
"$SESH_JQ" -s -e 'length == 1' "$state/snapshot.jsonl" >/dev/null
# A plain refresh preserves the persisted scope whatever the caller's cwd is.
( cd "$one"; "$list" --refresh --state-dir "$state" > /dev/null )
"$SESH_JQ" -s -e 'length == 1 and .[0].sessionId == "ses_alpha"' "$state/snapshot.jsonl" >/dev/null
# Toggle back to global for the remaining checks.
"$list" --state-dir "$state" --toggle-scope > /dev/null
"$SESH_JQ" -s -e 'length == 3' "$state/snapshot.jsonl" >/dev/null

# 4. Limit caps the list; archived opt-in includes archived sessions.
"$list" --refresh --state-dir "$state" --limit 1 > /dev/null
"$SESH_JQ" -s -e 'length == 1 and .[0].sessionId == "ses_notitle"' "$state/snapshot.jsonl" >/dev/null
"$list" --refresh --state-dir "$state" --archived > /dev/null
"$SESH_JQ" -s -e 'length == 4 and ([.[] | .sessionId] | index("ses_old"))' "$state/snapshot.jsonl" >/dev/null
"$list" --refresh --state-dir "$state" > /dev/null

# 5. Warm refresh reuses extractions; new activity re-extracts only that session.
alpha_cache="$SESH_CACHE_DIR/extractions/ses_alpha.json"
[ -f "$alpha_cache" ]
# GNU stat first: BSD stat has no -c, and `stat -f '%m'` on GNU prints
# filesystem stats to stdout (including volatile free-block counts) even as it
# exits nonzero, which would poison the captured value.
cache_mtime() { stat -c '%Y' "$1" 2>/dev/null || stat -f '%m' "$1"; }
before=$(cache_mtime "$alpha_cache")
sleep 1
"$list" --refresh --state-dir "$state" > /dev/null
after=$(cache_mtime "$alpha_cache")
[ "$before" = "$after" ] || { echo "warm refresh re-parsed an unchanged session" >&2; exit 1; }
"$SESH_JQ" '.cacheSchema = 3 | .fulltextLower = "legacy_cache_poison"' "$alpha_cache" > "$fixture/legacy-cache.json"
mv "$fixture/legacy-cache.json" "$alpha_cache"
"$list" --refresh --state-dir "$state" > /dev/null
"$SESH_JQ" -e '.cacheSchema == 4 and (.fulltextLower | contains("legacy_cache_poison") | not)' "$alpha_cache" > /dev/null
sqlite3 "$SESH_DB" "UPDATE session_v2 SET time_updated = 1800000000000 WHERE id = 'ses_alpha';"
add_part 'ses_alpha' 'msg_a4' 'user' 'text' 'brand new penguin discussion' 1800000000000
"$list" --refresh --state-dir "$state" --query "penguin" > "$fixture/penguin.tsv"
grep -Fq 'ses_alpha' "$fixture/penguin.tsv"

# 6. Preview renders role headers with text parts only.
"$preview" "$state" 'ses_alpha' > "$fixture/preview.txt"
grep -Fq '# You' "$fixture/preview.txt"
grep -Fq '# Opencode' "$fixture/preview.txt"
grep -Fq 'fix the widget search ranking' "$fixture/preview.txt"
grep -Fq 'SECRET_TOOL_OUTPUT' "$fixture/preview.txt" && { echo "preview leaked tool payload" >&2; exit 1; }
# Newest message first: the penguin part (added last) precedes the oldest text.
newest=$(grep -Fn 'brand new penguin discussion' "$fixture/preview.txt" | cut -d: -f1 | head -1)
oldest=$(grep -Fn 'fix the widget search ranking' "$fixture/preview.txt" | cut -d: -f1 | head -1)
[ -n "$newest" ] && [ -n "$oldest" ] && [ "$newest" -lt "$oldest" ] \
  || { echo "preview is not newest-first" >&2; exit 1; }
mkdir -p "$fixture/xdg/opencode"
cp "$SESH_DB" "$fixture/xdg/opencode/opencode.db"
env -u SESH_DB XDG_DATA_HOME="$fixture/xdg" "$preview" "$state" 'ses_alpha' > "$fixture/preview-default-db.txt"
grep -Fq 'fix the widget search ranking' "$fixture/preview-default-db.txt" \
  || { echo "preview did not resolve the default database" >&2; exit 1; }
"$preview" "$state" '' > "$fixture/empty.txt"
grep -Fq '(no session selected)' "$fixture/empty.txt"

# 7. Delete goes through the opencode CLI, then refreshes under the lock. A
# non-interactive delete must opt in with --yes, so a piped stdin can never
# silently authorize an irreversible removal.
mkdir -p "$fixture/stubbin"
cat > "$fixture/stubbin/opencode" <<STUB
#!/bin/bash
[ "\$1 \$2" = "session delete" ] || exit 1
exec sqlite3 "$SESH_DB" "DELETE FROM session_v2 WHERE id = '\$3';"
STUB
chmod +x "$fixture/stubbin/opencode"
export SESH_OPENCODE="$fixture/stubbin/opencode"
PATH="$fixture/stubbin:$PATH"
if printf '\n' | "$PACKAGE_DIR/bin/sesh-delete.sh" "$state" 'ses_beta' >/dev/null 2>&1; then
  echo "delete without --yes was not refused" >&2; exit 1
fi
[ "$(sqlite3 "$SESH_DB" "SELECT count(*) FROM session_v2 WHERE id = 'ses_beta';")" = 1 ]
"$PACKAGE_DIR/bin/sesh-delete.sh" --yes "$state" 'ses_beta'
"$SESH_JQ" -s -e '([.[] | .sessionId] | index("ses_beta") | not)' "$state/snapshot.jsonl" >/dev/null
[ "$(sqlite3 "$SESH_DB" "SELECT count(*) FROM session_v2 WHERE id = 'ses_beta';")" = 0 ]

# 7b. Rename and archive/restore go through the session.update API with a
# jq-built body, then refresh the snapshot.
update="$PACKAGE_DIR/bin/sesh-update.sh"
cat > "$fixture/stubbin/opencode-update" <<'STUB'
#!/bin/bash
[ "$1 $2 $3" = "api session.update --param" ] && [ "$5" = -d ] || exit 2
[ ! -e "${UPDATE_LOG%/*}/update-fail" ] || { echo 'HTTP 404 Not Found'; exit 1; }
id=${4#sessionID=}
printf '%s' "$6" > "$UPDATE_LOG"
body=${6//\'/\'\'}
exec sqlite3 "$SESH_DB" "UPDATE session_v2 SET
  title = COALESCE(json_extract('$body', '\$.title'), title),
  time_archived = CASE json_extract('$body', '\$.archived') WHEN 1 THEN 5 WHEN 0 THEN NULL ELSE time_archived END,
  time_updated = time_updated + 1 WHERE id = '$id';"
STUB
chmod +x "$fixture/stubbin/opencode-update"
export UPDATE_LOG="$fixture/update-body"
update_state="$fixture/update-state"
mkdir -p "$update_state"
"$PACKAGE_DIR/bin/sesh-refresh-worker.sh" init --state-dir "$update_state" --scope '' --limit 0
"$SESH_JQ" -c '.archived = 1' "$update_state/settings.json" > "$update_state/settings.tmp"
mv "$update_state/settings.tmp" "$update_state/settings.json"
"$PACKAGE_DIR/bin/sesh-list.sh" --refresh --state-dir "$update_state" >/dev/null
update_id=$("$SESH_JQ" -rs '[.[] | select(.archived == 0)][0].sessionId' "$update_state/snapshot.jsonl")
run_update() { SESH_OPENCODE="$fixture/stubbin/opencode-update" "$update" "$@" </dev/null; }
snapshot_field() { "$SESH_JQ" -r --arg sid "$update_id" "select(.sessionId == \$sid) | .$1" "$update_state/snapshot.jsonl"; }

odd_title=$'it\'s "quoted" \\ $(x)\nsecond ünïcode ✓'
run_update rename "$update_state" "$update_id" "  $odd_title  " >/dev/null
[ "$("$SESH_JQ" -r .title "$UPDATE_LOG")" = "$odd_title" ]
[ "$(sqlite3 "$SESH_DB" "SELECT title FROM session_v2 WHERE id = '$update_id';")" = "$odd_title" ]
[ "$(snapshot_field title)" = "${odd_title/$'\n'/ }" ]
printf 'typed title\n' | SESH_OPENCODE="$fixture/stubbin/opencode-update" "$update" rename "$update_state" "$update_id" >/dev/null
[ "$(snapshot_field title)" = 'typed title' ]
rm "$UPDATE_LOG"
for blank in '' '   ' $' \t\n '; do
  refused=$(run_update rename "$update_state" "$update_id" "$blank")
  grep -Fq 'title was not changed' <<<"$refused"
done
refused=$(run_update rename "$update_state" "$update_id")
grep -Fq 'title was not changed' <<<"$refused"
run_update rename "$update_state" '' >/dev/null
run_update archive "$update_state" '' >/dev/null
refused=$(run_update archive "$update_state" "ses_x'; --")
grep -Fq 'Invalid session identity' <<<"$refused"
[ ! -e "$UPDATE_LOG" ]

# The prompt shows the current title without its control characters.
"$SESH_JQ" -c --arg sid "$update_id" 'if .sessionId == $sid then .title = "a\u001b]0;x\u0007b" else . end' "$update_state/snapshot.jsonl" > "$update_state/snapshot.tmp"
mv "$update_state/snapshot.tmp" "$update_state/snapshot.jsonl"
refused=$(run_update rename "$update_state" "$update_id")
grep -Fq 'Current title: a ]0;x b' <<<"$refused"

run_update archive "$update_state" "$update_id" >/dev/null
[ "$(cat "$UPDATE_LOG")" = '{"archived":true}' ]
[ "$(snapshot_field archived)" = 1 ]
run_update archive "$update_state" "$update_id" >/dev/null
[ "$(cat "$UPDATE_LOG")" = '{"archived":false}' ]
[ "$(snapshot_field archived)" = 0 ]

touch "$fixture/update-fail"
if failed=$(run_update archive "$update_state" "$update_id"); then
  echo 'a failed update exited successfully' >&2; exit 1
fi
grep -Fq 'could not update the session' <<<"$failed"
[ ! -e "$update_state/refresh.lock" ]
rm "$fixture/update-fail"
sqlite3 "$SESH_DB" "UPDATE session_v2 SET title = 'restored fixture title' WHERE id = '$update_id';"

# 8. fzf version gate: reject below 0.73, accept exactly 0.73 (P1).
fzf_stub="$fixture/fzf-stub"
write_fzf_version() {
  printf '#!/bin/bash\n[ "${1:-}" = --version ] && { echo "%s"; exit 0; }\nexit 1\n' "$1" > "$fzf_stub"
  chmod +x "$fzf_stub"
}
write_fzf_version 0.72.0
if SESH_FZF="$fzf_stub" "$PACKAGE_DIR/bin/sesh" --check > "$fixture/old-fzf.out" 2>&1; then
  echo "sesh accepted fzf below 0.73" >&2; exit 1
fi
grep -Fq '>= 0.73.0' "$fixture/old-fzf.out"
write_fzf_version 0.73.0
SESH_FZF="$fzf_stub" "$PACKAGE_DIR/bin/sesh" --check > "$fixture/min-fzf.out"
grep -Fq 'dependencies ready' "$fixture/min-fzf.out"

# 9. Runtime caches are private even under a permissive umask (P1). Both a
# fresh cache and a world-readable warm cache must end up 0700/0600.
mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }
perm_state="$fixture/perm-state"; perm_cache="$fixture/perm-cache"
( umask 022; SESH_CACHE_DIR="$perm_cache" "$list" --refresh --state-dir "$perm_state" > /dev/null )
[ "$(mode "$perm_cache")" = 700 ]
[ "$(mode "$perm_cache/extractions")" = 700 ]
[ "$(mode "$perm_cache/extractions/ses_alpha.json")" = 600 ]
chmod 644 "$perm_cache/extractions/ses_alpha.json"
printf 'possibly active writer\n' > "$perm_cache/extractions/ses_orphan.json.ABCDEF"
chmod 644 "$perm_cache/extractions/ses_orphan.json.ABCDEF"
( umask 022; SESH_CACHE_DIR="$perm_cache" "$list" --refresh --state-dir "$perm_state" > /dev/null )
[ "$(mode "$perm_cache/extractions/ses_alpha.json")" = 600 ]
[ "$(cat "$perm_cache/extractions/ses_orphan.json.ABCDEF")" = 'possibly active writer' ]
[ "$(mode "$perm_cache/extractions/ses_orphan.json.ABCDEF")" = 600 ]

# 10. A missing database reports unavailable instead of crashing.
export SESH_DB="$fixture/nonexistent.db"
missing="$fixture/missing"
if "$list" --refresh --state-dir "$missing" > "$fixture/missing.tsv"; then echo 'missing database refresh succeeded' >&2; exit 1; fi
[ "$(cat "$missing/status")" = 'unavailable: opencode database is unavailable' ]

# --- P2 regressions -------------------------------------------------------

# Step 10 repointed SESH_DB at a missing file; the P2 checks use the fixture.
export SESH_DB="$fixture/opencode.db"

# 11. Transcript indexing is not bounded by ARG_MAX (P2): a >1 MB text part must
# be searchable rather than silently dropped.
p2_state="$fixture/p2-state"
{
  printf '{"type":"text","text":"p2_large_needle '
  head -c 1100000 /dev/zero | tr '\000' 'x'
  printf '"}'
} > "$fixture/big-part.json"
{
  echo "INSERT INTO session_v2 (id, directory, title, time_created, time_updated, time_archived) VALUES ('ses_big', '$one', 'Big', 1900000000000, 1900000000000, NULL);"
  echo "INSERT INTO fixture_message (id, session_id, time_created, time_updated, data) VALUES ('m-big', 'ses_big', 1900000000000, 1900000000000, '{\"role\":\"user\"}');"
  printf "INSERT INTO fixture_part (id, message_id, session_id, time_created, time_updated, data) VALUES ('p-big', 'm-big', 'ses_big', 1900000000000, 1900000000000, CAST(readfile('%s') AS TEXT));\n" "$fixture/big-part.json"
} > "$fixture/big.sql"
sqlite3 "$SESH_DB" < "$fixture/big.sql"
"$list" --refresh --state-dir "$p2_state" > /dev/null
[ "$(cat "$p2_state/status")" = fresh ]
"$list" --state-dir "$p2_state" --query "p2_large_needle" > "$fixture/big.tsv"
grep -Fq 'ses_big' "$fixture/big.tsv"

# 12. A part-only update (text + part timestamp, same session timestamp and part
# count) invalidates the warm cache (P2).
sqlite3 "$SESH_DB" "UPDATE session_message SET data = json_set(data, '\$.content[0].text', 'p2_updated_text'), time_updated = 1950000000000 WHERE id = 'msg_a2';"
"$list" --refresh --state-dir "$p2_state" > /dev/null
[ "$(cat "$p2_state/status")" = fresh ]
"$list" --state-dir "$p2_state" --query "p2_updated_text" > "$fixture/upd.tsv"
grep -Fq 'ses_alpha' "$fixture/upd.tsv"
"$list" --state-dir "$p2_state" --query "ranking fixed and tested" > "$fixture/oldpart.tsv"
grep -Fq 'ses_alpha' "$fixture/oldpart.tsv" && { echo "stale cache kept old part text" >&2; exit 1; }

# 13. Preview filters text parts before its row limit (P2): an old text part
# behind 201 newer tool parts must still render.
{
  echo "INSERT INTO session_v2 (id, directory, title, time_created, time_updated, time_archived) VALUES ('ses_toolheavy', '$one', 'Tool heavy', 2000000000000, 2000000000000, NULL);"
  echo "INSERT INTO fixture_message (id, session_id, time_created, time_updated, data) VALUES ('m-th', 'ses_toolheavy', 2000000000000, 2000000000000, '{\"role\":\"assistant\"}');"
  echo "INSERT INTO fixture_part (id, message_id, session_id, time_created, time_updated, data) VALUES ('p-th', 'm-th', 'ses_toolheavy', 2000000000000, 2000000000000, '{\"type\":\"text\",\"text\":\"preview_text_before_limit\"}');"
  i=0
  while [ "$i" -lt 201 ]; do
    i=$((i + 1))
    printf "INSERT INTO fixture_part (id, message_id, session_id, time_created, time_updated, data) VALUES ('p-th-%s', 'm-th', 'ses_toolheavy', %s, %s, '{\"type\":\"tool\",\"text\":\"ignored\"}');\n" "$i" "$((2000000000000 + i))" "$((2000000000000 + i))"
  done
} > "$fixture/toolheavy.sql"
sqlite3 "$SESH_DB" < "$fixture/toolheavy.sql"
"$list" --refresh --state-dir "$p2_state" > /dev/null
"$preview" "$p2_state" 'ses_toolheavy' > "$fixture/toolheavy.preview"
grep -Fq 'preview_text_before_limit' "$fixture/toolheavy.preview"

# 13b. A search opens the preview at the newest matching message, however old.
match_db="$fixture/match.db"; match_state="$fixture/match-state"
sqlite3 "$match_db" < "$PACKAGE_DIR/tests/fixture-v2.sql"
sqlite3 "$match_db" <<'SQL'
INSERT INTO session_v2 (id, directory, title, time_created, time_updated, parent_id) VALUES ('ses_match', '/work/m', 'Match', 1, 1, '');
INSERT INTO session_message VALUES ('mm0', 'ses_match', 'user', 0, 1, 1, '{"text":"first Zebra.* question"}');
INSERT INTO session_message SELECT 'mm1', 'ses_match', 'user', 1, 1, 1, json_object('text', replace(printf('%400s', ''), ' ', 'é ') || char(10) || '```js' || char(10) || replace(printf('%60s', ''), ' ', 'code' || char(10)) || 'zebra.* here' || char(10) || '```');
WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
INSERT INTO session_message SELECT 'mm' || i, 'ses_match', 'user', i, 1, 1, json_object('text', 'later ' || i) FROM n;
SQL
SESH_DB="$match_db" SESH_CACHE_DIR="$fixture/match-cache" "$list" --refresh --state-dir "$match_state" > /dev/null
match_preview() { SESH_DB="$match_db" "$preview" "$match_state" ses_match "$1" > "$fixture/match.preview"; }
match_preview 'dir:work ZEBRA.*'
[ "$(head -7 "$fixture/match.preview")" = "$(printf 'Newest of 2 matching messages\n\n# You\n\n…\n\n```js')" ] || { head -20 "$fixture/match.preview" >&2; exit 1; }
grep -Fq "$(printf '\033[7mzebra.*\033[27m here')" "$fixture/match.preview"
grep -Fq "$(printf 'first \033[7mZebra.*\033[27m question')" "$fixture/match.preview"
if grep -Fq later "$fixture/match.preview"; then echo 'preview shows messages newer than the match' >&2; exit 1; fi
# Highlighting never touches the renderer's own escape sequences.
cat > "$fixture/glow" <<'SH'
#!/bin/sh
esc=$(printf '\033'); sed "s/\([^ ]*\)/$esc[38;5;252m\1$esc[0m/"
printf '\033]8;;https://example.test/x\033\\link\033]8;;\033\\\n'
SH
chmod +x "$fixture/glow"
for match_query in e example 3 38 m '[' ';' '"  "' 'zebra.* here'; do
  SESH_GLOW="$fixture/glow" match_preview "$match_query"
  grep -Fq "$(printf '\033]8;;https://example.test/x\033\\')" "$fixture/match.preview" || { echo "highlighting '$match_query' broke a link" >&2; exit 1; }
  if sed "s/$(printf '\033')\[[0-9;]*m//g" "$fixture/match.preview" | grep -v ']8;;' | grep -q "$(printf '\033')"; then
    echo "highlighting '$match_query' broke an escape sequence" >&2; exit 1
  fi
done
grep -Fq "$(printf '\033[7m')" "$fixture/match.preview"
# Search excerpts keep the original case and show the newest match, in both layouts.
sqlite3 "$match_db" "INSERT INTO session_v2 (id, directory, title, time_created, time_updated, parent_id, time_archived) VALUES ('ses_mixed', '/work/m', '$(printf 'long title %.0s' {1..12})', 2, 2, '', 5);
  INSERT INTO session_message VALUES ('mx1', 'ses_mixed', 'user', 1, 1, 1, '{\"text\":\"old Quagga\"}'), ('mx2', 'ses_mixed', 'assistant', 2, 1, 1, json_object('content', json_array(json_object('type', 'reasoning', 'text', 'secret quagga'), json_object('type', 'text', 'text', printf('%200s', '') || 'The' || char(10) || 'QUAGGA answer'))));"
for match_layout in inline parts; do
  [ "$match_layout" = inline ] || { sqlite3 "$match_db" < "$PACKAGE_DIR/tests/fixture-parts.sql"; sqlite3 "$match_db" "INSERT INTO session_part SELECT message_id, session_id, 99, 'text', NULL, 1, 1, '{bad' FROM session_part LIMIT 1;"; }
  match_found=$(SESH_DB="$match_db" SESH_CACHE_DIR="$fixture/match-cache-$match_layout" "$PACKAGE_DIR/bin/sesh" search quagga --archived --json)
  "$SESH_JQ" -e 'length == 1 and (.[0] | .excerpt == "…The QUAGGA answer" and .archived and (.title | length) == 132)' <<< "$match_found" > /dev/null || { echo "$match_layout: $match_found" >&2; exit 1; }
done
[ "$(SESH_DB="$match_db" SESH_CACHE_DIR="$fixture/match-cache" "$PACKAGE_DIR/bin/sesh" search quagga --json)" = '[]' ]
for match_query in '' 'dir:work' 'nothing matches this' 'Match'; do
  match_preview "$match_query"
  [ "$(sed -n 3p "$fixture/match.preview")" = 'later 300' ] || { echo "preview for '$match_query' does not start at the newest message" >&2; exit 1; }
done

# 14. A long single message renders without a SIGPIPE-blanked preview (P2).
seq 1 1000 | sed 's/^/longline /' > "$fixture/long.txt"
jq -Rn --rawfile t "$fixture/long.txt" '{type:"text",text:$t}' > "$fixture/long-part.json"
{
  echo "INSERT INTO session_v2 (id, directory, title, time_created, time_updated, time_archived) VALUES ('ses_long', '$two', 'Long', 2100000000000, 2100000000000, NULL);"
  echo "INSERT INTO fixture_message (id, session_id, time_created, time_updated, data) VALUES ('m-long', 'ses_long', 2100000000000, 2100000000000, '{\"role\":\"user\"}');"
  printf "INSERT INTO fixture_part (id, message_id, session_id, time_created, time_updated, data) VALUES ('p-long', 'm-long', 'ses_long', 2100000000000, 2100000000000, CAST(readfile('%s') AS TEXT));\n" "$fixture/long-part.json"
} > "$fixture/long.sql"
sqlite3 "$SESH_DB" < "$fixture/long.sql"
"$list" --refresh --state-dir "$p2_state" > /dev/null
"$preview" "$p2_state" 'ses_long' > "$fixture/long.preview"
grep -Fq 'longline 1000' "$fixture/long.preview"

# 15. A malformed session id never reaches SQL (P2).
inj_state="$fixture/inj-state"; mkdir -p "$inj_state"
bad_sid="ses_x' OR 1=1 --"
jq -cn --arg sid "$bad_sid" '{sessionId:$sid,cwd:"/tmp",title:"x"}' > "$inj_state/snapshot.jsonl"
"$preview" "$inj_state" "$bad_sid" > "$fixture/inj.preview"
[ "$(cat "$fixture/inj.preview")" = "(no transcript for this row)" ]

# 16. An empty store publishes an empty fresh snapshot and prunes caches (P2).
export SESH_DB="$fixture/opencode.db"
sqlite3 "$SESH_DB" "DELETE FROM fixture_part; DELETE FROM fixture_message; DELETE FROM session_v2;"
empty_state="$fixture/empty-state"
"$list" --refresh --state-dir "$empty_state" > /dev/null
[ "$(cat "$empty_state/status")" = fresh ]
[ ! -s "$empty_state/snapshot.jsonl" ]
[ ! -e "$SESH_CACHE_DIR/extractions/ses_alpha.json" ]
# An empty store must explain itself rather than render a blank screen.
"$list" --state-dir "$empty_state" | grep -Fq 'No sessions in this store'

# 17. The installer never replaces or removes a foreign launcher symlink (P2).
inst_home="$fixture/inst-home"; mkdir -p "$inst_home/bin" "$inst_home/fakebin"
printf '#!/bin/bash\n[ "${1:-}" = --version ] && echo 0.74.3\n' > "$inst_home/fakebin/fzf"
chmod +x "$inst_home/fakebin/fzf"
ln -s /bin/ls "$inst_home/bin/sesh"
if XDG_CONFIG_HOME="$inst_home/.config" HOME="$inst_home" PATH="$inst_home/fakebin:$PATH" bash "$PACKAGE_DIR/install.sh" --bin-dir "$inst_home/bin" --no-tool --no-tui > "$fixture/inst.out" 2>&1; then
  echo "installer replaced a foreign launcher" >&2; exit 1
fi
grep -Fq 'not a sesh install' "$fixture/inst.out"
[ "$(readlink "$inst_home/bin/sesh")" = /bin/ls ]
rm -f "$inst_home/bin/sesh"
XDG_CONFIG_HOME="$inst_home/.config" HOME="$inst_home" PATH="$inst_home/fakebin:$PATH" bash "$PACKAGE_DIR/install.sh" --bin-dir "$inst_home/bin" --no-tool --no-tui > /dev/null 2>&1
[ "$(readlink "$inst_home/bin/sesh")" = "$PACKAGE_DIR/bin/sesh" ]
rm -f "$inst_home/bin/sesh"; ln -s /bin/ls "$inst_home/bin/sesh"
XDG_CONFIG_HOME="$inst_home/.config" HOME="$inst_home" PATH="$inst_home/fakebin:$PATH" bash "$PACKAGE_DIR/install.sh" --bin-dir "$inst_home/bin" --uninstall > /dev/null 2>&1
[ -L "$inst_home/bin/sesh" ] && [ "$(readlink "$inst_home/bin/sesh")" = /bin/ls ] || { echo "uninstall removed a foreign launcher" >&2; exit 1; }

# 18. postinstall `--sync-panel` refreshes an existing panel (so npm upgrades
# are not stale) and is a no-op when no panel is installed.
sync_home="$fixture/sync-home"; mkdir -p "$sync_home"
XDG_CONFIG_HOME="$sync_home/.config" HOME="$sync_home" PATH="$inst_home/fakebin:$PATH" bash "$PACKAGE_DIR/install.sh" --sync-panel > "$fixture/sync-noop.out" 2>&1
grep -Fq 'not installed' "$fixture/sync-noop.out"
[ ! -e "$sync_home/.config/opencode/tui-plugins/sesh-panel/tui.tsx" ]
XDG_CONFIG_HOME="$sync_home/.config" HOME="$sync_home" PATH="$inst_home/fakebin:$PATH" bash "$PACKAGE_DIR/install.sh" --bin-dir "$sync_home/bin" --no-tool > /dev/null 2>&1
legacy_panel="$sync_home/.config/opencode/plugins/sesh-panel.tsx"
mkdir -p "$(dirname "$legacy_panel")"
printf '%s\n' 'export default { id: "sesh-panel", tui }' > "$legacy_panel"
XDG_CONFIG_HOME="$sync_home/.config" HOME="$sync_home" PATH="$inst_home/fakebin:$PATH" bash "$PACKAGE_DIR/install.sh" --bin-dir "$sync_home/bin" --no-tool > /dev/null 2>&1
[ ! -e "$legacy_panel" ]
printf '%s\n' '/** @jsxImportSource @opentui/solid */' 'foreign plugin' > "$legacy_panel"
XDG_CONFIG_HOME="$sync_home/.config" HOME="$sync_home" PATH="$inst_home/fakebin:$PATH" bash "$PACKAGE_DIR/install.sh" --bin-dir "$sync_home/bin" --no-tool > /dev/null 2>&1
grep -Fxq 'foreign plugin' "$legacy_panel"
panel="$sync_home/.config/opencode/tui-plugins/sesh-panel/tui.tsx"
[ -f "$panel" ]
cp "$panel" "$fixture/panel.orig"
printf '\n// stale marker\n' >> "$panel"
XDG_CONFIG_HOME="$sync_home/.config" HOME="$sync_home" SESH_FZF="$inst_home/fakebin/fzf" SESH_JQ="$SESH_JQ" SESH_SQLITE="$SESH_SQLITE" \
  bash "$PACKAGE_DIR/bin/sesh.sh" --check > "$fixture/check-stale.out" 2>&1 || true
grep -Fq 'out of date' "$fixture/check-stale.out"
XDG_CONFIG_HOME="$sync_home/.config" HOME="$sync_home" PATH="$inst_home/fakebin:$PATH" bash "$PACKAGE_DIR/install.sh" --sync-panel > "$fixture/sync.out" 2>&1
cmp -s "$panel" "$fixture/panel.orig" || { echo "sync-panel did not restore the panel" >&2; exit 1; }
grep -Fq 'restart opencode' "$fixture/sync.out"
XDG_CONFIG_HOME="$sync_home/.config" HOME="$sync_home" SESH_FZF="$inst_home/fakebin/fzf" SESH_JQ="$SESH_JQ" SESH_SQLITE="$SESH_SQLITE" \
  bash "$PACKAGE_DIR/bin/sesh.sh" --check > "$fixture/check-ok.out" 2>&1
grep -Fq 'sidebar panel is current' "$fixture/check-ok.out"

# --- UX regressions -------------------------------------------------------

# 19. The picker header names the effective scope, the session count and the
# snapshot status, so a scope toggle or a stale index is never silent.
add_session 'ses_h1' "$one" 'Header one' 2200000000000 2200000000000
add_part 'ses_h1' 'msg_h1' 'user' 'text' 'header body one' 2200000000000
add_session 'ses_h2' "$two" 'Header two' 2210000000000 2210000000000
add_part 'ses_h2' 'msg_h2' 'user' 'text' 'header body two' 2210000000000
add_session 'ses_harch' "$one" 'Header archived' 1600000000000 1600000100000 1600000200000
hdr_state="$fixture/hdr-state"
"$list" --refresh --state-dir "$hdr_state" > /dev/null
hdr=$("$list" --header --state-dir "$hdr_state")
case "$hdr" in *'all dirs'*) ;; *) echo "header omitted the global scope: $hdr" >&2; exit 1;; esac
case "$hdr" in *'2 sessions'*) ;; *) echo "header omitted the session count: $hdr" >&2; exit 1;; esac
case "$hdr" in *stale*|*unavailable*) echo "a fresh header claimed stale state: $hdr" >&2; exit 1;; esac
( cd "$one"; "$list" --refresh --state-dir "$hdr_state" --cwd > /dev/null )
case "$("$list" --header --state-dir "$hdr_state")" in *"$one"*) ;; *) echo "header omitted the scoped directory" >&2; exit 1;; esac
case "$("$list" --header --state-dir "$hdr_state" --archived)" in *'archived shown'*) ;; *) echo "header omitted the archived opt-in" >&2; exit 1;; esac

# 20. Archived rows are tagged in the list, and a query that matches nothing
# says so instead of rendering an empty screen.
"$list" --refresh --state-dir "$hdr_state" --archived > "$fixture/arch.tsv"
grep -Fq '· archived' "$fixture/arch.tsv"
"$list" --state-dir "$hdr_state" --query 'no-such-session-anywhere' > "$fixture/nomatch.tsv"
grep -Fq 'No sessions match' "$fixture/nomatch.tsv"
awk -F'\t' '$2 != "" { exit 1 }' "$fixture/nomatch.tsv"

# 21. A non-actionable selection leaves a one-shot notice that the reopened
# picker renders once and then clears.
notice_state="$fixture/notice-state"
"$list" --refresh --state-dir "$notice_state" > /dev/null
printf '%s' 'That row is a directory header, not a session.' > "$notice_state/action-notice"
"$list" --state-dir "$notice_state" > "$fixture/notice.tsv"
grep -Fq 'directory header, not a session' "$fixture/notice.tsv"
[ ! -e "$notice_state/action-notice" ]
"$list" --state-dir "$notice_state" > "$fixture/notice2.tsv"
grep -Fq 'directory header' "$fixture/notice2.tsv" && { echo "action notice was not consumed" >&2; exit 1; }

# 22. Needs-input triage: unanswered questions and stale running tools with
# no recent activity are listed; answered questions, fresh runs, plain
# sessions, and stale running tools whose session (or a direct child) has
# had recent message activity are not.
tool_msg() { # session msg tool status created
  local msg_json part_json
  msg_json=$("$SESH_JQ" -cn '{role:"assistant"}')
  part_json=$("$SESH_JQ" -cn --arg tool "$3" --arg status "$4" '{type:"tool",tool:$tool,state:{status:$status}}')
  sqlite3 "$SESH_DB" \
    "INSERT INTO fixture_message (id, session_id, time_created, time_updated, data) VALUES ('$2', '$1', $5, $5, '$msg_json');
     INSERT INTO fixture_part (id, message_id, session_id, time_created, time_updated, data) VALUES ('p-$2', '$2', '$1', $5, $5, '$part_json');"
}
now_ms=$(($(date +%s) * 1000))
recent=$((now_ms - 300000))
in_flight() { sqlite3 "$SESH_DB" "UPDATE session_v2 SET time_busy = 1600000100000, time_idle = NULL, time_suspended = 1600000100000 WHERE id = '$1';"; }
add_session 'ses_waitq' "$one" 'Waiting question' 1600000000000 1600000100000
sqlite3 "$SESH_DB" "UPDATE session_v2 SET parent_id = '' WHERE id = 'ses_waitq';"
add_part 'ses_waitq' 'msg_wq0' 'user' 'text' 'should I refactor' 1600000050000
tool_msg 'ses_waitq' 'msg_wq1' 'question' 'pending' 1600000100000
in_flight ses_waitq
add_session 'ses_waitok' "$one" 'Answered question' 1600000000000 1600000100000
add_part 'ses_waitok' 'msg_wo0' 'user' 'text' 'should I refactor' 1600000050000
tool_msg 'ses_waitok' 'msg_wo1' 'question' 'completed' 1600000060000
add_part 'ses_waitok' 'msg_wo2' 'user' 'text' 'yes do it' 1600000070000
add_session 'ses_waitstuck' "$two" 'Stuck run' 1600000000000 1600000100000
add_part 'ses_waitstuck' 'msg_ws0' 'user' 'text' 'run the migration' 1600000050000
tool_msg 'ses_waitstuck' 'msg_ws1' 'bash' 'running' 1600000100000
in_flight ses_waitstuck
add_session 'ses_runnow' "$two" 'Active run' $recent $recent
add_part 'ses_runnow' 'msg_rn0' 'user' 'text' 'keep working' $((recent - 60000))
tool_msg 'ses_runnow' 'msg_rn1' 'bash' 'running' $recent
in_flight ses_runnow
add_session 'ses_waitactive' "$two" 'Stuck but active' 1600000000000 1600000100000
add_part 'ses_waitactive' 'msg_wa0' 'user' 'text' 'start long job' 1600000050000
tool_msg 'ses_waitactive' 'msg_wa1' 'bash' 'running' 1600000100000
add_part 'ses_waitactive' 'msg_wa2' 'assistant' 'text' 'still working on it' $recent
in_flight ses_waitactive
add_session 'ses_waitparent' "$two" 'Stuck parent' 1600000000000 1600000100000
add_part 'ses_waitparent' 'msg_wp0' 'user' 'text' 'run the long job' 1600000050000
tool_msg 'ses_waitparent' 'msg_wp1' 'bash' 'running' 1600000100000
in_flight ses_waitparent
sqlite3 "$SESH_DB" "INSERT INTO session_v2 (id, directory, title, time_created, time_updated, time_archived, parent_id) VALUES ('ses_waitchild', '$two', 'Spawned subagent', 1600000000000, $recent, NULL, 'ses_waitparent');"
add_part 'ses_waitchild' 'msg_wc0' 'assistant' 'text' 'child progress update' $recent
# Same tool data in a session that has since gone idle is not in flight.
add_session 'ses_waitidle' "$two" 'Idle leftovers' 1600000000000 1600000100000
add_part 'ses_waitidle' 'msg_wi0' 'user' 'text' 'run it' 1600000050000
tool_msg 'ses_waitidle' 'msg_wi1' 'question' 'pending' 1600000100000
tool_msg 'ses_waitidle' 'msg_wi2' 'bash' 'running' 1600000100000
sqlite3 "$SESH_DB" "UPDATE session_v2 SET time_busy = 1600000100000, time_idle = 1600000200000, time_suspended = NULL WHERE id = 'ses_waitidle';"
# Crash leftover: still busy and suspended, old running tool, no activity.
add_session 'ses_waitcrash' "$two" 'Crash leftover' 1600000000000 1600000100000
add_part 'ses_waitcrash' 'msg_wk0' 'user' 'text' 'run it' 1600000050000
tool_msg 'ses_waitcrash' 'msg_wk1' 'bash' 'running' 1600000100000
sqlite3 "$SESH_DB" "UPDATE session_v2 SET time_busy = 1600000100000, time_idle = 1600000050000, time_suspended = 1600000100000 WHERE id = 'ses_waitcrash';"
waiting_ids="$("$PACKAGE_DIR/bin/sesh-waiting.sh" --json | "$SESH_JQ" -r 'map(.id) | sort | join(",")')"
[ "$waiting_ids" = 'ses_waitcrash,ses_waitq,ses_waitstuck' ] || { echo "waiting set wrong: $waiting_ids" >&2; exit 1; }
"$PACKAGE_DIR/bin/sesh-waiting.sh" --json | "$SESH_JQ" -e 'map(.reason) | sort == ["question","stuck","stuck"]' >/dev/null
"$PACKAGE_DIR/bin/sesh-waiting.sh" > "$fixture/waiting.txt"
grep -Fq 'Waiting question' "$fixture/waiting.txt"
grep -Fq 'Stuck run' "$fixture/waiting.txt"
grep -Fq 'Answered question' "$fixture/waiting.txt" && { echo "answered question flagged" >&2; exit 1; }
grep -Fq 'Active run' "$fixture/waiting.txt" && { echo "fresh run flagged" >&2; exit 1; }
grep -Fq 'Stuck but active' "$fixture/waiting.txt" && { echo "stuck run with recent activity flagged" >&2; exit 1; }
grep -Fq 'Stuck parent' "$fixture/waiting.txt" && { echo "stuck parent with recent child activity flagged" >&2; exit 1; }
grep -Fq 'Idle leftovers' "$fixture/waiting.txt" && { echo "idle session flagged" >&2; exit 1; }
grep -Fq 'Crash leftover' "$fixture/waiting.txt"

# A database without the in-flight columns falls back to the full scan.
legacy_db="$fixture/legacy-waiting.db"
cp "$SESH_DB" "$legacy_db"
sqlite3 "$legacy_db" "ALTER TABLE session_v2 DROP COLUMN time_busy; ALTER TABLE session_v2 DROP COLUMN time_idle; ALTER TABLE session_v2 DROP COLUMN time_suspended;"
legacy_ids="$(SESH_DB="$legacy_db" "$PACKAGE_DIR/bin/sesh-waiting.sh" --json | "$SESH_JQ" -r 'map(.id) | sort | join(",")')"
[ "$legacy_ids" = 'ses_waitcrash,ses_waitidle,ses_waitq,ses_waitstuck' ] || { echo "legacy waiting set wrong: $legacy_ids" >&2; exit 1; }

# Databases that keep assistant content in session_part give the same waiting
# set, search records and previews as inline content.
inline_db="$fixture/layout-inline.db"; parts_db="$fixture/layout-parts.db"
cp "$SESH_DB" "$inline_db"
sqlite3 "$inline_db" <<'SQL'
INSERT INTO session_v2 (id, directory, title, time_created, time_updated) VALUES ('ses_layout', '/work/layout', 'Layout', 1700000000000, 1700000000000);
INSERT INTO session_message VALUES
  ('msg_l1', 'ses_layout', 'user', 1, 1700000000000, 1700000000000, '{"text":"layout question"}'),
  ('msg_l2', 'ses_layout', 'assistant', 2, 1700000000000, 1700000000000, '{"content":[{"type":"reasoning","text":"LAYOUT_SECRET"},{"type":"text","text":"layoutreply one"},{"type":"tool","name":"shell","state":{"status":"completed","output":"LAYOUT_SECRET"}},{"type":"text","text":"layoutreply two"}]}');
SQL
cp "$inline_db" "$parts_db"
sqlite3 "$parts_db" < "$PACKAGE_DIR/tests/fixture-parts.sql"
[ "$(sqlite3 "$parts_db" "SELECT count(*) FROM session_message m, json_each(m.data, '\$.content')")" = 0 ]
parts_ids="$(SESH_DB="$parts_db" "$PACKAGE_DIR/bin/sesh-waiting.sh" --json | "$SESH_JQ" -r 'map(.id) | sort | join(",")')"
[ "$parts_ids" = "$waiting_ids" ] || { echo "parts waiting set wrong: $parts_ids" >&2; exit 1; }
for layout in inline parts; do
  layout_db="$fixture/layout-$layout.db"; layout_state="$fixture/state-$layout"
  SESH_DB="$layout_db" SESH_CACHE_DIR="$fixture/cache-$layout" "$list" --refresh --state-dir "$layout_state" > /dev/null
  [ "$(cat "$layout_state/status")" = fresh ]
  "$SESH_JQ" -s -e 'any(.[]; .sessionId == "ses_layout" and (.searchText | endswith(" layout question layoutreply one layoutreply two")))' "$layout_state/snapshot.jsonl" > /dev/null \
    || { echo "$layout layout: assistant text not indexed" >&2; exit 1; }
  SESH_DB="$layout_db" "$preview" "$layout_state" ses_layout > "$fixture/preview-$layout.txt"
  grep -Fq 'layoutreply two' "$fixture/preview-$layout.txt" || { echo "$layout layout: preview lacks replies" >&2; exit 1; }
done
grep -Fq 'LAYOUT_SECRET' "$fixture/preview-parts.txt" && { echo 'preview leaked non-text parts' >&2; exit 1; }
cmp "$fixture/preview-inline.txt" "$fixture/preview-parts.txt"
cmp "$fixture/state-inline/snapshot.jsonl" "$fixture/state-parts/snapshot.jsonl"
# A malformed part hides only itself.
sqlite3 "$parts_db" "INSERT INTO session_part SELECT message_id, session_id, -1, 'tool', NULL, 1, 1, '{bad' FROM session_part WHERE session_id = 'ses_waitq' LIMIT 1;"
[ "$(SESH_DB="$parts_db" "$PACKAGE_DIR/bin/sesh-waiting.sh" --json | "$SESH_JQ" -r 'map(.id) | sort | join(",")')" = "$waiting_ids" ]
# A failed layout probe is an error, never "nothing is waiting": prune relies on it.
cat > "$fixture/probe-fails" <<'SH'
#!/bin/sh
case "$*" in *sqlite_master*session_part*) exit 1 ;; esac
exec sqlite3 "$@"
SH
chmod +x "$fixture/probe-fails"
if SESH_SQLITE="$fixture/probe-fails" SESH_DB="$parts_db" "$PACKAGE_DIR/bin/sesh-waiting.sh" --json > /dev/null 2>&1; then
  echo 'failed layout probe reported an empty waiting set' >&2; exit 1
fi
# A snapshot published by a version that ignored session_part is rebuilt.
perl -pi -e 's/^sesh-manifest-\d+/sesh-manifest-1/' "$fixture/state-parts/input-manifest"
printf '{}\n' > "$fixture/state-parts/snapshot.jsonl"
touch "$fixture/state-parts/input-manifest"
SESH_DB="$parts_db" SESH_CACHE_DIR="$fixture/cache-parts" "$list" --refresh --state-dir "$fixture/state-parts" > /dev/null
cmp "$fixture/state-inline/snapshot.jsonl" "$fixture/state-parts/snapshot.jsonl"

# 23. Prune deletes stale sessions only: never pinned, waiting, fresh or
# already archived ones. Non-TTY runs need --yes; --dry-run changes nothing.
add_session 'ses_pruneold' "$one" 'Prune me' 1600000000000 1600000100000
sqlite3 "$SESH_DB" "UPDATE session_v2 SET parent_id = '' WHERE id = 'ses_pruneold';"
add_part 'ses_pruneold' 'msg_po0' 'user' 'text' 'old work' 1600000100000
add_session 'ses_prunepin' "$one" 'Pinned old' 1600000000000 1600000100000
add_part 'ses_prunepin' 'msg_pp0' 'user' 'text' 'pinned work' 1600000100000
"$pins" toggle-session ses_prunepin > /dev/null
add_session 'ses_prunenew' "$two" 'Fresh work' $recent $recent
add_part 'ses_prunenew' 'msg_pn0' 'user' 'text' 'fresh work' $recent
add_session 'ses_delold' "$two" 'Delete me' 1600000000000 1600000100000
add_part 'ses_delold' 'msg_do0' 'user' 'text' 'delete work' 1600000100000
sqlite3 "$SESH_DB" "INSERT INTO session_v2 (id, directory, title, time_created, time_updated, time_archived, parent_id) VALUES ('ses_childold', '$one', 'Fork child', 1600000000000, 1600000100000, NULL, 'ses_waitq');"
tool_msg 'ses_childold' 'msg_co1' 'question' 'pending' 1600000100000
prune="$PACKAGE_DIR/bin/sesh-prune.sh"
session_set() { sqlite3 "$SESH_DB" "SELECT id FROM session_v2 ORDER BY id;" | tr '\n' ','; }
before_prune=$(session_set)
"$prune" --older-than 30d --dry-run > "$fixture/prune-dry.txt"
grep -Fq 'ses_pruneold' "$fixture/prune-dry.txt"
grep -Fq 'ses_delold' "$fixture/prune-dry.txt"
for excluded in ses_prunepin ses_prunenew ses_waitq ses_waitstuck ses_childold ses_waitactive ses_waitparent; do
  grep -Fq "$excluded" "$fixture/prune-dry.txt" && { echo "prune listed $excluded" >&2; exit 1; }
done
[ "$(session_set)" = "$before_prune" ] || { echo "dry run deleted sessions" >&2; exit 1; }
if "$prune" --older-than 30d < /dev/null >/dev/null 2>&1; then
  echo "prune without --yes was not refused" >&2; exit 1
fi
"$prune" --older-than 30d --yes > /dev/null
exists() { sqlite3 "$SESH_DB" "SELECT count(*) FROM session_v2 WHERE id = '$1';"; }
[ "$(exists ses_pruneold)" = 0 ]
[ "$(exists ses_delold)" = 0 ]
for kept in ses_prunepin ses_prunenew ses_waitq ses_waitstuck ses_runnow ses_waitactive ses_waitparent; do
  [ "$(exists "$kept")" = 1 ] || { echo "prune deleted $kept" >&2; exit 1; }
done

# 24. Prune deletes through the opencode CLI stub from test 7.
add_session 'ses_delold2' "$two" 'Delete me too' 1600000000000 1600000100000
add_part 'ses_delold2' 'msg_do1' 'user' 'text' 'delete work two' 1600000100000
"$prune" --older-than 30d --yes > /dev/null
[ "$(sqlite3 "$SESH_DB" "SELECT count(*) FROM session_v2 WHERE id = 'ses_delold2';")" = 0 ]
[ "$(sqlite3 "$SESH_DB" "SELECT count(*) FROM session_v2 WHERE id = 'ses_prunepin';")" = 1 ]

# 24b. Candidates that change after the scan are skipped, not deleted.
race_ts=1600000100000
for r in a b c d e f g h; do
  race_ts=$((race_ts + 1))
  add_session "ses_race$r" "$two" "Race $r" 1600000000000 $race_ts
done
tool_msg 'ses_racef' 'msg_rf1' 'question' 'pending' 1600000100000
sqlite3 "$SESH_DB" "INSERT INTO session_v2 (id, directory, title, time_created, time_updated, time_archived, parent_id) VALUES ('ses_racekid', '$two', 'Race child', 1600000000000, 1600000100000, NULL, 'ses_raceh');"
cat > "$fixture/stubbin/opencode-race" <<EOF
#!/bin/bash
if [ "\$3" = ses_racea ]; then
  sqlite3 "$SESH_DB" "UPDATE session_v2 SET time_updated = $recent WHERE id = 'ses_raceb'; UPDATE session_v2 SET time_archived = $recent WHERE id = 'ses_racec';"
  "$pins" toggle-session ses_raced > /dev/null
  sqlite3 "$SESH_DB" "UPDATE session_v2 SET time_busy = 1600000100000, time_idle = NULL, time_suspended = 1600000100000 WHERE id = 'ses_racef';
    INSERT INTO fixture_message (id, session_id, time_created, time_updated, data) VALUES ('msg_rg1', 'ses_raceg', $recent, $recent, '{\"role\":\"assistant\"}');
    INSERT INTO fixture_message (id, session_id, time_created, time_updated, data) VALUES ('msg_rk1', 'ses_racekid', $recent, $recent, '{\"role\":\"assistant\"}');"
fi
exec "$fixture/stubbin/opencode" "\$@"
EOF
chmod +x "$fixture/stubbin/opencode-race"
race_out=$(SESH_OPENCODE="$fixture/stubbin/opencode-race" "$prune" --older-than 30d --yes 2>&1)
[ "$(exists ses_racea)" = 0 ] || { echo "race: first candidate kept" >&2; exit 1; }
[ "$(exists ses_racee)" = 0 ] || { echo "race: unchanged candidate kept" >&2; exit 1; }
for kept in ses_raceb ses_racec ses_raced ses_racef ses_raceg ses_raceh; do
  [ "$(exists "$kept")" = 1 ] || { echo "prune deleted changed session $kept" >&2; exit 1; }
  printf '%s' "$race_out" | grep -Fq "Skipped $kept" || { echo "prune did not report skipping $kept" >&2; exit 1; }
done
"$pins" toggle-session ses_raced > /dev/null
[ "$("$PACKAGE_DIR/bin/sesh-waiting.sh" --json --session ses_racef | "$SESH_JQ" 'length')" = 1 ]
[ "$("$PACKAGE_DIR/bin/sesh-waiting.sh" --json --session ses_waitq | "$SESH_JQ" 'length')" = 1 ]
[ "$("$PACKAGE_DIR/bin/sesh-waiting.sh" --json --session ses_prunenew | "$SESH_JQ" 'length')" = 0 ]
if "$PACKAGE_DIR/bin/sesh-waiting.sh" --json --session "x' OR 1=1 --" >/dev/null 2>&1; then
  echo "waiting --session accepted an invalid id" >&2; exit 1
fi

# 25. Cost digest groups assistant-message cost by directory and splits a
# recent window from lifetime, so a half-finished day is not inflated by a
# session's earlier history.
cost_msg() { # session msg cost created
  local data
  data=$("$SESH_JQ" -cn --argjson cost "$3" '{role:"assistant",cost:$cost,tokens:{input:10,output:20}}')
  sqlite3 "$SESH_DB" \
    "INSERT INTO fixture_message (id, session_id, time_created, time_updated, data) VALUES ('$2', '$1', $4, $4, '$data');"
}
today=$(( $(date +%s) * 1000 - 3600000 ))
old=$(( $(date +%s) * 1000 - 30 * 86400000 ))
cost_dir="$fixture/costdir"; mkdir -p "$cost_dir"
add_session 'ses_costA' "$cost_dir" 'Cost A' $today $today
cost_msg 'ses_costA' 'msg_ca1' 3 $today
cost_msg 'ses_costA' 'msg_ca2' 5 $old
add_session 'ses_costB' "$cost_dir" 'Cost B' $today $today
cost_msg 'ses_costB' 'msg_cb1' 2 $today
costs="$PACKAGE_DIR/bin/sesh-costs.sh"
"$costs" --json > "$fixture/costs.json"
"$SESH_JQ" -e --arg dir "$cost_dir" '
  (map(select(.directory == $dir)) | .[0]) as $r
  | ($r.window_cost == 5) and ($r.lifetime_cost == 10) and ($r.sessions == 2)
' "$fixture/costs.json" > /dev/null
"$costs" --days 0 --json | "$SESH_JQ" -e --arg dir "$cost_dir" '
  (map(select(.directory == $dir)) | .[0].window_cost == 0)' > /dev/null
if "$costs" --days x >/dev/null 2>&1; then echo "costs accepted a bad --days" >&2; exit 1; fi

sqlite3 "$SESH_DB" "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
INSERT INTO session SELECT * FROM session_v2 WHERE id = 'ses_costA';
INSERT INTO session (id, directory, title, time_created, time_updated, time_archived, parent_id) VALUES ('ses_costLegacy', '$cost_dir', 'Legacy cost', $today, $today, NULL, NULL);
INSERT INTO message VALUES ('msg_legacynew', 'ses_costLegacy', $today, '{\"role\":\"assistant\",\"cost\":4,\"tokens\":{\"input\":10,\"output\":20}}');
INSERT INTO message VALUES ('msg_legacyold', 'ses_costLegacy', $old, '{\"role\":\"assistant\",\"cost\":6}');
INSERT INTO message VALUES ('msg_duplicate', 'ses_costA', $today, '{\"role\":\"assistant\",\"cost\":100}');
INSERT INTO message VALUES ('msg_legacyuser', 'ses_costLegacy', $today, '{\"role\":\"user\",\"cost\":100}');"
"$costs" --json | "$SESH_JQ" -e --arg dir "$cost_dir" '
  (map(select(.directory == $dir)) | .[0]) as $r
  | ($r.window_cost == 9) and ($r.lifetime_cost == 20) and ($r.sessions == 3) and ($r.window_tokens == 90)
' > /dev/null
sqlite3 "$SESH_DB" "DROP TABLE message;"

# 26. Writes never touch the legacy V1 session table.
[ "$(sqlite3 "$SESH_DB" "SELECT count(*) FROM session WHERE id = 'ses_legacy' AND time_archived IS NULL AND title = 'Legacy only';")" = 1 ]

# 27. Search weighting: a title hit outranks a transcript-only hit, and the
# current project rises while a query is active. Pins still win outright.
rank_dir="$fixture/rankdir"; mkdir -p "$rank_dir" "$fixture/otherdir"
add_session 'ses_ranktitle' "$fixture/otherdir" 'penguin migration' 1700000200000 1700000200000
add_part 'ses_ranktitle' 'msg_rt0' 'user' 'text' 'unrelated body' 1700000200000
add_session 'ses_rankbody' "$fixture/otherdir" 'Unrelated' 1700000999999 1700000999999
add_part 'ses_rankbody' 'msg_rb0' 'user' 'text' 'penguin appears only here' 1700000999999
rank_state="$fixture/rank-state"
( cd "$rank_dir"; "$list" --refresh --state-dir "$rank_state" > /dev/null )
( cd "$rank_dir"; "$list" --state-dir "$rank_state" --query penguin > "$fixture/rank.tsv" )
rank_order=$(awk -F'\t' '$2 != "" { print $2 }' "$fixture/rank.tsv" | tr '\n' ',')
[ "$rank_order" = 'ses_ranktitle,ses_rankbody,' ] \
  || { echo "title hit did not outrank transcript hit: $rank_order" >&2; exit 1; }
# With the query cleared, recency wins again (the body session is newer).
# Scoped to these two ids: an earlier test leaves a session pinned, and pins
# legitimately float above recency.
( cd "$rank_dir"; "$list" --state-dir "$rank_state" > "$fixture/rank-none.tsv" )
rank_none=$(awk -F'\t' '$2 == "ses_rankbody" || $2 == "ses_ranktitle" { print $2 }' "$fixture/rank-none.tsv" | tr '\n' ',')
[ "$rank_none" = 'ses_rankbody,ses_ranktitle,' ] \
  || { echo "idle order not by recency: $rank_none" >&2; exit 1; }

# 28. Child sessions (spawned subagents) stay out of the visible picker
# snapshot; --archived opts them back in.
child_state="$fixture/child-state"
"$list" --refresh --state-dir "$child_state" > /dev/null
"$SESH_JQ" -s -e '([.[] | .sessionId] | index("ses_childold") | not)' "$child_state/snapshot.jsonl" >/dev/null
"$list" --refresh --state-dir "$child_state" --archived > /dev/null
"$SESH_JQ" -s -e '([.[] | .sessionId] | index("ses_childold") != null)' "$child_state/snapshot.jsonl" >/dev/null

# 29. Corrupt protection data must never be replaced or permit pruning.
cp "$SESH_PINS_FILE" "$fixture/pins-saved.json"
before_prune=$(session_set)
for corrupt in '{' 'null' '{}' '{"sessions":null,"directories":[]}' '{"sessions":[]}' '{"sessions":"bad","directories":[]}' '{"sessions":[42],"directories":[]}'; do
  printf '%s\n' "$corrupt" > "$SESH_PINS_FILE"
  if "$pins" toggle-session ses_alpha >/dev/null 2>&1; then echo 'corrupt pins accepted' >&2; exit 1; fi
  [ "$(cat "$SESH_PINS_FILE")" = "$corrupt" ]
  if "$prune" --yes >/dev/null 2>&1; then echo 'prune ignored corrupt pins' >&2; exit 1; fi
  [ "$(session_set)" = "$before_prune" ]
done
rm "$SESH_PINS_FILE"
ln -s "$fixture/missing-pins.json" "$SESH_PINS_FILE"
if "$pins" toggle-session ses_alpha >/dev/null 2>&1; then echo 'dangling pins symlink accepted' >&2; exit 1; fi
if "$prune" --yes >/dev/null 2>&1; then echo 'prune ignored dangling pins symlink' >&2; exit 1; fi
[ -L "$SESH_PINS_FILE" ] && [ ! -e "$fixture/missing-pins.json" ]
[ "$(session_set)" = "$before_prune" ]
rm "$SESH_PINS_FILE"
mv "$fixture/pins-saved.json" "$SESH_PINS_FILE"
cat > "$fixture/fail-waiting" <<EOF
#!/bin/bash
case "\$*" in *'AS reason'*) exit 1;; esac
exec "$SESH_SQLITE" "\$@"
EOF
chmod +x "$fixture/fail-waiting"
if SESH_SQLITE="$fixture/fail-waiting" "$prune" --yes >"$fixture/prune-waiting.log" 2>&1; then echo 'prune ignored waiting query failure' >&2; exit 1; fi
grep -Fq 'waiting-session protection unavailable' "$fixture/prune-waiting.log"
[ "$(session_set)" = "$before_prune" ]

# 30. Invalid caches are rebuilt, and early refresh exits release their lock.
printf '{}\n' > "$SESH_CACHE_DIR/extractions/ses_ranktitle.json"
"$list" --refresh --state-dir "$rank_state" >/dev/null
"$SESH_JQ" -e '.sessionId == "ses_ranktitle"' "$SESH_CACHE_DIR/extractions/ses_ranktitle.json" >/dev/null
if SESH_DB="$fixture/missing.db" "$list" --refresh --state-dir "$fixture/missing-state" >/dev/null; then echo 'missing database refresh succeeded' >&2; exit 1; fi
[ ! -e "$fixture/missing-state/refresh.lock" ]
for option in --limit --query --state-dir --wait-lock --selected-id; do
  if "$list" --state-dir "$rank_state" "$option" > /dev/null 2> "$fixture/arg-error"; then echo "accepted missing $option argument" >&2; exit 1; fi
  grep -Fq -- "$option requires an argument" "$fixture/arg-error"
done
for option in --limit --query; do
  if SESH_FZF="$fzf_stub" "$PACKAGE_DIR/bin/sesh.sh" "$option" >/dev/null 2> "$fixture/arg-error"; then echo "accepted missing picker $option argument" >&2; exit 1; fi
  grep -Fq -- "$option requires an argument" "$fixture/arg-error"
done
printf '{"scope":"","limit":-1}\n' > "$fixture/missing-state/settings.json"
if "$list" --state-dir "$fixture/missing-state" >/dev/null 2>&1; then echo 'invalid persisted limit accepted' >&2; exit 1; fi

# 31. A completed partial index is usable for selection, unlike a failed scan.
worker="$PACKAGE_DIR/bin/sesh-refresh-worker.sh"
for intervals in '00 10 30' '3 08 30' '3 10 99999999999999999999'; do
  # A nonexistent state dir also keeps a validation regression from starting a loop.
  SESH_WORKER_POLL="$intervals" "$worker" worker --state-dir "$fixture/no-worker-state" 2>"$fixture/poll-error" && exit 1
  grep -Fq 'invalid SESH_WORKER_POLL' "$fixture/poll-error"
done
wait_state="$fixture/wait-state"
"$worker" init --state-dir "$wait_state"
printf '1\n' > "$wait_state/worker-complete"
printf 'stale: transcript extraction incomplete; refresh to retry\n' > "$wait_state/status"
"$worker" wait --state-dir "$wait_state" --target 1 --timeout 1
printf 'stale: refresh worker scan failed\n' > "$wait_state/status"
if "$worker" wait --state-dir "$wait_state" --target 1 --timeout 1; then echo 'failed scan accepted' >&2; exit 1; fi

# 31b. Unchanged refreshes reuse the published snapshot.
add_session 'ses_fpa' "$one" 'FP alpha' 2300000000000 2300000000000
add_part 'ses_fpa' 'msg_fpa' 'user' 'text' 'fp alpha body' 2300000000000
add_session 'ses_fpb' "$two" 'FP beta' 1650000000000 1650000000000
add_part 'ses_fpb' 'msg_fpb' 'user' 'text' 'fp beta body' 1650000000000
fp="$fixture/fp-state"
fp_inode() { stat -c %i "$fp/snapshot.jsonl" 2>/dev/null || stat -f %i "$fp/snapshot.jsonl"; }
"$list" --refresh --state-dir "$fp" > /dev/null
ino=$(fp_inode)
[ -f "$fp/input-manifest" ]
[ "$fp/snapshot.jsonl" -ef "$fp/snapshot.published" ]
"$list" --refresh --state-dir "$fp" > "$fixture/fp.tsv"
[ "$(fp_inode)" = "$ino" ]
grep -Fq 'FP alpha' "$fixture/fp.tsv"
[ "$(cat "$fp/status")" = fresh ]
# --refresh-only renders nothing and leaves one-shot notices alone.
printf '%s' 'keep me' > "$fp/action-notice"
[ -z "$("$list" --refresh --refresh-only --state-dir "$fp")" ]
[ -f "$fp/action-notice" ]; rm -f "$fp/action-notice"
[ "$(fp_inode)" = "$ino" ]
# An in-place edit preserves the inode but invalidates the snapshot.
: > "$fp/snapshot.jsonl"
touch -t 203001010000 "$fp/snapshot.jsonl"
"$list" --refresh --state-dir "$fp" > "$fixture/fp.tsv"
grep -Fq 'FP alpha' "$fixture/fp.tsv"
ino=$(fp_inode)
# Pins at the same limit rebuild the ranking.
"$pins" toggle-session ses_fpb >/dev/null
"$list" --refresh --state-dir "$fp" > /dev/null
[ "$(fp_inode)" != "$ino" ]
"$SESH_JQ" -s -e '.[0].sessionId == "ses_fpb"' "$fp/snapshot.jsonl" >/dev/null
"$pins" toggle-session ses_fpb >/dev/null
"$list" --refresh --state-dir "$fp" > /dev/null
"$list" --refresh --state-dir "$fp" > /dev/null
ino=$(fp_inode)
# A message-only change (session row untouched) rebuilds.
add_part 'ses_fpa' 'msg_fp1' 'user' 'text' 'fastpathuniqueword' 1700000150000
"$list" --refresh --state-dir "$fp" > /dev/null
[ "$(fp_inode)" != "$ino" ]
"$list" --state-dir "$fp" --query fastpathuniqueword | grep -Fq 'FP alpha'
"$list" --refresh --state-dir "$fp" > /dev/null
ino=$(fp_inode)
# Missing or mutated extraction caches rebuild.
rm -f "$SESH_CACHE_DIR/extractions/ses_fpb.json"
"$list" --refresh --state-dir "$fp" > /dev/null
[ -f "$SESH_CACHE_DIR/extractions/ses_fpb.json" ]
[ "$(fp_inode)" != "$ino" ]
"$list" --refresh --state-dir "$fp" > /dev/null
ino=$(fp_inode)
"$SESH_JQ" -c '.fulltextLower = "mutatedcachetext"' "$SESH_CACHE_DIR/extractions/ses_fpb.json" > "$fixture/mut.json"
mv "$fixture/mut.json" "$SESH_CACHE_DIR/extractions/ses_fpb.json"
touch -t 203001010000 "$SESH_CACHE_DIR/extractions/ses_fpb.json"
"$list" --refresh --state-dir "$fp" > /dev/null
[ "$(fp_inode)" != "$ino" ]
touch -t 200001010000 "$SESH_CACHE_DIR/extractions/ses_fpb.json"
"$list" --state-dir "$fp" --query mutatedcachetext | grep -Fq 'FP beta'
# A failed stats query leaves the last snapshot in place and forces a retry.
"$list" --refresh --state-dir "$fp" > /dev/null
"$list" --refresh --state-dir "$fp" > /dev/null
ino=$(fp_inode)
cat > "$fixture/fail-stats.sh" <<'FAILSQL'
#!/bin/bash
case "$*" in *"GROUP BY session_id"*) exit 1;; esac
exec "$REAL_SQLITE" "$@"
FAILSQL
chmod +x "$fixture/fail-stats.sh"
if REAL_SQLITE=$SESH_SQLITE SESH_SQLITE="$fixture/fail-stats.sh" "$list" --refresh --state-dir "$fp" >/dev/null 2>&1; then echo 'failed stats query succeeded' >&2; exit 1; fi
[ "$(fp_inode)" = "$ino" ]
case "$(cat "$fp/status")" in stale:*) ;; *) echo 'failed stats left a fresh status' >&2; exit 1;; esac
"$list" --refresh --state-dir "$fp" > /dev/null
[ "$(cat "$fp/status")" = fresh ]
[ -f "$fp/input-manifest" ]
[ "$(fp_inode)" != "$ino" ]
# The worker asks for a render-free scan.
cat > "$fixture/stub-list.sh" <<'STUB'
#!/bin/bash
printf '%s\n' "$*" >> "$STUB_LOG"
STUB
chmod +x "$fixture/stub-list.sh"
stub_state="$fixture/stub-state"
"$worker" init --state-dir "$stub_state"
STUB_LOG="$fixture/stub.log" SESH_LIST="$fixture/stub-list.sh" "$worker" worker --state-dir "$stub_state" & stub_pid=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$fixture/stub.log" ] && break; sleep 0.5; done
kill "$stub_pid" 2>/dev/null || true; wait "$stub_pid" 2>/dev/null || true
grep -Fq -e '--refresh --refresh-only' "$fixture/stub.log"
sqlite3 "$SESH_DB" "DELETE FROM fixture_part WHERE session_id IN ('ses_fpa','ses_fpb'); DELETE FROM fixture_message WHERE session_id IN ('ses_fpa','ses_fpb'); DELETE FROM session_v2 WHERE id IN ('ses_fpa','ses_fpb');"

# 31c. Cold extraction spans multiple SQL chunks and batches file renames.
bt="$fixture/batch"; mkdir -p "$bt/bin"
bt_db="$bt/opencode.db"; bt_n=415
sqlite3 "$bt_db" < "$PACKAGE_DIR/tests/fixture-v2.sql"
{
  echo 'BEGIN;'
  for ((i = 1; i <= bt_n; i++)); do
    printf "INSERT INTO session_v2 (id, directory, title, time_created, time_updated, time_archived) VALUES ('ses_batch%d', '%s', 'Batch %d', %d, %d, NULL);\n" "$i" "$one" "$i" "$((1700000000000 + i))" "$((1700000000000 + i))"
    printf "INSERT INTO fixture_message (id, session_id, time_created, time_updated, data) VALUES ('msg_batch%d', 'ses_batch%d', %d, %d, '{\"role\":\"user\"}');\n" "$i" "$i" "$((1700000000000 + i))" "$((1700000000000 + i))"
    printf "INSERT INTO fixture_part (id, message_id, session_id, time_created, time_updated, data) VALUES ('p-batch%d', 'msg_batch%d', 'ses_batch%d', %d, %d, '{\"type\":\"text\",\"text\":\"batchword%d body\"}');\n" "$i" "$i" "$i" "$((1700000000000 + i))" "$((1700000000000 + i))" "$i"
  done
  echo 'COMMIT;'
} | sqlite3 "$bt_db"
bt_real_mv=$(command -v mv)
export BT_DIR="$bt" BT_REAL_MV="$bt_real_mv"
cat > "$bt/bin/mv" <<'MVWRAP'
#!/bin/bash
printf 'mv\n' >> "$BT_DIR/mv.log"
pub=0
for a in "$@"; do case "$a" in "$BT_DIR/cache/extractions"|"$BT_DIR/cache/extractions/") pub=1;; esac; done
if [ "$pub" = 1 ] && [ -n "${BT_GATE:-}" ]; then
  : > "$BT_DIR/gate-reached"
  for _ in $(seq 150); do [ -e "$BT_DIR/gate-release" ] && break; sleep 0.1; done
fi
if [ "$pub" = 1 ] && [ -e "$BT_DIR/fail-publish" ]; then exit 1; fi
exec "$BT_REAL_MV" "$@"
MVWRAP
chmod +x "$bt/bin/mv"
bt_ext="$bt/cache/extractions"
bt_list() { SESH_DB="$bt_db" SESH_CACHE_DIR="$bt/cache" PATH="$bt/bin:$PATH" "$list" --refresh --state-dir "$1" >/dev/null; }
bt_cache_count() { find "$bt_ext" -maxdepth 1 -name 'ses_batch*.json' 2>/dev/null | wc -l | tr -d ' '; }

# Fail the first rename. Staged records must be cleaned up on exit.
touch "$bt/fail-publish"; : > "$bt/mv.log"
if bt_list "$bt/s-fail" 2>/dev/null; then echo 'failed batch publication succeeded' >&2; exit 1; fi
[ "$(bt_cache_count)" = 0 ] || { echo "partial cache after failed publication: $(bt_cache_count)" >&2; exit 1; }
[ -z "$(find "$bt_ext" -maxdepth 1 \( -name '.batch.*' -o -name '*.json.??????' \) -print -quit 2>/dev/null)" ] || { echo 'staging leftovers after failure' >&2; exit 1; }
grep -Fq 'cache publication failed' "$bt/s-fail/status"
[ ! -e "$bt/s-fail/input-manifest" ]
rm -f "$bt/fail-publish"

# Successful retry: few mv calls, correct records, private modes.
: > "$bt/mv.log"
bt_list "$bt/s-cold"
bt_mvs=$(wc -l < "$bt/mv.log" | tr -d ' ')
[ "$bt_mvs" -lt 30 ] || { echo "cold refresh made $bt_mvs mv calls (expected < 30)" >&2; exit 1; }
[ "$(cat "$bt/s-cold/status")" = fresh ]
[ "$(bt_cache_count)" = "$bt_n" ] || { echo "expected $bt_n caches, found $(bt_cache_count)" >&2; exit 1; }
"$SESH_JQ" -s -e --argjson n "$bt_n" 'length == $n and all(.[]; .cacheSchema == 4 and .cacheSession == .sessionId and .cacheParts == 1 and (.fulltextLower | test("batchword[0-9]+ body")) and .source == "opencode" and .title != "")' "$bt_ext"/ses_batch*.json >/dev/null
"$SESH_JQ" -e '.sessionId == "ses_batch415" and (.fulltextLower | contains("batchword415 body")) and .cwd == $d' --arg d "$one" "$bt_ext/ses_batch415.json" >/dev/null
[ -z "$(find "$bt_ext" -maxdepth 1 -name 'ses_batch*.json' ! -perm 600 -print -quit)" ] || { echo 'cache file not mode 600' >&2; exit 1; }
[ "$(mode "$bt_ext")" = 700 ]
[ -z "$(find "$bt_ext" -maxdepth 1 -name '.batch.*' -print -quit)" ]
"$SESH_JQ" -s -e --argjson n "$bt_n" 'length == $n' "$bt/s-cold/snapshot.jsonl" >/dev/null

# Warm refresh from a fresh state dir reuses every cache untouched.
bt_before=$(cd "$bt_ext" && ls -li ses_batch*.json | cksum)
: > "$bt/mv.log"
bt_list "$bt/s-warm"
bt_after=$(cd "$bt_ext" && ls -li ses_batch*.json | cksum)
[ "$bt_before" = "$bt_after" ] || { echo 'warm refresh rewrote caches' >&2; exit 1; }
[ "$(wc -l < "$bt/mv.log" | tr -d ' ')" -lt 30 ]

# 31d. Concurrency, interruption, escaping, ln fallback and orphan cleanup.
bt_total=$((bt_n + 1))
rt_json=$("$SESH_JQ" -cn '{type:"text",text:"A\tB\nC\\D ÜNÏ 日本語 🙂 E\"Q \\U0041 \u001b[0m"}')
sqlite3 "$bt_db" "INSERT INTO session_v2 (id, directory, title, time_created, time_updated, time_archived) VALUES ('ses_batchrt', '$one', 'Round trip', 1700000999000, 1700000999000, NULL);
  INSERT INTO fixture_message (id, session_id, time_created, time_updated, data) VALUES ('msg_batchrt', 'ses_batchrt', 1700000999000, 1700000999000, '{\"role\":\"user\"}');
  INSERT INTO fixture_part (id, message_id, session_id, time_created, time_updated, data) VALUES ('p-batchrt', 'msg_batchrt', 'ses_batchrt', 1700000999000, 1700000999000, '$rt_json');"
bt_no_batch() { [ -z "$(find "$bt_ext" -maxdepth 1 -name '.batch.*' -print -quit 2>/dev/null)" ]; }

# Two pickers with separate state dirs publish into one cache; picker A is held
# at its publish rename while B completes, then A overwrites with equal data.
rm -rf "$bt/cache" "$bt/gate-reached" "$bt/gate-release"
BT_GATE=1 SESH_DB="$bt_db" SESH_CACHE_DIR="$bt/cache" PATH="$bt/bin:$PATH" "$list" --refresh --state-dir "$bt/s-a" >/dev/null 2>&1 & bt_a=$!
for _ in $(seq 100); do [ -e "$bt/gate-reached" ] && break; sleep 0.1; done
[ -e "$bt/gate-reached" ] || { echo 'picker A never reached publication' >&2; kill "$bt_a" 2>/dev/null; exit 1; }
bt_list "$bt/s-b"
[ "$(bt_cache_count)" = "$bt_total" ]
: > "$bt/gate-release"
wait "$bt_a" || { echo 'gated picker failed after overlap' >&2; exit 1; }
rm -f "$bt/gate-reached" "$bt/gate-release"
[ "$(cat "$bt/s-a/status")" = fresh ]
[ "$(cat "$bt/s-b/status")" = fresh ]
[ "$(bt_cache_count)" = "$bt_total" ]
bt_no_batch
cmp "$bt/s-a/snapshot.jsonl" "$bt/s-b/snapshot.jsonl"
"$SESH_JQ" -s -e --argjson n "$bt_total" 'length == $n and all(.[]; .cacheSchema == 4 and .cacheParts == 1)' "$bt_ext"/ses_batch*.json >/dev/null
[ -z "$(find "$bt_ext" -maxdepth 1 -name 'ses_batch*.json' ! -perm 600 -print -quit)" ]

# Tabs, newlines, backslashes, quotes and unicode survive the awk staging.
[ "$(wc -l < "$bt_ext/ses_batchrt.json" | tr -d ' ')" = 1 ]
"$SESH_JQ" -e --argjson part "$rt_json" '
  .fulltextLower == (("Round trip " + $part.text) | ascii_downcase)
  and .title == "Round trip" and .sessionId == "ses_batchrt"
' "$bt_ext/ses_batchrt.json" >/dev/null
for needle in $'A\tB\nC' 'C\D' 'ÜNÏ 日本語 🙂' 'E"Q' '\U0041' $'\033[0m'; do
  "$list" --state-dir "$bt/s-a" --query "$needle" > "$bt/hits"
  awk -F'\t' '$2 != "" { if ($2 != "ses_batchrt") exit 1; hits++ } END { if (hits != 1) exit 1 }' "$bt/hits"
done

# TERM while the publish rename is in flight: nothing is published, staging and
# the lock are cleaned up, the last snapshot survives, and a retry succeeds.
cp "$bt/s-a/snapshot.jsonl" "$bt/snap-before-term"
rm -rf "$bt/cache"
touch "$bt/fail-publish"
BT_GATE=1 SESH_DB="$bt_db" SESH_CACHE_DIR="$bt/cache" PATH="$bt/bin:$PATH" "$list" --refresh --state-dir "$bt/s-a" >/dev/null 2>&1 & bt_t=$!
for _ in $(seq 100); do [ -e "$bt/gate-reached" ] && break; sleep 0.1; done
[ -e "$bt/gate-reached" ] || { echo 'term picker never reached publication' >&2; kill "$bt_t" 2>/dev/null; exit 1; }
kill -TERM "$bt_t"
: > "$bt/gate-release"
bt_rc=0
wait "$bt_t" || bt_rc=$?
[ "$bt_rc" = 130 ] || { echo "expected TERM trap exit 130, got $bt_rc" >&2; exit 1; }
rm -f "$bt/fail-publish" "$bt/gate-reached" "$bt/gate-release"
[ "$(bt_cache_count)" = 0 ]
bt_no_batch
[ ! -e "$bt/s-a/refresh.lock" ]
[ ! -e "$bt/s-a/input-manifest" ]
cmp "$bt/s-a/snapshot.jsonl" "$bt/snap-before-term"
bt_list "$bt/s-a"
[ "$(cat "$bt/s-a/status")" = fresh ]
[ "$(bt_cache_count)" = "$bt_total" ]
[ -f "$bt/s-a/input-manifest" ]

# A failing hard link only costs the fast path; the next scan rebuilds and publishes it.
mkdir "$bt/lnfail"; printf '#!/bin/sh\nexit 1\n' > "$bt/lnfail/ln"; chmod +x "$bt/lnfail/ln"
SESH_DB="$bt_db" SESH_CACHE_DIR="$bt/cache" PATH="$bt/lnfail:$PATH" "$list" --refresh --state-dir "$bt/s-ln" >/dev/null
[ "$(cat "$bt/s-ln/status")" = fresh ]
[ ! -e "$bt/s-ln/input-manifest" ]
[ ! -e "$bt/s-ln/snapshot.published" ]
"$SESH_JQ" -s -e --argjson n "$bt_total" 'length == $n' "$bt/s-ln/snapshot.jsonl" >/dev/null
bt_list "$bt/s-ln"
[ -f "$bt/s-ln/input-manifest" ]
[ "$bt/s-ln/snapshot.jsonl" -ef "$bt/s-ln/snapshot.published" ]

# Only aged batch directories owned by a dead picker are reaped.
bt_old=200001010000
mkdir -p "$bt_ext/.batch.99999999.aaaaaa" "$bt_ext/.batch.99999997.bbbbbb" "$bt_ext/.batch.$$.cccccc" \
  "$bt_ext/.batch.unknown" "$bt_ext/.batch.99999999.short" "$bt/orphan-target"
printf '{}\n' > "$bt_ext/.batch.99999999.aaaaaa/ses_orphan.json"
printf 'keep\n' > "$bt/orphan-target/marker"
ln -s "$bt/orphan-target" "$bt_ext/.batch.99999999.dddddd"
for d in .batch.99999999.aaaaaa .batch.$$.cccccc .batch.unknown .batch.99999999.short; do touch -t "$bt_old" "$bt_ext/$d"; done
touch -h -t "$bt_old" "$bt_ext/.batch.99999999.dddddd"
bt_list "$bt/s-orphan"
[ ! -e "$bt_ext/.batch.99999999.aaaaaa" ] || { echo 'aged dead-pid batch was not reaped' >&2; exit 1; }
for d in .batch.99999997.bbbbbb .batch.$$.cccccc .batch.unknown .batch.99999999.short; do
  [ -d "$bt_ext/$d" ] || { echo "$d was removed" >&2; exit 1; }
done
[ -L "$bt_ext/.batch.99999999.dddddd" ] && [ -f "$bt/orphan-target/marker" ] || { echo 'batch symlink or its target was touched' >&2; exit 1; }
rm -rf "$bt_ext"/.batch.* "$bt/orphan-target"

# 32. Dead locks are never reclaimed, including by simultaneous contenders.
cp "$SESH_PINS_FILE" "$fixture/pins-before-lock.json"
mkdir "$SESH_PINS_FILE.lock" "$rank_state/refresh.lock"
printf '99999999\n' > "$SESH_PINS_FILE.lock/pid"
printf '99999999\n' > "$rank_state/refresh.lock/pid"
"$pins" toggle-session ses_locka >/dev/null 2>&1 & pin_a=$!
"$pins" toggle-session ses_lockb >/dev/null 2>&1 & pin_b=$!
"$list" --refresh --wait-lock 1 --state-dir "$rank_state" >/dev/null 2>&1 & list_pid=$!
"$PACKAGE_DIR/bin/sesh-delete.sh" --yes "$rank_state" ses_ranktitle </dev/null >/dev/null 2>&1 & delete_pid=$!
for contender in "$pin_a" "$pin_b" "$list_pid" "$delete_pid"; do
  if wait "$contender"; then echo 'dead-lock contender succeeded' >&2; exit 1; fi
done
cmp "$SESH_PINS_FILE" "$fixture/pins-before-lock.json"
[ "$(cat "$SESH_PINS_FILE.lock/pid")" = 99999999 ]
[ "$(cat "$rank_state/refresh.lock/pid")" = 99999999 ]
[ "$(session_set)" = "$before_prune" ]
rm "$SESH_PINS_FILE.lock/pid" "$rank_state/refresh.lock/pid"
rmdir "$SESH_PINS_FILE.lock" "$rank_state/refresh.lock"

# Agent tool contract checks (global store, filter-before-limit) need Node.
if command -v node >/dev/null 2>&1; then
  node "$PACKAGE_DIR/tests/agent-tool.mjs"
  node "$PACKAGE_DIR/tests/tui.mjs"
else
  echo "sesh tests: node not found; skipping agent tool and TUI data-layer checks" >&2
fi

echo "sesh tests passed"
