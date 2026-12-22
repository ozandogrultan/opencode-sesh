#!/usr/bin/env python3
"""Real fzf PTY regressions. All stores, homes and action commands are fixtures."""

import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shlex
import shutil
import signal
import sqlite3
import struct
import subprocess
import tempfile
import termios
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
FZF = os.environ.get("SESH_TEST_FZF") or shutil.which("fzf")


def fzf_supports_picker():
    if not FZF:
        return False
    try:
        out = subprocess.run(
            [FZF, "--version"], capture_output=True, text=True, timeout=10
        ).stdout
    except OSError:
        return False
    match = re.match(r"(\d+)\.(\d+)", out)
    return bool(match) and (int(match.group(1)), int(match.group(2))) >= (0, 73)


@unittest.skipUnless(
    fzf_supports_picker(), "picker tests need fzf >= 0.73 (or SESH_TEST_FZF)"
)
class PickerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="sesh-picker-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        for name in ("home", "cache", "tmp", "project", "bin"):
            (self.root / name).mkdir()
        self.db = self.root / "opencode.db"
        self.sql((ROOT / "tests/fixture-v2.sql").read_text())
        self.add_session("alpha", 20)
        self.add_session("beta", 10)
        self.env = dict(
            os.environ,
            HOME=str(self.root / "home"),
            XDG_CONFIG_HOME=str(self.root / "home/config"),
            XDG_CACHE_HOME=str(self.root / "home/cache"),
            XDG_DATA_HOME=str(self.root / "home/data"),
            XDG_BIN_HOME=str(self.root / "home/bin"),
            TMPDIR=str(self.root / "tmp"),
            SESH_DB=str(self.db),
            SESH_CACHE_DIR=str(self.root / "cache"),
            SESH_SQLITE=shutil.which("sqlite3"),
            SESH_JQ=shutil.which("jq"),
            SESH_GLOW="/nonexistent/glow",
            TERM="xterm-256color",
            FZF_DEFAULT_OPTS="",
            FZF_DEFAULT_OPTS_FILE="",
        )
        stub = self.root / "bin/opencode"
        stub.write_text(f"""#!{shutil.which("python3")}
import json, os, sqlite3, sys
from pathlib import Path
root = Path({str(self.root)!r})
if sys.argv[1:] == ['--version']:
    print('1.18.30'); sys.exit(0)
with (root / 'actions').open('a') as out:
    out.write(json.dumps(dict(args=sys.argv[1:], cwd=os.getcwd())) + '\\n')
if sys.argv[1:3] == ['api', 'session.fork']:
    print(json.dumps(dict(data=dict(id='ses_forked'))))
if sys.argv[1:3] == ['session', 'delete']:
    with sqlite3.connect(root / 'opencode.db') as db:
        db.execute('DELETE FROM session_v2 WHERE id = ?', (sys.argv[3],))
if sys.argv[1:3] == ['api', 'session.update']:
    if (root / 'update-fail').exists():
        sys.exit(1)
    sid, body = sys.argv[4].split('=', 1)[1], json.loads(sys.argv[6])
    with sqlite3.connect(root / 'opencode.db') as db:
        if 'title' in body:
            db.execute('UPDATE session_v2 SET title = ?, time_updated = time_updated + 1 WHERE id = ?', (body['title'], sid))
        if 'archived' in body:
            db.execute('UPDATE session_v2 SET time_archived = ?, time_updated = time_updated + 1 WHERE id = ?', (5 if body['archived'] else None, sid))
""")
        stub.chmod(0o700)
        self.env["SESH_OPENCODE"] = str(stub)
        self.env["PATH"] = str(self.root / "bin") + os.pathsep + os.environ["PATH"]
        self.pid = None
        self.fd = None
        self.screen = b""
        self.addCleanup(self.stop)

    def sql(self, sql):
        with sqlite3.connect(self.db) as db:
            db.executescript(sql)

    def add_session(self, name, updated):
        with sqlite3.connect(self.db) as db:
            db.execute(
                "INSERT INTO session_v2 (id, directory, title, time_created, time_updated) VALUES (?, ?, ?, 1, ?)",
                (
                    "ses_" + name,
                    str(self.root / "project"),
                    "auth " + name,
                    updated * 1000,
                ),
            )

    def add_message(self, session, role, seq, data):
        with sqlite3.connect(self.db) as db:
            db.execute(
                "INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    f"msg_{session}{seq}",
                    "ses_" + session,
                    role,
                    seq,
                    seq * 1000,
                    seq * 1000,
                    json.dumps(data),
                ),
            )

    def contents(self, name):
        path = self.root / name
        return path.read_text() if path.exists() else ""

    def start(
        self, *args, ready=b"auth beta", selection_steps=b"\x0e\x0e", fzf_args=()
    ):
        self.assertTrue(FZF, "fzf >= 0.73.0 is required (or set SESH_TEST_FZF)")
        # Instrument only observation events; production keys/reloads stay intact.
        wrapper = self.root / "bin/fzf"
        wrapper.write_text(f"""#!/bin/bash
if [ "${{1:-}}" != --version ]; then
  printf '%s\\n' "$*" >> {shlex.quote(str(self.root / "invocations"))}
  exec {shlex.quote(FZF)} "$@" {shlex.join(fzf_args)} \\
    --bind {shlex.quote("load:+execute-silent(printf '%s\\n' {6} >> " + shlex.quote(str(self.root / "loads")) + ")")} \\
    --bind {shlex.quote("focus:execute-silent(printf '%s\\n' {6} > " + shlex.quote(str(self.root / "focus")) + ")")}
fi
exec {shlex.quote(FZF)} "$@"
""")
        wrapper.chmod(0o700)
        self.env["SESH_FZF"] = str(wrapper)
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 120, 0, 0))
            out = os.open(self.root / "stdout", os.O_WRONLY | os.O_CREAT, 0o600)
            os.dup2(out, 1)
            os.chdir(self.root / "project")
            os.execve(
                ROOT / "bin/sesh.sh", [str(ROOT / "bin/sesh.sh"), *args], self.env
            )
        self.until(lambda: ready in self.screen)
        if selection_steps:
            self.key(selection_steps)
            self.until(lambda: self.contents("focus").strip() == "ses_beta")

    def pump(self):
        if self.fd is not None and select.select([self.fd], [], [], 0.05)[0]:
            try:
                data = os.read(self.fd, 65536)
                self.screen += data
                if b"\x1b[6n" in data:
                    os.write(self.fd, b"\x1b[1;1R")
            except OSError:
                pass

    def until(self, condition, timeout=18):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.pump()
            if condition():
                return
        self.fail("Timed out; screen tail: " + repr(self.screen[-2500:]))

    def key(self, data):
        try:
            os.write(self.fd, data)
        except OSError:
            # The child may already have exited (e.g. --print); teardown still
            # needs to be safe to call.
            pass

    def settle(self, seconds=0.5):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.pump()

    def stop(self):
        if self.pid:
            # Signal the picker, whose trap reaps its worker; fzf gets Escape.
            self.key(b"\x1b")
            os.kill(self.pid, signal.SIGTERM)
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                self.pump()
                if os.waitpid(self.pid, os.WNOHANG)[0]:
                    break
            else:
                os.kill(self.pid, signal.SIGKILL)
                os.waitpid(self.pid, 0)
            os.close(self.fd)
            self.pid = self.fd = None

    def actions(self):
        return [json.loads(line) for line in self.contents("actions").splitlines()]

    def reorder(self):
        self.add_session("gamma", 30)
        self.sql(
            "UPDATE session_v2 SET title = 'auth beta changed', time_updated = 40000 WHERE id = 'ses_beta'"
        )
        self.until(
            lambda: b"auth gamma" in self.screen and b"auth beta changed" in self.screen
        )
        self.assertEqual(self.contents("loads").splitlines()[-1], "ses_beta")

    def test_resume_tracks_identity_and_preserves_query_on_return(self):
        self.start("--query", "auth")
        self.reorder()
        self.key(b"\r")
        self.until(lambda: len(self.contents("invocations").splitlines()) == 2)
        self.assertEqual(
            self.actions(),
            [
                dict(
                    args=["--session", "ses_beta"],
                    cwd=os.path.realpath(str(self.root / "project")),
                )
            ],
        )
        self.assertIn("--query=auth ", self.contents("invocations").splitlines()[1])

    def test_space_enters_query_instead_of_opening_preview(self):
        self.start("--query", "auth")
        self.key(b" ")
        self.settle()
        self.key(b"\r")
        self.until(lambda: len(self.contents("invocations").splitlines()) == 2)
        self.assertIn("--query=auth  ", self.contents("invocations").splitlines()[1])

    def test_scope_toggle_waits_for_busy_refresh_lock(self):
        self.start()
        settings = next((self.root / "tmp").glob("sesh.*/settings.json"))
        lock = settings.parent / "refresh.lock"

        def acquire():
            try:
                lock.mkdir()
            except FileExistsError:
                return False
            (lock / "pid").write_text(str(os.getpid()) + "\n")
            return True

        self.until(acquire)
        try:
            self.key(b"\x07")
            self.settle(0.5)
            self.assertEqual(json.loads(settings.read_text())["scope"], "")
        finally:
            (lock / "pid").unlink()
            lock.rmdir()
        self.until(
            lambda: (
                json.loads(settings.read_text())["scope"]
                == os.path.realpath(self.root / "project")
            )
        )

    def test_partial_transcript_index_does_not_block_resume(self):
        wrapper = self.root / "bin/sqlite-partial"
        wrapper.write_text(f"""#!/bin/bash
case "$*" in *json_object*) exit 1;; esac
exec {shlex.quote(self.env["SESH_SQLITE"])} "$@"
""")
        wrapper.chmod(0o700)
        self.env["SESH_SQLITE"] = str(wrapper)
        self.start(selection_steps=b"\x0e\x0e\x0e")
        self.key(b"\r")
        self.until(lambda: len(self.contents("invocations").splitlines()) == 2)
        self.assertEqual(
            self.actions(),
            [
                dict(
                    args=["--session", "ses_beta"],
                    cwd=os.path.realpath(self.root / "project"),
                )
            ],
        )

    def test_delete_tracks_identity(self):
        self.start()
        self.reorder()
        self.key(b"\x18")
        # Deletion is irreversible, so the picker asks before dispatching it.
        self.until(lambda: b"[y/N]" in self.screen)
        self.assertFalse(self.actions())
        self.key(b"y")
        self.until(lambda: bool(self.actions()))
        self.assertEqual(self.actions()[0]["args"], ["session", "delete", "ses_beta"])
        self.until(lambda: b"Selected session is no longer available" in self.screen)
        with sqlite3.connect(self.db) as db:
            self.assertEqual(
                db.execute("SELECT id FROM session_v2 ORDER BY id").fetchall(),
                [("ses_alpha",), ("ses_gamma",)],
            )
            self.assertEqual(
                db.execute("SELECT id FROM session").fetchall(), [("ses_legacy",)]
            )

    def test_delete_can_be_cancelled(self):
        self.start()
        self.key(b"\x18")
        self.until(lambda: b"[y/N]" in self.screen)
        self.key(b"n")
        self.settle(0.5)
        self.assertEqual(self.actions(), [])
        with sqlite3.connect(self.db) as db:
            self.assertEqual(
                db.execute("SELECT id FROM session_v2 ORDER BY id").fetchall(),
                [("ses_alpha",), ("ses_beta",)],
            )

    def test_rename_key_prompts_and_updates(self):
        self.start()
        self.key(b"\x12")  # Ctrl-R
        self.until(lambda: b"New title" in self.screen)
        self.assertIn(b"Current title: auth beta", self.screen)
        self.key(b"\r")
        self.until(lambda: b"title was not changed" in self.screen)
        self.key(b"x")  # dismisses the pause
        self.settle(0.5)
        self.assertEqual(self.actions(), [])
        self.screen = b""
        self.key(b"\x12")
        self.until(lambda: b"New title" in self.screen)
        title = 'auth "renamed" \u00fcn\u00ef'
        self.key(title.encode() + b"\r")
        self.until(lambda: bool(self.actions()))
        args = self.actions()[0]["args"]
        self.assertEqual(
            args[:4], ["api", "session.update", "--param", "sessionID=ses_beta"]
        )
        self.assertEqual(json.loads(args[5]), {"title": title})

    def interrupt_prompt(self, key, prompt):
        self.start()
        self.screen = b""
        self.key(key)
        self.until(lambda: prompt in self.screen)
        self.settle(0.3)
        self.screen = b""
        self.key(b"\x03")  # Ctrl-C
        self.until(lambda: b"all dirs" in self.screen)
        self.settle(1)
        self.assertEqual(os.waitpid(self.pid, os.WNOHANG), (0, 0))
        self.assertEqual(self.actions(), [])
        # The interrupt must not fire once fzf returns the next selection.
        self.key(b"\r")
        self.until(lambda: bool(self.actions()))
        self.assertEqual(self.actions()[0]["args"], ["--session", "ses_beta"])

    def test_interrupted_rename_prompt_keeps_the_picker(self):
        self.interrupt_prompt(b"\x12", b"New title")

    def test_interrupted_delete_prompt_keeps_the_picker(self):
        self.interrupt_prompt(b"\x18", b"[y/N]")

    def test_failed_update_releases_the_lock_before_pausing(self):
        (self.root / "update-fail").touch()
        self.start()
        self.screen = b""
        self.key(b"\x0f")  # Ctrl-O
        self.until(lambda: b"Press any key" in self.screen)
        self.assertIn(b"could not update the session", self.screen)
        self.until(
            lambda: not list((self.root / "tmp").glob("*/refresh.lock")), timeout=5
        )
        self.key(b"x")

    def test_rename_waits_for_a_running_refresh(self):
        self.start()
        state = next((self.root / "tmp").glob("*/snapshot.jsonl")).parent
        self.screen = b""
        self.key(b"\x12")  # Ctrl-R
        self.until(lambda: b"New title" in self.screen)
        lock = state / "refresh.lock"
        self.until(lambda: self.take_lock(lock))
        self.key(b"kept title\r")
        self.settle(1.5)
        self.assertEqual(self.actions(), [])
        lock.rmdir()
        self.until(lambda: bool(self.actions()))
        self.assertEqual(
            json.loads(self.actions()[0]["args"][5]), {"title": "kept title"}
        )

    def take_lock(self, lock):
        try:
            lock.mkdir()
            return True
        except FileExistsError:
            return False

    def test_archive_says_how_to_restore(self):
        self.start()
        self.screen = b""
        self.key(b"\x0f")  # Ctrl-O
        self.until(lambda: b"Archived. To restore" in self.screen)

    def test_archive_key_archives_then_restores(self):
        self.start("--archived")
        for expected in (True, False):
            count = len(self.actions())
            self.key(b"\x0f")  # Ctrl-O
            self.until(lambda: len(self.actions()) > count)
            self.assertEqual(
                json.loads(self.actions()[-1]["args"][5]), {"archived": expected}
            )
            self.settle(1)

    def disappearance(self, final=False):
        self.start("--query", "auth")
        self.sql(
            "DELETE FROM session_v2"
            if final
            else "DELETE FROM session_v2 WHERE id = 'ses_beta'"
        )
        self.until(lambda: b"Selected session is no longer available" in self.screen)
        self.assertEqual(self.contents("loads").splitlines()[-1], "ses_beta")
        self.key(b"\x18")
        self.settle(0.5)
        self.assertEqual(self.actions(), [])
        self.key(b"\x06")
        self.until(lambda: len(self.contents("invocations").splitlines()) == 2)
        self.assertEqual(self.actions(), [])
        self.assertIn("--query=auth ", self.contents("invocations").splitlines()[1])

    def test_disappeared_selection_cannot_delete_or_fork_neighbor(self):
        self.disappearance()

    def test_final_session_disappearance_is_non_actionable(self):
        self.disappearance(final=True)

    def test_preview_opens_at_match_and_follows_query(self):
        self.add_message("beta", "user", 1, {"text": "the needle question"})
        for seq in range(2, 260):
            self.add_message("beta", "user", seq, {"text": f"later {seq}"})
        self.start("--query", "needle")
        self.key(b"\x10")
        self.until(lambda: b"1 matching message" in self.screen)
        self.assertNotIn(b"later 259", self.screen)
        # fzf ignores input while a tracked reload is in flight.
        for key in [b"\x7f"] * 6 + [b"b", b"e"]:
            self.key(key)
            self.settle()
        self.until(lambda: b"later 259" in self.screen)

    def test_sessions_appear_without_waiting_for_a_tick(self):
        began = time.monotonic()
        self.start(selection_steps=None)
        self.assertLess(time.monotonic() - began, 2.5)

    def test_typing_during_reloads_loses_no_keys(self):
        log = self.root / "query"
        # Slow renders make every reload overlap the next key.
        slow_jq = self.root / "bin/slow-jq"
        slow_jq.write_text(
            f'#!/bin/sh\nsleep 0.05\nexec {shlex.quote(self.env["SESH_JQ"])} "$@"\n'
        )
        slow_jq.chmod(0o700)
        self.env["SESH_JQ"] = str(slow_jq)
        self.start(
            fzf_args=["--bind", f"ctrl-t:execute-silent(printf %s {{q}} > {log})"]
        )
        self.settle(4)  # past a tick, which leaves the current row tracked
        for word in ("alphabet", "betamax", "authentic"):
            for key in word:
                self.key(key.encode())
                self.settle(0.11)
            self.settle(1)
            self.key(b"\x14")
            self.until(lambda: self.contents("query") == word, timeout=3)
            self.key(b"\x15")
            self.settle(1)

    def test_typing_keeps_the_selected_session(self):
        self.add_session("beta2", 5)
        self.start()
        # Filters out the row above, so the selection moves up a line.
        for key in b"beta":
            self.key(bytes([key]))
            self.settle(0.15)
        self.settle(1)
        self.key(b"\r")
        self.until(lambda: self.actions())
        self.assertEqual(self.actions()[0]["args"], ["--session", "ses_beta"])

    def test_enter_right_after_typing_resumes_the_selected_session(self):
        self.add_session("beta2", 5)
        self.start()
        self.key(b"b")
        self.settle(0.1)
        self.key(b"\r")
        self.until(lambda: self.actions())
        self.assertEqual(self.actions()[0]["args"], ["--session", "ses_beta"])

    def test_double_click_resumes_the_clicked_session(self):
        self.start()
        self.settle(1)
        # fzf gives double-click the Enter binding. Alpha is on line 5.
        click = b"\x1b[<0;12;5M\x1b[<0;12;5m"
        self.key(click)
        self.settle(0.1)
        self.key(click)
        self.until(lambda: self.actions(), timeout=8)
        self.assertEqual(self.actions()[0]["args"], ["--session", "ses_alpha"])

    def test_accept_before_load_takes_the_selected_session(self):
        # fzf can handle a key after it swaps in a reloaded list and before
        # `load` moves the cursor. Without the load binding that window stays open.
        self.add_session("beta2", 5)
        self.start(fzf_args=["--bind", "load:execute-silent(:)"])
        for key, fork in ((b"\r", False), (b"\x06", True)):
            # Filtering out the row above leaves beta2 under the cursor.
            loads = len(self.contents("loads").splitlines())
            self.key(b"b")
            self.until(lambda: len(self.contents("loads").splitlines()) > loads)
            self.assertEqual(self.contents("loads").splitlines()[-1], "ses_beta2")
            self.key(key)
            resumed = "ses_forked" if fork else "ses_beta"
            self.until(
                lambda: (
                    self.actions()
                    and self.actions()[-1]["args"] == ["--session", resumed]
                )
            )
            if fork:
                self.assertIn("sessionID=ses_beta", self.actions()[-2]["args"])
                break
            # The reopened picker, back on the unfiltered list.
            self.until(lambda: len(self.contents("invocations").splitlines()) == 2)
            self.settle(1)
            self.key(b"\x15")
            self.settle(1)
            self.key(b"\x0e\x0e")
            self.until(lambda: self.contents("focus").strip() == "ses_beta")

    def test_list_swapped_while_accepting_keeps_the_chosen_session(self):
        self.add_session("beta2", 5)
        applying, release = self.root / "applying", self.root / "release"
        # Holds the reload for "b" until Enter has read the old list.
        awk = self.root / "bin/awk"
        awk.write_text(f"""#!/bin/sh
case "$*" in *ENVIRON*)
    : > {shlex.quote(str(applying))}
    while [ ! -f {shlex.quote(str(release))} ]; do sleep 0.02; done;;
esac
exec {shlex.quote(shutil.which("awk"))} "$@"
""")
        awk.chmod(0o700)
        # Then lets fzf swap the new list in while the Enter command runs.
        shell = self.root / "bin/slow-accept"
        shell.write_text(f"""#!/bin/sh
case "$2" in *" accept "*) : > {shlex.quote(str(release))}; sleep 1;; esac
exec /bin/bash "$@"
""")
        shell.chmod(0o700)
        self.env["SHELL"] = str(shell)
        self.start()
        self.key(b"b")
        self.until(applying.exists)
        self.key(b"\r")
        self.until(lambda: self.actions())
        self.assertTrue(release.exists(), "the reload was never released")
        self.assertEqual(self.actions()[0]["args"], ["--session", "ses_beta"])

    def test_position_waits_for_the_list_it_was_computed_for(self):
        state = self.root / "state"
        state.mkdir()
        row = "unknown\tses_{0}\tunknown\t{0}\t/\tses_{0}\n"
        (state / "rows-applied").write_text(row.format("beta") + row.format("beta2"))

        def position(cursor, selected, count=2):
            return subprocess.run(
                [
                    str(ROOT / "bin/sesh-refresh-worker.sh"),
                    "position",
                    "--state-dir",
                    str(state),
                    "--selected-id",
                    selected,
                ],
                env=dict(self.env, FZF_POS=str(cursor), FZF_MATCH_COUNT=str(count)),
                capture_output=True,
                text=True,
                check=True,
            ).stdout

        (state / "position").write_text("1\tses_beta")
        # An earlier reload's load: beta is still second in the list on screen.
        self.assertEqual(position(2, "ses_beta"), "")
        # The user moved down in that longer list.
        self.assertEqual(position(2, "ses_beta2", count=3), "")
        self.assertEqual(position(2, "ses_beta2"), "pos(1)")
        self.assertFalse((state / "position").exists())

    @unittest.skipUnless(shutil.which("dash"), "needs dash")
    def test_list_reloads_with_dash_and_awkward_paths(self):
        tmp = self.root / "tmp d'é (1) +2"
        tmp.mkdir()
        self.env.update(TMPDIR=str(tmp), SHELL=shutil.which("dash"), LC_ALL="C")
        self.start()
        self.key(b"b")
        self.settle(1.5)
        self.key(b"\r")
        self.until(lambda: self.actions())
        self.assertEqual(self.actions()[0]["args"], ["--session", "ses_beta"])

    def test_ctrl_f_accepts_as_fork(self):
        self.start("--query", "auth", "--print")
        self.key(b"\x06")
        self.until(lambda: "ses_beta" in self.contents("stdout"))
        self.assertEqual(
            self.contents("stdout"), f"ses_beta\t{self.root / 'project'}\tfork\n"
        )

    def test_explicit_fork_with_enter(self):
        self.start("--fork", "--query", "auth")
        self.key(b"\r")
        self.until(lambda: len(self.actions()) >= 2)
        self.assertEqual(
            self.actions()[0]["args"],
            ["api", "session.fork", "--param", "sessionID=ses_beta", "-d", "{}"],
        )
        self.assertEqual(self.actions()[1]["args"], ["--session", "ses_forked"])

    def test_fork_failure_reports_stderr(self):
        stub = self.root / "bin/opencode"
        stub.write_text(f"""#!{shutil.which("python3")}
import sys
if sys.argv[1:] == ['--version']:
    print('1.18.30'); sys.exit(0)
if sys.argv[1:3] == ['api', 'session.fork']:
    sys.stderr.write('fork failed: permission denied\\n')
    sys.exit(1)
""")
        stub.chmod(0o700)
        self.start("--fork", "--query", "auth")
        self.key(b"\r")
        self.until(lambda: b"could not fork the session" in self.screen)
        self.until(lambda: b"permission denied" in self.screen)

    def test_literal_ctrl_f_query_does_not_fork(self):
        self.sql("UPDATE session_v2 SET title = 'ctrl-f auth ' || id")
        # Keep the initial titles recognizable to the PTY readiness check.
        self.sql(
            "UPDATE session_v2 SET title = 'ctrl-f auth beta' WHERE id = 'ses_beta'"
        )
        self.start("--query", "ctrl-f", "--print")
        self.key(b"\r")
        self.until(lambda: "ses_beta" in self.contents("stdout"))
        self.assertEqual(
            self.contents("stdout"), f"ses_beta\t{self.root / 'project'}\n"
        )

    def test_header_reports_scope_and_status(self):
        self.start()
        self.until(lambda: b"all dirs" in self.screen and b"sessions" in self.screen)

    def transcript_search(self, role, data, query):
        self.add_message("beta", role, 1, data)
        self.start("--print", "--query", query, selection_steps=b"\x0e")
        self.key(b"\r")
        self.until(lambda: "ses_beta" in self.contents("stdout"))
        self.assertEqual(
            self.contents("stdout"), f"ses_beta\t{self.root / 'project'}\n"
        )

    def test_v2_user_transcript_search(self):
        self.transcript_search("user", {"text": "v2userneedle"}, "v2userneedle")

    def test_v2_assistant_transcript_search(self):
        self.transcript_search(
            "assistant",
            {
                "content": [
                    {"type": "reasoning", "text": "hiddenreasoningneedle"},
                    {"type": "text", "text": "v2assistantneedle"},
                    {
                        "type": "tool",
                        "name": "shell",
                        "state": {"status": "completed", "output": "hiddentoolneedle"},
                    },
                ]
            },
            "v2assistantneedle",
        )

    def test_v2_nontext_transcript_is_not_searchable(self):
        self.add_message(
            "beta",
            "assistant",
            1,
            {
                "content": [
                    {"type": "reasoning", "text": "hiddenneedle"},
                    {
                        "type": "tool",
                        "name": "shell",
                        "state": {"status": "completed", "output": "hiddenneedle"},
                    },
                ]
            },
        )
        self.start(
            "--print",
            "--query",
            "hiddenneedle",
            ready=b"No sessions match",
            selection_steps=b"",
        )
        self.key(b"\r")
        self.until(lambda: len(self.contents("invocations").splitlines()) == 2)
        self.assertEqual(self.contents("stdout"), "")
        self.assertEqual(self.actions(), [])

    def test_pin_shortcuts_persist_without_accepting(self):
        self.start()
        pins = self.root / "home/data/sesh/pins.json"
        self.key(b"\x13")  # Ctrl-S pins the selected session.
        self.until(
            lambda: (
                pins.exists() and "ses_beta" in json.loads(pins.read_text())["sessions"]
            )
        )
        self.settle(0.5)  # Let fzf finish the bound reload before the next key.
        self.key(b"\x04")  # Ctrl-D pins its directory.
        self.until(
            lambda: (
                str(self.root / "project")
                in json.loads(pins.read_text())["directories"]
            )
        )
        self.settle(0.5)
        self.assertFalse(self.actions())
        self.key(b"\x13")
        self.until(lambda: "ses_beta" not in json.loads(pins.read_text())["sessions"])

    def test_print_json_reports_identity_and_fork(self):
        self.start("--query", "auth", "--print", "--json")
        self.key(b"\x06")
        self.until(lambda: "ses_beta" in self.contents("stdout"))
        self.assertEqual(
            json.loads(self.contents("stdout")),
            {"sessionId": "ses_beta", "cwd": str(self.root / "project"), "fork": True},
        )


