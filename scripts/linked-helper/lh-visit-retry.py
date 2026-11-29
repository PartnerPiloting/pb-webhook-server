#!/usr/bin/env python3
"""A failed profile visit gets another go - and Guy is told about anyone who never gets through.

WHY (Guy, 29 Nov 2026): on the night of 28-29 Nov, 8 of 13 visits to Guy's own connections failed with
Linked Helper's error 650030 "Cannot navigate to profile - failed to extract person data from top
card". The next evening the very same 8 people all worked, nothing changed in between. What the log
showed: Linked Helper reaches a profile by SEARCHING for the person (the Connections page search box,
or LinkedIn's own search bar) and clicking through. For stretches of about 20 minutes it could not type
into either box, fell back to opening the profile's link directly, and after a direct load it cannot
read the page. Roland's machine - same size, same Linked Helper - did 62 of 62 in the same days, so
this is not the size of the machine. We do not know what starts a bad stretch, and Linked Helper's
fallback is theirs to fix. So the outcome is made certain HERE instead:

  every person either reaches Wingguy with their profile, or Guy gets an email naming them.

Left alone, Linked Helper marks the person Failed and never tries them again, and after four failures
in a row it stops the step for four hours ("TooManyErrors") - which is how one bad 20 minutes cost a
whole night.

WHAT ONE RUN DOES (cron, every 5 minutes; every step is quick, nothing waits in a loop). It reads
Linked Helper's own record of the visit step of the two campaigns that visit people the client
already knows, and for each person whose LATEST visit failed with 650030:

  1. ANOTHER GO - once WAIT_MIN minutes have passed since the failure (a bad stretch must be over
     first: a retry inside it fails again, and every attempt opens the person's profile), put them
     back in the queue with Linked Helper's own Retry. They go again later the same night if the
     campaign's hours allow, otherwise the next night.
  2. THREE MISSES - after MAX_TRIES failures, stop, and tell the server once
     (POST <REPORT_URL>/visit-misses). The server emails Guy their name. Nobody is silently missing.

  and for the step itself:

  3. A BAD STRETCH - when the step's last two visits both failed, hold the step until WAIT_MIN
     minutes after the newer one. That costs two people a first attempt rather than a night, and it
     replaces Linked Helper's own four-hour stop with a half-hour one.

How many times someone has failed is COUNTED FROM LINKED HELPER'S RECORD, not remembered here: it
keeps every attempt as its own row (a retry makes a new step version), so a lost state file cannot
give anyone extra goes. The state file only remembers what THIS script already did about a given
failure, so nothing is done twice.

  lh-visit-retry.py            one run (cron as root, */5)
  lh-visit-retry.py --dry-run  say what it would do; change nothing, report nothing

Config, /etc/linked-helper-machine.conf:
  VISIT_RETRY=on               switched on for this machine. Absent = this script does nothing.
  REPORT_URL, REPORT_SECRET    the machine's door on the server (already there for the watchdog)
"""
import calendar
import fcntl
import importlib.util
import json
import os
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
# The campaigns that visit people the client already knows (services/leadCampaign.js knows the names).
CAMPAIGNS = ("My own connections", "Connections from your searches")
STATE = "/var/lib/lh-visit-retry.json"
LOCK = "/run/lh-visit-retry.lock"
OWN_HOLD = "/var/lib/lh-own-connections-hold.json"
TOPUP_HOLD = "/home/%s/.wingguy-topup-hold.json"

NAVIGATION_FAILED = 650030     # "Cannot navigate to profile" - the only failure worth another go
WAIT_MIN = 30                  # the bad stretches of 29 Nov lasted about 20 minutes
MAX_TRIES = 3                  # failures before Guy is told and the person is left alone
SPELL_FAILS = 2                # this many failures in a row = a bad stretch has started
SPELL_FRESH_MIN = 30           # ...if the newest of them is no older than this
LOOKBACK_DAYS = 21             # how far back attempts are counted
FAILED_LIST = 4                # Linked Helper's number for a step's Failed list
KEEP_STATE_DAYS = 45


