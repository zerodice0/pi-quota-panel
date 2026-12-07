"""Checks ctx_probe_report.py against the hand-computed fixture in tests/fixtures/ctx-probe.

Fixture prices: cacheWrite $10/Mtok, cacheRead $1/Mtok. Run: python3 -m unittest discover -s tests
"""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts" / "ctx_probe_report.py"
FIX = ROOT / "tests" / "fixtures" / "ctx-probe"


def run(*extra):
    out = subprocess.run([sys.executable, str(SCRIPT), "--sessions-dir", str(FIX), "--bytes-per-token", "4", *extra],
                         check=True, capture_output=True, text=True).stdout
    return out


def report(*extra):
    return json.loads(run(*extra))


def _msg(t, **m):
    return {"type": "message", "timestamp": t, "message": m}


def _req(t, model, inp=0, cr=0, cw=0, p_in=0.0, p_cr=0.0, p_cw=0.0):
    """An assistant message with token counts and per-token prices (cost = tokens x price)."""
    c = {"input": inp * p_in, "output": 0.0, "cacheRead": cr * p_cr, "cacheWrite": cw * p_cw}
    c["total"] = sum(c.values())
    return _msg(t, role="assistant", content=[{"type": "text", "text": "ok"}], model=model, stopReason="stop",
                usage={"input": inp, "output": 0, "cacheRead": cr, "cacheWrite": cw, "cost": c})


def _idle_probe(t, before=200000, summary=0.05):
    return {"type": "custom", "customType": "ctx-probe", "timestamp": t,
            "data": {"item": "idle-compact", "scope": "main", "tokensBefore": before, "outcome": "done", "v": 1,
                     "summaryUsage": {"cost": summary}}}


def _session_report(rows, *extra):
    rows = [{"type": "session", "timestamp": "2026-12-01T00:00:00Z", "cwd": "/w/x"}, *rows]
    with tempfile.TemporaryDirectory() as d:
        (Path(d) / "p").mkdir()
        (Path(d) / "p" / "s.jsonl").write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")
        out = subprocess.run([sys.executable, str(SCRIPT), "--sessions-dir", d, "--bytes-per-token", "4", *extra],
                             check=True, capture_output=True, text=True).stdout
    return json.loads(out)