class WorkerBackoffTests(unittest.TestCase):
    """Idle polling of bin/sesh-refresh-worker.sh against a stub list script."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="sesh-worker-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.state = self.root / "state"
        stub = self.root / "list.py"
        stub.write_text(
            f"""#!{shutil.which("python3")}
import os, sys, time
state = sys.argv[sys.argv.index('--state-dir') + 1]
with open(state + '/scans', 'a') as out:
    out.write('%.3f\\n' % time.time())
if os.path.exists(state + '/stub-fail'):
    sys.exit(1)
if os.path.exists(state + '/stub-change') or not os.path.exists(state + '/snapshot.jsonl'):
    if os.path.exists(state + '/stub-change'):
        os.unlink(state + '/stub-change')
    with open(state + '/snap.tmp', 'w') as out:
        out.write(str(time.time()))
    os.rename(state + '/snap.tmp', state + '/snapshot.jsonl')
with open(state + '/status', 'w') as out:
    out.write('fresh\\n')
"""
        )
        stub.chmod(0o700)
        self.worker = str(ROOT / "bin/sesh-refresh-worker.sh")
        self.env = dict(
            os.environ,
            SESH_LIST=str(stub),
            SESH_JQ=shutil.which("jq") or "jq",
            SESH_WORKER_POLL="30 30 30"
            if self._testMethodName == "test_term_interrupts_long_idle_wait"
            else "1 2 5",
        )
        subprocess.run(
            [self.worker, "init", "--state-dir", str(self.state)],
            env=self.env,
            check=True,
        )
        self.proc = subprocess.Popen(
            [self.worker, "worker", "--state-dir", str(self.state)],
            env=self.env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(self.stop)

    def stop(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
                self.fail("worker did not stop on TERM")

    def scans(self):
        path = self.state / "scans"
        return [float(x) for x in path.read_text().split()] if path.exists() else []

    def until(self, condition, what, timeout=30):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if condition():
                return
            time.sleep(0.05)
        self.fail("timed out waiting for " + what)

    def gaps(self):
        scans = self.scans()
        return [b - a for a, b in zip(scans, scans[1:])]

    def request(self):
        return subprocess.run(
            [self.worker, "request", "--state-dir", str(self.state)],
            env=self.env,
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()

    def settle_slow(self):
        self.until(lambda: any(g >= 4.5 for g in self.gaps()), "slow interval")

    def test_term_interrupts_long_idle_wait(self):
        self.until(
            lambda: (self.state / "worker-complete").read_text().strip() == "1",
            "initial scan",
        )
        time.sleep(0.25)
        self.proc.terminate()
        self.proc.wait(timeout=1)
        for name in ("worker.pid", "worker-wake", "worker-snapshot.mark"):
            self.assertFalse((self.state / name).exists(), name)

    def test_backoff_then_fast_to_slow(self):
        self.settle_slow()
        gaps = self.gaps()
        slow = next(i for i, g in enumerate(gaps) if g >= 4.5)
        self.assertTrue(all(g < 1.6 for g in gaps[:2]), gaps)
        self.assertTrue(any(1.5 <= g < 3.5 for g in gaps[:slow]), gaps)

    def test_malformed_request_recovers(self):
        self.until(lambda: len(self.scans()) >= 1, "initial scan")
        (self.state / "worker-request").write_text("invalid\n")
        self.until(lambda: len(self.scans()) >= 2, "scan after invalid request")
        self.assertEqual(self.request(), "1")
        self.until(lambda: len(self.scans()) >= 3, "recovery scan")
        self.assertIsNone(self.proc.poll())

    def test_change_and_failure_reset_backoff(self):
        self.settle_slow()
        for flag in ("stub-change", "stub-fail"):
            self.until(lambda: self.gaps()[-1] >= 4.5, "slow gap before " + flag)
            (self.state / flag).write_text("")
            count = len(self.scans())
            self.until(lambda: len(self.scans()) > count, flag + " scan", 8)
            if flag == "stub-fail":
                self.until(
                    lambda: (self.state / "status").read_text().startswith("stale:"),
                    "failed scan status",
                )
                (self.state / flag).unlink()
            count = len(self.scans())
            self.until(lambda: len(self.scans()) > count, "scan after " + flag, 8)
            self.assertLess(self.gaps()[-1], 1.6, flag)

    def test_request_wakes_idle_worker_and_resets_backoff(self):
        self.settle_slow()
        self.until(lambda: self.gaps()[-1] >= 4.5, "fresh slow wait")
        count = len(self.scans())
        time.sleep(0.5)
        start = time.time()
        target = self.request()
        self.until(lambda: len(self.scans()) > count, "woken scan", 3)
        self.assertLess(self.scans()[count] - start, 1.0)
        subprocess.run(
            [
                self.worker,
                "wait",
                "--state-dir",
                str(self.state),
                "--target",
                target,
                "--timeout",
                "5",
            ],
            env=self.env,
            check=True,
        )
        self.until(lambda: len(self.scans()) > count + 1, "post-request scan", 4)
        self.assertLess(self.scans()[count + 1] - self.scans()[count], 1.6)

    def test_stale_wakes_do_not_busy_loop_and_cleanup(self):
        self.settle_slow()
        self.until(lambda: self.gaps()[-1] >= 4.5, "fresh slow wait")
        count = len(self.scans())
        # Wake notifications with no new request must not trigger scans.
        fd = os.open(self.state / "worker-wake", os.O_RDWR)
        os.write(fd, b"\n" * 5)
        os.close(fd)
        time.sleep(2)
        self.assertEqual(len(self.scans()), count)
        self.proc.terminate()
        self.proc.wait(5)
        for name in ("worker.pid", "worker-wake", "worker-snapshot.mark"):
            self.assertFalse((self.state / name).exists(), name)


if __name__ == "__main__":
    unittest.main(verbosity=2)
