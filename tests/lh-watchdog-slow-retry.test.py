"""The watchdog's slow retry and temp clean-up (scripts/linked-helper/lh-watchdog.py).

Found 30 Nov 2026 on Joshua Tunstall's machine: his licence had run out, Linked Helper could not
open, and the watchdog restarted it every five minutes. Each start left ~32 Chromium temp folders
in /tmp, which filled by early afternoon and crashed the desktop - every day for 17 days.

Run: python3 tests/lh-watchdog-slow-retry.test.py
"""
import importlib.util
import os
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location(
    "lh_watchdog", os.path.join(HERE, "..", "scripts", "linked-helper", "lh-watchdog.py"))
wd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wd)

failures = 0


def check(name, fn):
    global failures
    try:
        fn()
        print("  ok  " + name)
    except AssertionError as e:
        failures += 1
        print("  FAIL " + name + "\n       " + str(e))


wd.FAILED_STARTS_FILE = os.path.join(tempfile.mkdtemp(), "failed.json")


def fresh():
    wd.clear_failed_starts()


def no_count_starts_at_once():
    fresh()
    assert wd.slow_retry_wait() == 0
    assert wd.failed_starts() == (0, 0.0)


def two_failures_still_every_cycle():
    fresh()
    wd.note_failed_start()
    wd.note_failed_start()
    assert wd.failed_starts()[0] == 2
    assert wd.slow_retry_wait() == 0


def three_failures_wait_an_hour():
    fresh()
    now = time.time()
    for _ in range(3):
        wd.note_failed_start(now)
    assert wd.slow_retry_wait(now + 300) > 3000, wd.slow_retry_wait(now + 300)
    assert wd.slow_retry_wait(now + 3601) == 0


def a_start_that_works_clears_it():
    fresh()
    for _ in range(5):
        wd.note_failed_start()
    wd.clear_failed_starts()
    assert wd.slow_retry_wait() == 0
    assert wd.failed_starts()[0] == 0


def a_broken_file_counts_as_none():
    with open(wd.FAILED_STARTS_FILE, "w") as f:
        f.write("not json")
    assert wd.failed_starts() == (0, 0.0)
    assert wd.slow_retry_wait() == 0


def temp_folders_cleared_old_only():
    # Point the patterns at a scratch dir by monkeypatching glob for this test.
    d = tempfile.mkdtemp()
    old = os.path.join(d, ".org.chromium.Chromium.abc")
    new = os.path.join(d, ".org.chromium.Chromium.xyz")
    scoped = os.path.join(d, "scoped_dir123")
    for p in (old, new, scoped):
        os.makedirs(p)
        open(os.path.join(p, "f"), "w").close()
    past = time.time() - 600
    os.utime(old, (past, past))
    os.utime(scoped, (past, past))
    real_glob = wd.glob.glob
    wd.glob.glob = lambda pat: real_glob(pat.replace("/tmp", d))
    try:
        assert wd.clear_lh_temp() == 2
    finally:
        wd.glob.glob = real_glob
    assert not os.path.exists(old) and not os.path.exists(scoped)
    assert os.path.exists(new)  # just made - left alone


print("lh-watchdog slow retry")
check("no failures - start straight away", no_count_starts_at_once)
check("two failed starts - still tries every cycle", two_failures_still_every_cycle)
check("three failed starts - waits an hour, then tries again", three_failures_wait_an_hour)
check("a start that works clears the count", a_start_that_works_clears_it)
check("an unreadable count file counts as no failures", a_broken_file_counts_as_none)
check("temp folders: old ones cleared, a fresh one left", temp_folders_cleared_old_only)
print("\nall passing" if not failures else f"\n{failures} FAILED")
raise SystemExit(1 if failures else 0)