class Report(unittest.TestCase):
    def test_idle_compact(self):
        it = report()["items"]["idle-compact"]
        self.assertEqual((it["done"], it["failed"], it["deferred"]), (2, 1, 1))
        # main session: 200000 x $10/M - resend (cacheWrite $0.20 + 5 input tokens $0.000025) - summary $0.05
        # lead session: compaction without a later request is the summary cost alone ($0.04)
        self.assertAlmostEqual(it["savedUsd"], 1.75 - 0.04 - 0.000025, places=6)
        self.assertAlmostEqual(it["grossSavedUsd"], 1.8 - 0.000025, places=6)
        self.assertEqual(it["savedTokens"], 200000 - 20000 - 5)
        self.assertEqual((it["doneWithLaterRequest"], it["doneWithoutLaterRequest"]), (1, 1))
        miss = it["idleRewritesWithoutCompaction"]
        self.assertEqual(miss["count"], 1)  # only the 90k rewrite after 2.5 h; the one after the compaction is not a miss
        self.assertAlmostEqual(miss["costUsd"], 0.9, places=6)

    def test_bash_cap_subtracts_rereads(self):
        it = report()["items"]["bash-cap"]
        self.assertEqual(it["count"], 1)  # the record under subagent-artifacts is ignored
        # 30000 bytes / 4 = 7500 tokens, resident for 4 requests; the re-read (7000 bytes) for 2
        self.assertAlmostEqual(it["grossSavedUsd"], 7500 * (1e-5 + 4e-6), places=6)
        self.assertAlmostEqual(it["reReadUsd"], 1750 * (1e-5 + 2e-6), places=6)
        self.assertAlmostEqual(it["savedUsd"], 0.084, places=6)
        self.assertEqual(it["reReads"], 1)
        self.assertEqual(it["savedTokens"], 7500 - 1750)

    def test_bash_cap_bytes_per_token_option(self):
        it = json.loads(subprocess.run([sys.executable, str(SCRIPT), "--sessions-dir", str(FIX), "--bytes-per-token", "2"],
                                       check=True, capture_output=True, text=True).stdout)["items"]["bash-cap"]
        self.assertEqual(it["grossSavedTokens"], 15000)

    def test_team_goal_until_the_goal_changes(self):
        it = report()["items"]["team-goal"]
        self.assertEqual(it["count"], 2)
        # (15000-1500)/3 tokens x 3 requests + (15000-800)/3 tokens x 1 request, at $1/M
        self.assertAlmostEqual(it["grossSavedUsd"], 4500 * 3e-6 + 14200 / 3 * 1e-6, places=6)
        # the goal file was read once, a 3000-byte result / 4 bytes per token = 750 tokens resident for 2 requests
        self.assertAlmostEqual(it["goalReadUsd"], 750 * (1e-5 + 2e-6), places=6)
        self.assertAlmostEqual(it["savedUsd"], it["grossSavedUsd"] - it["goalReadUsd"], places=6)

    def test_lesson_search_and_follow_up(self):
        it = report()["items"]["lesson-search"]
        self.assertEqual((it["count"], it["withOldDefault"]), (1, 1))
        self.assertAlmostEqual(it["savedUsd"], 600 * (1e-5 + 3e-6), places=6)  # (4800-3000)/3 tokens, 3 requests
        self.assertEqual(it["followUpCalls"], 1)  # limit 20 in the same turn group
        self.assertEqual(it["followUpResultBytes"], 9000)
        self.assertLess(it["savedUsdAfterFollowUps"], 0)

    def test_handoff_summary_distribution(self):
        it = report()["items"]["handoff-summary"]
        self.assertEqual((it["count"], it["sumChars"], it["max"]), (2, 11000, 8000))
        self.assertEqual(it["bySource"]["idle"]["sumChars"], 3000)
        self.assertGreater(it["residencyCostUsd"], 0)

    def test_project_context_needs_a_marker_and_a_cutover(self):
        self.assertEqual(report()["items"]["project-context"]["savedUsd"], 0)
        self.assertEqual(report("--project-marker", "sample-project")["items"]["project-context"]["savedUsd"], 0)
        self.assertEqual(report("--project-cutover", "2026-12-03")["items"]["project-context"]["savedUsd"], 0)
        it = report("--project-marker", "sample-project", "--project-cutover", "2026-12-03")["items"]["project-context"]
        self.assertEqual((it["sessionsBefore"], it["sessionsAfter"], it["deltaChars"]), (1, 1, 18000))
        self.assertAlmostEqual(it["savedUsd"], 18000 / 3 * 3 * 1e-6, places=6)  # 3 requests after the cutover

    def test_idle_compact_is_a_loss_when_the_cache_was_still_alive(self):
        # compaction 50 min after the last activity, next request 65 min after it would be a rewrite, but 55 min is not:
        # the cache (1 h) would have been read. Without compaction: 200000 x $1/M = $0.20.
        # With it: the 30000-token rewrite $0.30 + summary $0.05.
        def line(t, **kw):
            return json.dumps({"type": "message", "timestamp": t, **kw})
        def req(t, cr, cw):
            c = {"input": 0.0, "output": 0.0, "cacheRead": cr * 1e-6, "cacheWrite": cw * 1e-5, "total": cr * 1e-6 + cw * 1e-5}
            return line(t, message={"role": "assistant", "content": [{"type": "text", "text": "ok"}], "model": "m1", "stopReason": "stop",
                                    "usage": {"input": 0, "output": 0, "cacheRead": cr, "cacheWrite": cw, "cost": c}})
        probe = {"type": "custom", "customType": "ctx-probe", "timestamp": "2026-12-01T00:50:01Z",
                 "data": {"item": "idle-compact", "scope": "main", "tokensBefore": 200000, "outcome": "done", "v": 1,
                          "summaryUsage": {"cost": 0.05}}}
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "p").mkdir()
            rows = [{"type": "session", "timestamp": "2026-12-01T00:00:00Z", "cwd": "/w/x"},
                    json.loads(req("2026-12-01T00:00:10Z", 100000, 100000)), probe,
                    json.loads(req("2026-12-01T00:55:10Z", 0, 30000))]
            (Path(d) / "p" / "s.jsonl").write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")
            out = subprocess.run([sys.executable, str(SCRIPT), "--sessions-dir", d], check=True, capture_output=True, text=True).stdout
        it = json.loads(out)["items"]["idle-compact"]
        self.assertEqual((it["withinCacheLifetime"], it["afterCacheExpiry"]), (1, 0))
        self.assertAlmostEqual(it["grossSavedUsd"], 0.2 - 0.3, places=6)
        self.assertAlmostEqual(it["savedUsd"], 0.2 - 0.3 - 0.05, places=6)
        self.assertEqual(it["savedTokens"], 0)

    def test_lesson_follow_up_is_counted_once_for_several_searches(self):
        def msg(t, **m):
            return {"type": "message", "timestamp": t, "message": m}
        usage = {"input": 10, "output": 1, "cacheRead": 0, "cacheWrite": 100,
                 "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0.001, "total": 0.001}}
        def asst(t, calls):
            return msg(t, role="assistant", model="m1", stopReason="toolUse", usage=usage,
                       content=[{"type": "toolCall", "id": i, "name": "lesson_search", "arguments": a} for i, a in calls])
        def probe(t, cid):
            return {"type": "custom", "customType": "ctx-probe", "timestamp": t,
                    "data": {"item": "lesson-search", "toolCallId": cid, "requestedLimit": 5, "returnedChars": 1000, "oldDefaultChars": 2000, "v": 1}}
        rows = [{"type": "session", "timestamp": "2026-12-01T00:00:00Z", "cwd": "/w/x"},
                msg("2026-12-01T00:00:01Z", role="user", content=[{"type": "text", "text": "go"}]),
                asst("2026-12-01T00:00:10Z", [("l1", {"limit": 5}), ("l2", {"limit": 5})]),
                msg("2026-12-01T00:00:11Z", role="toolResult", toolCallId="l1", toolName="lesson_search", content=[{"type": "text", "text": "a"}]),
                probe("2026-12-01T00:00:12Z", "l1"),
                msg("2026-12-01T00:00:13Z", role="toolResult", toolCallId="l2", toolName="lesson_search", content=[{"type": "text", "text": "b"}]),
                probe("2026-12-01T00:00:14Z", "l2"),
                asst("2026-12-01T00:00:20Z", [("l3", {"limit": 20})]),
                msg("2026-12-01T00:00:21Z", role="toolResult", toolCallId="l3", toolName="lesson_search", content=[{"type": "text", "text": "c" * 400}])]
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "p").mkdir()
            (Path(d) / "p" / "s.jsonl").write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")
            out = subprocess.run([sys.executable, str(SCRIPT), "--sessions-dir", d, "--bytes-per-token", "4"], check=True, capture_output=True, text=True).stdout
        it = json.loads(out)["items"]["lesson-search"]
        self.assertEqual((it["count"], it["followUpCalls"], it["followUpResultBytes"]), (2, 1, 400))

    # A model that bills the first send of a prompt as plain input records cacheWrite as 0: input $5/M, cacheRead $0.5/M.
    def _plain_input_rows(self, next_at, user_at=None):
        rows = [_req("2026-12-01T00:00:10Z", "m2", inp=50000, cr=50000, p_in=5e-6, p_cr=5e-7),
                _idle_probe("2026-12-01T00:50:01Z")]
        if user_at:
            rows.append(_msg(user_at, role="user", content=[{"type": "text", "text": "go"}]))
        rows.append(_req(next_at, "m2", inp=30000, p_in=5e-6, p_cr=5e-7))
        return rows

    def test_idle_compact_cache_write_zero_model_within_cache_lifetime(self):
        it = _session_report(self._plain_input_rows("2026-12-01T00:55:10Z"))["items"]["idle-compact"]
        self.assertEqual((it["withinCacheLifetime"], it["afterCacheExpiry"]), (1, 0))
        # without compaction: 200000 x $0.5/M = $0.10 read; with it: the 30000 input tokens resent = $0.15
        self.assertAlmostEqual(it["grossSavedUsd"], 0.1 - 0.15, places=6)
        self.assertAlmostEqual(it["savedUsd"], 0.1 - 0.15 - 0.05, places=6)
        self.assertEqual(it["savedTokens"], 0)

    def test_idle_compact_cache_write_zero_model_after_cache_expiry(self):
        it = _session_report(self._plain_input_rows("2026-12-01T01:05:10Z"))["items"]["idle-compact"]
        self.assertEqual((it["withinCacheLifetime"], it["afterCacheExpiry"]), (0, 1))
        # without compaction the whole context is plain input again: 200000 x $5/M = $1.00; with it $0.15
        self.assertAlmostEqual(it["grossSavedUsd"], 1.0 - 0.15, places=6)
        self.assertAlmostEqual(it["savedUsd"], 1.0 - 0.15 - 0.05, places=6)
        self.assertEqual(it["savedTokens"], 200000 - 30000)

    def test_idle_compact_gap_ends_when_the_request_is_sent_not_when_the_response_is_stored(self):
        # the user message goes out 58.8 min after the last activity, the long response is stored at 61.3 min
        it = _session_report(self._plain_input_rows("2026-12-01T01:01:30Z", user_at="2026-12-01T00:59:00Z"))["items"]["idle-compact"]
        self.assertEqual((it["withinCacheLifetime"], it["afterCacheExpiry"]), (1, 0))
        # without the user message in between the same response time counts as after expiry
        late = _session_report(self._plain_input_rows("2026-12-01T01:01:30Z"))["items"]["idle-compact"]
        self.assertEqual((late["withinCacheLifetime"], late["afterCacheExpiry"]), (0, 1))

    def test_idle_compact_boundary_and_unknown_gap(self):
        # exactly one hour is still inside the cache lifetime
        edge = _session_report([_req("2026-12-01T00:00:00Z", "m2", inp=1000, cr=1000, p_in=5e-6, p_cr=5e-7),
                                _idle_probe("2026-12-01T00:59:00Z"),
                                _req("2026-12-01T01:00:00Z", "m2", inp=30000, p_in=5e-6)])["items"]["idle-compact"]
        self.assertEqual((edge["withinCacheLifetime"], edge["afterCacheExpiry"], edge["gapUnknown"]), (1, 0, 0))
        # no earlier activity to measure from: counted as unknown and read as a live cache
        rows = [_idle_probe("2026-12-01T00:50:01Z"), _req("2026-12-01T05:00:00Z", "m2", inp=30000, p_in=5e-6, p_cr=5e-7)]
        unknown = _session_report(rows)["items"]["idle-compact"]
        self.assertEqual((unknown["gapUnknown"], unknown["afterCacheExpiry"], unknown["withinCacheLifetime"]), (1, 0, 0))

    def test_cache_lifetime_assumption_is_stated(self):
        a = _session_report([])["assumptions"]
        self.assertIn("1 hour", a["cacheLifetime"])

    def test_calibration_skips_turns_with_injected_context(self):
        # custom_message / branch_summary entries put context outside the tool results; those turns must not calibrate
        def asst(t, cid, cw):
            return _msg(t, role="assistant", model="m1", stopReason="toolUse",
                        usage={"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": cw, "cost": {"cacheWrite": cw * 1e-5, "total": cw * 1e-5}},
                        content=[{"type": "toolCall", "id": cid, "name": "bash", "arguments": {}}])
        def res(t, cid, text):
            return _msg(t, role="toolResult", toolCallId=cid, toolName="bash", content=[{"type": "text", "text": text}])
        base = [asst("2026-12-01T00:00:10Z", "a", 1000), res("2026-12-01T00:00:11Z", "a", "x" * 4000),
                _req("2026-12-01T00:00:20Z", "m1", cw=2000, p_cw=1e-5)]
        plain = _session_report(base)["assumptions"]["calibration"]
        injected = _session_report(base[:2] + [{"type": "custom_message", "timestamp": "2026-12-01T00:00:12Z"}] + base[2:])["assumptions"]["calibration"]
        self.assertEqual((plain["samples"], injected["samples"]), (1, 0))

    def test_sessions_dir_expands_home(self):
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "sessions" / "p").mkdir(parents=True)
            (Path(d) / "sessions" / "p" / "s.jsonl").write_text('{"type": "session", "timestamp": "2026-12-01T00:00:00Z"}\n', encoding="utf-8")
            out = subprocess.run([sys.executable, str(SCRIPT), "--sessions-dir", "~/sessions"], check=True, capture_output=True,
                                 text=True, env={"HOME": d, "PATH": ""}).stdout
        self.assertEqual(json.loads(out)["sessionsScanned"], 1)

    def test_idle_compact_fixture_returns_after_the_cache_expired(self):
        it = report()["items"]["idle-compact"]
        self.assertEqual((it["afterCacheExpiry"], it["withinCacheLifetime"]), (1, 0))

    def test_totals_per_1000_turns(self):
        t = report()["totals"]
        self.assertEqual((t["sessions"], t["turns"]), (5, 19))
        self.assertAlmostEqual(t["per1000Turns"]["total"], t["costUsd"] / 19 * 1000, places=3)
        self.assertAlmostEqual(sum(t["byCategoryUsd"].values()), t["costUsd"], places=5)

    def test_since_drops_older_records(self):
        r = report("--since", "2026-12-02")
        self.assertEqual(r["items"]["bash-cap"]["count"], 0)
        self.assertEqual(r["items"]["idle-compact"]["done"], 0)
        self.assertEqual(r["items"]["team-goal"]["count"], 2)
        self.assertEqual(r["totals"]["turns"], 8)  # lead session (5) + the later sample-project session (3)

    def test_empty_directory_gives_zeros(self):
        r = json.loads(subprocess.run([sys.executable, str(SCRIPT), "--sessions-dir", str(FIX / "nothing-here")],
                                      check=True, capture_output=True, text=True).stdout)
        self.assertEqual(r["sessionsScanned"], 0)
        self.assertEqual(r["totals"]["turns"], 0)
        self.assertEqual(r["items"]["bash-cap"]["savedUsd"], 0)

    def test_table_and_stdin_mode(self):
        out = run("--table")
        self.assertIn("idle >1h full rewrites still happening: 1", out)
        # `ssh host 'python3 -' < script` runs the file from stdin
        piped = subprocess.run([sys.executable, "-", "--sessions-dir", str(FIX)], input=SCRIPT.read_text(encoding="utf-8"),
                               check=True, capture_output=True, text=True).stdout
        self.assertEqual(json.loads(piped)["totals"]["turns"], 19)


if __name__ == "__main__":
    unittest.main()