def say(*a):
    print(time.strftime("%Y-%m-%dT%H:%M:%S%z"), "visit-retry:", *a, flush=True)


def load(name, filename):
    for d in ("/usr/local/bin", HERE, "/usr/local/share/linked-helper/campaigns"):
        p = os.path.join(d, filename)
        if os.path.exists(p):
            spec = importlib.util.spec_from_file_location(name, p)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            return mod
    raise RuntimeError(filename + " not found beside this script")


def read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            v = json.load(f)
        return v if isinstance(v, dict) else None
    except Exception:
        return None


def write_json(path, value):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(value, f)
    os.replace(tmp, path)


# ------------------------------------------------------------------ pure (tested)

def epoch(iso):
    """Linked Helper's '2026-11-28T19:05:20.589Z' -> seconds. None for anything else."""
    try:
        return calendar.timegm(time.strptime(str(iso)[:19], "%Y-%m-%dT%H:%M:%S"))
    except Exception:
        return None


def is_miss(row):
    return row.get("result") != 1 and row.get("code") == NAVIGATION_FAILED


def key_of(action_id, person_id):
    return "%s:%s" % (action_id, person_id)


def plan_people(rows, state, now):
    """rows: every attempt of one step in the lookback - {id, action_id, person_id, result, code, at}
    (at = seconds). Returns (retry, give_up): lists of {key, action_id, person_id, result_id, tries, at}.

    Only the person's LATEST attempt decides. A success, or a failure of another kind (the profile is
    gone, say), ends it. `tries` counts the 650030 failures in the lookback, so it survives a lost
    state file."""
    by_person = {}
    for r in sorted(rows, key=lambda r: r["id"]):
        by_person.setdefault((r["action_id"], r["person_id"]), []).append(r)
    done_retry = state.get("requeued") or {}
    done_report = state.get("reported") or {}
    retry, give_up = [], []
    for (action_id, person_id), attempts in by_person.items():
        last = attempts[-1]
        if not is_miss(last) or last.get("at") is None:
            continue
        tries = sum(1 for a in attempts if is_miss(a))
        k = key_of(action_id, person_id)
        item = {"key": k, "action_id": action_id, "person_id": person_id, "result_id": last["id"],
                "tries": tries, "at": last["at"]}
        if tries >= MAX_TRIES:
            if done_report.get(k) != last["id"]:
                give_up.append(item)
        elif done_retry.get(k) != last["id"] and now - last["at"] >= WAIT_MIN * 60:
            retry.append(item)
    return retry, give_up


def plan_hold(rows, action, state, now):
    """A bad stretch: the step's last SPELL_FAILS attempts all failed and the newest is fresh. Returns
    {until, result_id} when the step should be held until WAIT_MIN after that failure, else None.

    It also undoes Linked Helper's own four-hour "TooManyErrors" stop: that leaves the step starting
    LATER than our half hour, and the same call brings it forward. A hold already made for this
    failure, or a step already starting at (or near) the right time, is left alone."""
    last = sorted(rows, key=lambda r: (r.get("at") or 0, r["id"]))[-SPELL_FAILS:]
    if len(last) < SPELL_FAILS or not all(is_miss(r) for r in last):
        return None
    newest = last[-1]
    if newest.get("at") is None or now - newest["at"] > SPELL_FRESH_MIN * 60:
        return None
    until = newest["at"] + WAIT_MIN * 60
    if (state.get("held") or {}).get(str(action["id"])) == newest["id"]:
        return None
    start = epoch(action.get("startAt"))
    if start is not None and abs(start - until) <= 60:
        return None
    return {"until": until, "result_id": newest["id"]}


def tidy(state, now):
    """Forget what is too old to matter, so the file never grows."""
    cutoff = now - KEEP_STATE_DAYS * 86400
    seen = state.get("seen") or {}
    for name in ("requeued", "reported"):
        book = state.get(name) or {}
        for k in [k for k in book if (seen.get(k) or now) < cutoff]:
            book.pop(k, None)
            seen.pop(k, None)
        state[name] = book
    state["seen"] = {k: v for k, v in seen.items() if k in state["requeued"] or k in state["reported"]}
    return state


