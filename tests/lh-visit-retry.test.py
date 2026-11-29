"""A failed profile visit gets another go - the machine script's own decisions
(scripts/linked-helper/lh-visit-retry.py, 29 Nov 2026).

Who goes back in the queue and when, who Guy is told about, and when a step is held because a bad
stretch has started. Nothing here touches Linked Helper or the server.

Run: python tests/lh-visit-retry.test.py
"""
import importlib.util
import os
import sys
import types

sys.modules.setdefault("fcntl", types.ModuleType("fcntl"))

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location(
    "lh_vr", os.path.join(HERE, "..", "scripts", "linked-helper", "lh-visit-retry.py"))
vr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vr)

failures = 0
NOW = 1_800_000_000
MIN = 60


def assert_eq(a, b):
    assert a == b, "%r != %r" % (a, b)


def check(name, fn):
    global failures
    try:
        fn()
        print("  ok  " + name)
    except AssertionError as e:
        failures += 1
        print("  FAIL " + name + ": " + str(e))


def miss(rid, person, mins_ago, action=176):
    return {"id": rid, "action_id": action, "person_id": person, "result": -1, "code": 650030, "at": NOW - mins_ago * MIN}


def ok(rid, person, mins_ago, action=176):
    return {"id": rid, "action_id": action, "person_id": person, "result": 1, "code": None, "at": NOW - mins_ago * MIN}


def other_failure(rid, person, mins_ago, action=176):
    return {"id": rid, "action_id": action, "person_id": person, "result": -1, "code": 650001, "at": NOW - mins_ago * MIN}


def t_epoch():
    assert_eq(vr.epoch("2026-11-28T19:05:20.589Z"), 1795892720)
    assert_eq(vr.epoch(None), None)
    assert_eq(vr.epoch("soon"), None)


def t_waits_out_the_bad_stretch():
    retry, give_up = vr.plan_people([miss(1, 7, 10)], {}, NOW)
    assert_eq((retry, give_up), ([], []))
    retry, give_up = vr.plan_people([miss(1, 7, 31)], {}, NOW)
    assert_eq([(i["person_id"], i["tries"], i["result_id"]) for i in retry], [(7, 1, 1)])
    assert_eq(give_up, [])


def t_never_twice_for_one_failure():
    state = {"requeued": {"176:7": 1}}
    assert_eq(vr.plan_people([miss(1, 7, 90)], state, NOW), ([], []))
    # a NEW failure of the same person is a new thing to act on
    retry, _ = vr.plan_people([miss(1, 7, 900), miss(5, 7, 40)], state, NOW)
    assert_eq([(i["person_id"], i["tries"], i["result_id"]) for i in retry], [(7, 2, 5)])


def t_success_ends_it():
    # 29 Nov 2026: Tom failed at midnight and worked the next evening
    assert_eq(vr.plan_people([miss(1, 7, 1200), ok(9, 7, 5)], {}, NOW), ([], []))


def t_other_failures_are_left_alone():
    assert_eq(vr.plan_people([other_failure(1, 7, 90)], {}, NOW), ([], []))
    # ...and a different failure after a 650030 ends the retries too: the latest attempt decides
    assert_eq(vr.plan_people([miss(1, 7, 300), other_failure(2, 7, 90)], {}, NOW), ([], []))


def t_three_misses_and_guy_is_told_once():
    rows = [miss(1, 7, 3000), miss(2, 7, 1500), miss(3, 7, 2)]
    retry, give_up = vr.plan_people(rows, {}, NOW)
    assert_eq(retry, [])
    assert_eq([(i["person_id"], i["tries"], i["result_id"]) for i in give_up], [(7, 3, 3)])
    assert_eq(vr.plan_people(rows, {"reported": {"176:7": 3}}, NOW), ([], []))


def t_count_comes_from_the_record_not_the_state():
    # a lost state file must not hand anyone extra goes
    rows = [miss(1, 7, 3000), miss(2, 7, 1500), miss(3, 7, 200)]
    retry, give_up = vr.plan_people(rows, {}, NOW)
    assert_eq((len(retry), len(give_up)), (0, 1))


def t_people_and_steps_are_kept_apart():
    rows = [miss(1, 7, 40, action=174), miss(2, 7, 40, action=176), ok(3, 8, 40)]
    retry, _ = vr.plan_people(rows, {}, NOW)
    assert_eq(sorted(i["key"] for i in retry), ["174:7", "176:7"])


def t_hold_when_two_in_a_row_fail():
    step = {"id": 176, "startAt": "2026-01-01T00:00:00.000Z"}
    rows = [ok(1, 1, 30), miss(2, 2, 9), miss(3, 3, 3)]
    h = vr.plan_hold(rows, step, {}, NOW)
    assert_eq(h, {"until": NOW - 3 * MIN + 30 * MIN, "result_id": 3})
    # one failure is not a stretch; nor is fail-then-success
    assert_eq(vr.plan_hold([ok(1, 1, 30), miss(3, 3, 3)], step, {}, NOW), None)
    assert_eq(vr.plan_hold([miss(2, 2, 9), ok(3, 3, 3)], step, {}, NOW), None)
    assert_eq(vr.plan_hold([miss(3, 3, 3)], step, {}, NOW), None)


def t_hold_is_made_once_and_not_for_old_news():
    step = {"id": 176, "startAt": "2026-01-01T00:00:00.000Z"}
    rows = [miss(2, 2, 9), miss(3, 3, 3)]
    assert_eq(vr.plan_hold(rows, step, {"held": {"176": 3}}, NOW), None)
    # last night's failures are not a stretch happening now
    assert_eq(vr.plan_hold([miss(2, 2, 600), miss(3, 3, 590)], step, {}, NOW), None)
    # a further failure after a hold is a new reason to hold
    assert vr.plan_hold(rows + [miss(4, 4, 1)], step, {"held": {"176": 3}}, NOW) is not None


def t_hold_brings_forward_linked_helpers_four_hour_stop():
    # 29 Nov 2026: after 4 in a row Linked Helper set the step to start 4 hours later
    rows = [miss(1, 1, 20), miss(2, 2, 14), miss(3, 3, 8), miss(4, 4, 1)]
    four_hours = __import__("time").strftime("%Y-%m-%dT%H:%M:%S.000Z", __import__("time").gmtime(NOW + 4 * 3600))
    h = vr.plan_hold(rows, {"id": 176, "startAt": four_hours, "postpone_reason": "TooManyErrors"}, {}, NOW)
    assert_eq(h["until"], NOW - 1 * MIN + 30 * MIN)
    # already starting at the right minute: nothing to do
    right = __import__("time").strftime("%Y-%m-%dT%H:%M:%S.000Z", __import__("time").gmtime(h["until"]))
    assert_eq(vr.plan_hold(rows, {"id": 176, "startAt": right}, {}, NOW), None)


def t_tidy_forgets_the_old():
    old = NOW - 60 * 86400
    state = {"requeued": {"a": 1, "b": 2}, "reported": {"c": 3}, "held": {"176": 9}, "seen": {"a": old, "b": NOW, "c": old}}
    out = vr.tidy(state, NOW)
    assert_eq(out["requeued"], {"b": 2})
    assert_eq(out["reported"], {})
    assert_eq(out["seen"], {"b": NOW})
    assert_eq(out["held"], {"176": 9})


for name, fn in sorted((k, v) for k, v in globals().items() if k.startswith("t_")):
    check(name[2:].replace("_", " "), fn)

print("\n%s" % ("ALL PASSED" if not failures else "%d FAILED" % failures))
sys.exit(1 if failures else 0)