# ------------------------------------------------------------------ Linked Helper (read-only)

def busy_elsewhere(c):
    user = c.get("LH_USER", "lh")
    if os.path.exists(TOPUP_HOLD % user):
        return "a campaign top-up is collecting"
    if os.path.exists(OWN_HOLD):
        return "the nightly own-connections read is running"
    return None


def visit_steps(lhc, con):
    """The visit step of each campaign we look after, where the campaign exists and is not archived."""
    out = []
    for r in lhc.campaign_rows(con):
        if r["name"] not in CAMPAIGNS or r["is_archived"]:
            continue
        try:
            d, act = lhc.campaign_action(con, int(r["id"]), "VisitAndExtract")
        except Exception:
            continue
        row = con.execute("SELECT startAt, postpone_reason FROM actions WHERE id = ?", (int(act["id"]),)).fetchone()
        out.append({"id": int(act["id"]), "campaign_id": int(r["id"]), "campaign": r["name"],
                    "paused": bool(r["is_paused"]), "startAt": row["startAt"] if row else None,
                    "postpone_reason": row["postpone_reason"] if row else None})
    return out


def attempts(con, action_id, now):
    since = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now - LOOKBACK_DAYS * 86400))
    rows = con.execute(
        "SELECT ar.id, ar.person_id, ar.result, ar.created_at, "
        "  (SELECT f.code FROM action_result_flags f WHERE f.action_result_id = ar.id LIMIT 1) AS code "
        "FROM action_results ar JOIN action_versions av ON av.id = ar.action_version_id "
        "WHERE av.action_id = ? AND ar.created_at >= ? ORDER BY ar.id", (action_id, since)).fetchall()
    return [{"id": int(r["id"]), "action_id": action_id, "person_id": int(r["person_id"]),
             "result": int(r["result"]), "code": r["code"], "at": epoch(r["created_at"])} for r in rows]


def who(con, person_id):
    """A link and, when Linked Helper has one, a name - for the email to Guy."""
    slug = con.execute("SELECT external_id FROM person_external_ids WHERE person_id = ? AND type_group = 'public' "
                       "ORDER BY id DESC LIMIT 1", (person_id,)).fetchone()
    name = None
    try:
        r = con.execute("SELECT first_name, last_name FROM person_mini_profile WHERE person_id = ? LIMIT 1",
                        (person_id,)).fetchone()
        if r:
            name = " ".join(x for x in (r["first_name"], r["last_name"]) if x).strip() or None
    except Exception:
        pass
    return {"slug": slug["external_id"] if slug else None, "name": name}


# ------------------------------------------------------------------ the server

def report_misses(c, people, dry):
    if dry:
        say("dry run: would tell the server about", json.dumps(people)[:400])
        return True
    url = (c.get("REPORT_URL") or "").rstrip("/")
    secret = c.get("REPORT_SECRET") or ""
    if not url or not secret:
        say("cannot report: REPORT_URL / REPORT_SECRET missing from the machine config")
        return False
    req = urllib.request.Request(url + "/visit-misses", data=json.dumps({"people": people}).encode(), method="POST",
                                 headers={"x-lh-machine-secret": secret, "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return bool(json.loads(r.read().decode()).get("ok"))


# ------------------------------------------------------------------ one run

def main():
    dry = "--dry-run" in sys.argv[1:]
    lhc = load("lh_campaigns", "lh-campaigns.py")
    c = lhc.conf()
    if not dry and (c.get("VISIT_RETRY") or "").strip().lower() not in ("on", "yes", "1", "true"):
        return 0                                   # switched off on this machine - silent, every 5 minutes
                                                   # (a dry run changes nothing, so it always answers)
    lock = open(LOCK, "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return 0
    state = read_json(STATE) or {}
    for name in ("requeued", "reported", "held", "seen"):
        state.setdefault(name, {})
    now = time.time()
    rc = 0
    with lhc.db(c) as con:
        li, _ = lhc.li_account_db_id(con, c)
        steps = visit_steps(lhc, con)
        work = []
        for step in steps:
            rows = attempts(con, step["id"], now)
            retry, give_up = plan_people(rows, state, now)
            hold = plan_hold(rows, step, state, now)
            for item in give_up:
                item.update(who(con, item["person_id"]))
            work.append((step, retry, give_up, hold, len(lhc.queue_rows(con, step["id"]))))
    busy = busy_elsewhere(c)
    for step, retry, give_up, hold, queued in work:
        label = "%r (step %d)" % (step["campaign"], step["id"])
        try:
            if hold and not busy:
                when = time.strftime("%H:%M", time.localtime(hold["until"]))
                if dry:
                    say("dry run: would hold", label, "until", when, "- its last %d visits failed" % SPELL_FAILS)
                else:
                    topup = load("lh_topup", "lh-topup.py")
                    r = topup.live_call_js(lhc, c, "people.actions.postponeAction", "[%d, new Date(%d), %s, %d]" % (
                        step["id"], int(hold["until"] * 1000), json.dumps("Manually"), int(li)))
                    if r.get("ok"):
                        state["held"][str(step["id"])] = hold["result_id"]
                        say("bad stretch on", label, "- its last %d visits failed; held until" % SPELL_FAILS, when)
                    else:
                        say("could not hold", label, "-", str(r.get("error"))[:160], "(tried again next run)")
                        rc = 1
            if retry and not busy:
                ids = [i["person_id"] for i in retry]
                if dry:
                    say("dry run: would give", len(ids), "person(s) another go on", label, ids)
                else:
                    r = lhc.live_call(c, "people.actions.retryPeople", [step["id"], {
                        "request": {"liAccount": int(li), "actionCollectionType": FAILED_LIST},
                        "type": "people", "filter": ids}])
                    if r.get("ok"):
                        time.sleep(2)
                        with lhc.db(c) as con:
                            after = len(lhc.queue_rows(con, step["id"]))
                        for i in retry:
                            state["requeued"][i["key"]] = i["result_id"]
                            state["seen"][i["key"]] = now
                        say("%d person(s) back in the queue of %s (go %s of %d); queue %d -> %d" % (
                            len(ids), label, "/".join(sorted({str(i["tries"] + 1) for i in retry})), MAX_TRIES, queued, after))
                        if after - queued != len(ids):
                            say("WARNING: expected the queue to grow by %d, it grew by %d" % (len(ids), after - queued))
                    else:
                        say("could not re-queue on", label, "-", str(r.get("error"))[:160], "(tried again next run)")
                        rc = 1
            if give_up:
                people = [{"slug": i.get("slug"), "name": i.get("name"), "campaign": step["campaign"], "tries": i["tries"],
                           "last_failed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(i["at"]))} for i in give_up]
                if report_misses(c, people, dry):
                    if not dry:
                        for i in give_up:
                            state["reported"][i["key"]] = i["result_id"]
                            state["seen"][i["key"]] = now
                        say("%d person(s) missed %d times on %s - Guy has been told: %s" % (
                            len(people), MAX_TRIES, label, ", ".join(str(p["slug"]) for p in people)))
                else:
                    rc = 1
        except Exception as e:
            say("FAILED on %s: %s" % (label, str(e)[:200]))
            rc = 1
    if busy and any(w[1] or w[3] for w in work):
        say("waiting -", busy)
    if dry and not any(w[1] or w[2] or w[3] for w in work):
        say("dry run: nothing to do on", ", ".join("%r (step %d)" % (w[0]["campaign"], w[0]["id"]) for w in work) or "this machine - neither campaign is here")
    if not dry:
        write_json(STATE, tidy(state, now))
    return rc


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:   # one plain line into the log, never a traceback into cron mail
        say("FAILED:", e)
        sys.exit(1)
