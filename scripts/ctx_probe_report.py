#!/usr/bin/env python3
"""Turn `ctx-probe` records in pi session files into per-item savings (stdlib only).

Run locally:   python3 scripts/ctx_probe_report.py --since 2026-11-30 --table
Run remotely:  ssh HOST 'python3 - --since 2026-11-30' < scripts/ctx_probe_report.py

Input: <agent dir>/sessions/*/*.jsonl (main sessions only; subagent artifacts live in subfolders and are skipped).
The agent dir is $PI_CODING_AGENT_DIR or ~/.pi/agent (Path.home() also resolves a Windows profile).

Every item is a counterfactual estimate. Prices come from the same session: cost.X / usage.X summed over its assistant
messages, per model; the price used for a record is that of the nearest later request (else the nearest earlier one).
A token is estimated from bytes (bash output, and the results of goal-file and lesson reads; calibrated from the sessions
themselves by default) or chars (the goal and lesson texts the probes count in characters; 3.0 by default); see
--bytes-per-token / --chars-per-token.
Content removed from the context is assumed to have stayed there, paid once at the cacheWrite price and then at the
cacheRead price on every request until the next compaction of that session (or the session end).
"""
import argparse
import glob
import json
import os
import re
import statistics
import sys
from datetime import datetime, timezone
from pathlib import Path

HOUR = 3600.0
REWRITE_MIN_TOKENS = 20000  # an idle request that wrote at least this much cache and >= half of the previous prompt
REWRITE_MIN_SHARE = 0.5
LESSON_DEFAULT_LIMIT = 5


# ---------------------------------------------------------------- parsing

def parse_ts(s):
    if not s or not isinstance(s, str):
        return None
    s = s.strip().replace("Z", "+00:00")
    m = re.match(r"^(.*?T\d\d:\d\d:\d\d)(\.\d+)?(.*)$", s)
    if m:  # python < 3.11 wants exactly 3 or 6 fraction digits
        frac = (m.group(2) or "")[1:7].ljust(6, "0") if m.group(2) else ""
        s = m.group(1) + ("." + frac if frac else "") + m.group(3)
    try:
        d = datetime.fromisoformat(s)
    except ValueError:
        return None
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    return d.timestamp()


def num(x, default=0.0):
    return float(x) if isinstance(x, (int, float)) and not isinstance(x, bool) else default


def cost_total(c):
    if isinstance(c, dict):
        return num(c.get("total"))
    return num(c)


def text_bytes(content):
    if isinstance(content, str):
        return len(content.encode("utf-8", "replace"))
    n = 0
    if isinstance(content, list):
        for b in content:
            if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str):
                n += len(b["text"].encode("utf-8", "replace"))
    return n


class Session:
    def __init__(self, path):
        self.path = path
        self.cwd = ""
        self.started = None
        self.ev = []  # in file order: dicts with 'k' (kind), 'i' (index), 't' (epoch seconds or None)
        self.results = {}  # toolCallId -> bytes
        self.price = {}  # model -> {cw, cr, out, inp} per token
        self.req = []  # event indices of real requests
        self.comp = []  # event indices of compaction entries


def load_session(path):
    s = Session(path)
    tot = {}
    try:
        fh = open(path, "r", encoding="utf-8", errors="replace")
    except OSError:
        return None
    with fh:
        for line in fh:
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if not isinstance(d, dict):
                continue
            typ = d.get("type")
            t = parse_ts(d.get("timestamp"))
            i = len(s.ev)
            if typ == "session":
                s.cwd = d.get("cwd") or ""
                s.started = t
            elif typ == "compaction":
                s.ev.append({"k": "compaction", "i": i, "t": t})
                s.comp.append(i)
            elif typ == "custom" and d.get("customType") == "ctx-probe" and isinstance(d.get("data"), dict):
                s.ev.append({"k": "probe", "i": i, "t": t, "d": d["data"]})
            elif typ in ("custom_message", "branch_summary"):
                s.ev.append({"k": "context", "i": i, "t": t})
            elif typ == "usage":
                u = d.get("usage") or {}
                s.ev.append({"k": "usage", "i": i, "t": t, "cost": cost_total(u.get("cost")), "kind": d.get("kind")})
            elif typ == "message":
                m = d.get("message") or {}
                role = m.get("role")
                if role == "assistant":
                    u = m.get("usage") or {}
                    c = u.get("cost") if isinstance(u.get("cost"), dict) else {}
                    e = {"k": "req", "i": i, "t": t, "model": m.get("model") or "?",
                         "in": num(u.get("input")), "out": num(u.get("output")),
                         "cr": num(u.get("cacheRead")), "cw": num(u.get("cacheWrite")),
                         "c_in": num(c.get("input")), "c_out": num(c.get("output")),
                         "c_cr": num(c.get("cacheRead")), "c_cw": num(c.get("cacheWrite")),
                         "c": cost_total(c), "calls": []}
                    for b in m.get("content") or []:
                        if isinstance(b, dict) and b.get("type") == "toolCall":
                            e["calls"].append((b.get("id"), b.get("name"), b.get("arguments") if isinstance(b.get("arguments"), dict) else {}))
                    if e["in"] + e["cr"] + e["cw"] > 0 and m.get("stopReason") != "aborted":
                        s.ev.append(e)
                        s.req.append(i)
                        p = tot.setdefault(e["model"], dict.fromkeys(("in", "out", "cr", "cw", "c_in", "c_out", "c_cr", "c_cw"), 0.0))
                        for k in p:
                            p[k] += e[k]
                    else:
                        s.ev.append({"k": "other", "i": i, "t": t})
                elif role == "toolResult":
                    n = text_bytes(m.get("content"))
                    s.results[m.get("toolCallId")] = n
                    s.ev.append({"k": "result", "i": i, "t": t, "id": m.get("toolCallId"), "name": m.get("toolName"), "bytes": n})
                elif role == "user":
                    s.ev.append({"k": "user", "i": i, "t": t})
                elif role == "system":
                    sec = m.get("sections") if isinstance(m.get("sections"), dict) else {}
                    pc = sec.get("project_context")
                    s.ev.append({"k": "system", "i": i, "t": t, "pc": len(pc) if isinstance(pc, str) else None})
                else:
                    s.ev.append({"k": "other", "i": i, "t": t})
            else:
                s.ev.append({"k": "other", "i": i, "t": t})
    for model, p in tot.items():
        s.price[model] = {
            "cw": p["c_cw"] / p["cw"] if p["cw"] else None,
            "cr": p["c_cr"] / p["cr"] if p["cr"] else None,
            "out": p["c_out"] / p["out"] if p["out"] else None,
            "inp": p["c_in"] / p["in"] if p["in"] else None,
        }
    return s


def price_at(s, idx, global_price):
    """cacheWrite/cacheRead price per token for the request nearest after idx (else before), filling gaps from other
    sessions' prices for the same model and finally from the all-session average."""
    after = [r for r in s.req if r > idx]
    before = [r for r in s.req if r <= idx]
    ref = after[0] if after else (before[-1] if before else None)
    model = s.ev[ref]["model"] if ref is not None else None
    p = dict(s.price.get(model) or {})
    g = global_price.get(model) or global_price.get("*") or {}
    # a model without a cacheWrite price (e.g. one that bills the first send as plain input) writes at its input price
    return {"cw": p.get("cw") or g.get("cw") or p.get("inp") or g.get("inp") or 0.0, "cr": p.get("cr") or g.get("cr") or 0.0}


def build_global_price(sessions):
    acc = {}
    for s in sessions:
        for e in s.ev:
            if e["k"] != "req":
                continue
            for key in (e["model"], "*"):
                a = acc.setdefault(key, [0.0, 0.0, 0.0, 0.0, 0.0, 0.0])
                a[0] += e["c_cw"]; a[1] += e["cw"]; a[2] += e["c_cr"]; a[3] += e["cr"]; a[4] += e["c_in"]; a[5] += e["in"]
    return {k: {"cw": a[0] / a[1] if a[1] else None, "cr": a[2] / a[3] if a[3] else None,
                "inp": a[4] / a[5] if a[5] else None} for k, a in acc.items()}


# ---------------------------------------------------------------- residency helpers

def turns_after(s, idx, until_compaction=True, stop_idx=None):
    """Number of real requests after idx and before the next compaction (and before stop_idx when given)."""
    end = None
    if until_compaction:
        nxt = [c for c in s.comp if c > idx]
        end = nxt[0] if nxt else None
    if stop_idx is not None:
        end = stop_idx if end is None else min(end, stop_idx)
    return sum(1 for r in s.req if r > idx and (end is None or r < end))


def resident_cost(tokens, price, turns):
    return tokens * (price["cw"] + price["cr"] * turns)


def next_request(s, idx):
    for r in s.req:
        if r > idx:
            return s.ev[r]
    return None


def reads_of(s, idx, path):
    """Later read/bash calls that open `path`: list of (event index of the request, result bytes)."""
    out = []
    if not path:
        return out
    norm = str(path).replace("\\", "/")
    for r in s.req:
        if r <= idx:
            continue
        for cid, name, args in s.ev[r]["calls"]:
            hit = False
            if name == "read":
                hit = str(args.get("path") or "").replace("\\", "/") == norm
            elif name in ("bash", "powershell"):
                hit = norm in str(args.get("command") or "").replace("\\", "/")
            if hit:
                out.append((r, s.results.get(cid, 0)))
    return out


# ---------------------------------------------------------------- items

def r6(x):
    return round(x, 6)


def sub_cost(summary_usage):
    if isinstance(summary_usage, dict):
        return cost_total(summary_usage.get("cost"))
    return None


def item_idle(sessions, gp, since):
    res = {"done": 0, "failed": 0, "deferred": 0, "mainDone": 0, "leadDone": 0, "tokensBefore": 0,
           "savedTokens": 0.0, "savedUsd": 0.0, "grossSavedUsd": 0.0, "summaryCostUsd": 0.0, "summaryCostKnown": 0,
           "summaryCostUnknown": 0, "doneWithLaterRequest": 0, "doneWithoutLaterRequest": 0,
           "afterCacheExpiry": 0, "withinCacheLifetime": 0, "gapUnknown": 0}
    misses = {"count": 0, "cacheWriteTokens": 0.0, "costUsd": 0.0, "withFailedOrDeferredProbe": 0}
    for s in sessions:
        done_idx = [e["i"] for e in s.ev if e["k"] == "probe" and e["d"].get("item") == "idle-compact" and e["d"].get("outcome") == "done"]
        other_idx = [e["i"] for e in s.ev if e["k"] == "probe" and e["d"].get("item") == "idle-compact" and e["d"].get("outcome") in ("failed", "deferred")]
        for e in s.ev:
            if e["k"] != "probe" or e["d"].get("item") != "idle-compact" or (e["t"] or 0) < since:
                continue
            d = e["d"]
            out = d.get("outcome")
            if out in ("failed", "deferred"):
                res[out] += 1
                continue
            if out != "done":
                continue
            res["done"] += 1
            res["mainDone" if d.get("scope") == "main" else "leadDone"] += 1
            before = num(d.get("tokensBefore"))
            res["tokensBefore"] += before
            sc = sub_cost(d.get("summaryUsage"))
            if sc is None:
                res["summaryCostUnknown"] += 1
                sc = 0.0
            else:
                res["summaryCostKnown"] += 1
            res["summaryCostUsd"] += sc
            nxt = next_request(s, e["i"])
            if nxt is None:  # nothing was sent afterwards: the compaction was pure cost
                res["doneWithoutLaterRequest"] += 1
                res["savedUsd"] -= sc
                continue
            res["doneWithLaterRequest"] += 1
            price = price_at(s, e["i"], gp)
            # What the compacted context cost to send again: cacheWrite for models that report it, input for models that
            # bill the first send of a prompt as plain input and record cacheWrite as 0.
            resend_cost = nxt["c_cw"] if nxt["c_cw"] or not nxt["cw"] else nxt["cw"] * price["cw"]
            resend_cost += nxt["c_in"]
            resend_tokens = nxt["cw"] + nxt["in"]
            # The prompt cache lives HOUR after its last use. Without the compaction the next request would have paid a
            # full rewrite (price["cw"], which is the input price for a model without a cacheWrite price) only if it came
            # later than that; earlier it would have paid a cheap cacheRead of the whole context, so the compaction
            # (summary + resend of the compacted context) was a loss. The request goes out when the user message or tool
            # result before the response arrives, not when the response is stored, and never before the compaction itself.
            last_t = next((x["t"] for x in reversed(s.ev[:e["i"]]) if (x["k"] in ("req", "result", "user") or
                          (x["k"] == "usage" and x.get("kind") == "cache_warm")) and x["t"]), None)
            sent_t = next((x["t"] for x in reversed(s.ev[:nxt["i"]]) if x["k"] in ("result", "user") and x["t"]), None) or nxt["t"]
            if sent_t and e["t"]:
                sent_t = max(sent_t, e["t"])
            gap = sent_t - last_t if sent_t and last_t else None
            if gap is None:
                res["gapUnknown"] += 1  # unknown gap: assume the cache was still alive (the conservative reading)
            if gap is not None and gap > HOUR:
                res["afterCacheExpiry"] += 1
                gross = before * price["cw"] - resend_cost
                res["savedTokens"] += before - resend_tokens
            else:
                if gap is not None:
                    res["withinCacheLifetime"] += 1
                gross = before * price["cr"] - resend_cost
            res["grossSavedUsd"] += gross
            res["savedUsd"] += gross - sc
        # idle > 1h full rewrites that still happened
        prev = None  # last request/result event before the current request
        prev_prompt = 0.0
        for e in s.ev:
            if e["k"] == "result" or (e["k"] == "usage" and e.get("kind") == "cache_warm"):
                prev = e
            elif e["k"] == "req":
                last = prev
                if last is not None and e["t"] and last["t"] and (e["t"] - last["t"]) > HOUR and (e["t"] or 0) >= since:
                    big = e["cw"] >= REWRITE_MIN_TOKENS and e["cw"] >= REWRITE_MIN_SHARE * prev_prompt
                    between_comp = any(last["i"] < c < e["i"] for c in s.comp)
                    probed = any(last["i"] < i < e["i"] for i in done_idx)
                    if big and not between_comp and not probed:
                        misses["count"] += 1
                        misses["cacheWriteTokens"] += e["cw"]
                        misses["costUsd"] += e["c_cw"]
                        if any(last["i"] < i < e["i"] for i in other_idx):
                            misses["withFailedOrDeferredProbe"] += 1
                prev = e
                prev_prompt = e["in"] + e["cr"] + e["cw"]
    for k in ("savedTokens", "savedUsd", "grossSavedUsd", "summaryCostUsd"):
        res[k] = r6(res[k]) if k.endswith("Usd") else round(res[k])
    misses["costUsd"] = r6(misses["costUsd"])
    misses["cacheWriteTokens"] = round(misses["cacheWriteTokens"])
    res["count"] = res["done"]
    res["idleRewritesWithoutCompaction"] = misses
    return res


def item_bash(sessions, gp, since, bpt):
    res = {"count": 0, "originalBytes": 0, "keptBytes": 0, "grossSavedTokens": 0.0, "grossSavedUsd": 0.0,
           "reReads": 0, "reReadTokens": 0.0, "reReadUsd": 0.0, "savedTokens": 0.0, "savedUsd": 0.0}
    for s in sessions:
        for e in s.ev:
            if e["k"] != "probe" or e["d"].get("item") != "bash-cap" or (e["t"] or 0) < since:
                continue
            d = e["d"]
            o, k = num(d.get("originalBytes")), num(d.get("keptBytes"))
            res["count"] += 1
            res["originalBytes"] += o
            res["keptBytes"] += k
            price = price_at(s, e["i"], gp)
            tok = max(0.0, o - k) / bpt
            res["grossSavedTokens"] += tok
            res["grossSavedUsd"] += resident_cost(tok, price, turns_after(s, e["i"]))
            for r, nbytes in reads_of(s, e["i"], d.get("fullOutputPath")):
                rt = nbytes / bpt
                res["reReads"] += 1
                res["reReadTokens"] += rt
                res["reReadUsd"] += resident_cost(rt, price, turns_after(s, r))
    res["savedTokens"] = round(res["grossSavedTokens"] - res["reReadTokens"])
    res["savedUsd"] = r6(res["grossSavedUsd"] - res["reReadUsd"])
    for k in ("grossSavedTokens", "reReadTokens"):
        res[k] = round(res[k])
    for k in ("grossSavedUsd", "reReadUsd"):
        res[k] = r6(res[k])
    res["originalBytes"], res["keptBytes"] = round(res["originalBytes"]), round(res["keptBytes"])
    return res


def item_team_goal(sessions, gp, since, cpt, bpt):
    res = {"count": 0, "fullChars": 0, "injectedChars": 0, "turns": 0, "grossSavedTokens": 0.0, "grossSavedUsd": 0.0,
           "goalReads": 0, "goalReadTokens": 0.0, "goalReadUsd": 0.0, "savedTokens": 0.0, "savedUsd": 0.0}
    for s in sessions:
        recs = [e for e in s.ev if e["k"] == "probe" and e["d"].get("item") == "team-goal"]
        for e in recs:
            if (e["t"] or 0) < since:
                continue
            d = e["d"]
            full, inj = num(d.get("fullChars")), num(d.get("injectedChars"))
            # the saving lasts until the same team's goal is recorded again
            later = [x["i"] for x in recs if x["i"] > e["i"] and x["d"].get("teamId") == d.get("teamId")]
            turns = turns_after(s, e["i"], until_compaction=False, stop_idx=later[0] if later else None)
            price = price_at(s, e["i"], gp)
            tok = max(0.0, full - inj) / cpt
            res["count"] += 1
            res["fullChars"] += full
            res["injectedChars"] += inj
            res["turns"] += turns
            res["grossSavedTokens"] += tok
            res["grossSavedUsd"] += tok * turns * price["cr"]
            stop = later[0] if later else None
            for r, nbytes in reads_of(s, e["i"], d.get("goalFile")):
                if stop is not None and r > stop:
                    continue
                rt = nbytes / bpt  # the result size is in bytes
                res["goalReads"] += 1
                res["goalReadTokens"] += rt
                res["goalReadUsd"] += resident_cost(rt, price, turns_after(s, r))
    res["savedTokens"] = round(res["grossSavedTokens"] - res["goalReadTokens"])
    res["savedUsd"] = r6(res["grossSavedUsd"] - res["goalReadUsd"])
    for k in ("grossSavedTokens", "goalReadTokens", "fullChars", "injectedChars"):
        res[k] = round(res[k])
    for k in ("grossSavedUsd", "goalReadUsd"):
        res[k] = r6(res[k])
    return res


def item_lesson(sessions, gp, since, cpt, bpt):
    res = {"count": 0, "withOldDefault": 0, "returnedChars": 0, "oldDefaultChars": 0, "savedTokens": 0.0, "savedUsd": 0.0,
           "followUpCalls": 0, "followUpResultBytes": 0, "followUpResultUsd": 0.0, "savedUsdAfterFollowUps": 0.0}
    for s in sessions:
        counted = set()  # a follow-up call answers every earlier search of its turn group but is paid for once
        for e in s.ev:
            if e["k"] != "probe" or e["d"].get("item") != "lesson-search" or (e["t"] or 0) < since:
                continue
            d = e["d"]
            res["count"] += 1
            price = price_at(s, e["i"], gp)
            old = d.get("oldDefaultChars")
            if isinstance(old, (int, float)):
                ret = num(d.get("returnedChars"))
                res["withOldDefault"] += 1
                res["oldDefaultChars"] += old
                res["returnedChars"] += ret
                tok = max(0.0, old - ret) / cpt
                res["savedTokens"] += tok
                res["savedUsd"] += resident_cost(tok, price, turns_after(s, e["i"]))
            # follow-up lesson_search with a larger limit before the next user message
            base = d.get("requestedLimit") if isinstance(d.get("requestedLimit"), (int, float)) else LESSON_DEFAULT_LIMIT
            for r in s.req:
                if r <= e["i"]:
                    continue
                if any(x["k"] == "user" and e["i"] < x["i"] < r for x in s.ev[e["i"]:r + 1]):
                    break
                for cid, name, args in s.ev[r]["calls"]:
                    lim = args.get("limit")
                    if name == "lesson_search" and cid != d.get("toolCallId") and cid not in counted and isinstance(lim, (int, float)) and lim > base:
                        counted.add(cid)
                        nb = s.results.get(cid, 0)
                        res["followUpCalls"] += 1
                        res["followUpResultBytes"] += nb
                        res["followUpResultUsd"] += resident_cost(nb / bpt, price, turns_after(s, r))
    res["savedTokens"] = round(res["savedTokens"])
    res["savedUsdAfterFollowUps"] = r6(res["savedUsd"] - res["followUpResultUsd"])
    res["savedUsd"] = r6(res["savedUsd"])
    res["followUpResultUsd"] = r6(res["followUpResultUsd"])
    for k in ("oldDefaultChars", "returnedChars", "followUpResultBytes"):
        res[k] = round(res[k])
    return res


def pct(vals, p):
    if not vals:
        return 0
    v = sorted(vals)
    return v[min(len(v) - 1, int(round(p * (len(v) - 1))))]


def item_handoff(sessions, gp, since, cpt):
    by = {}
    cost = 0.0
    for s in sessions:
        for e in s.ev:
            if e["k"] != "probe" or e["d"].get("item") != "handoff-summary" or (e["t"] or 0) < since:
                continue
            n = num(e["d"].get("summaryChars"))
            by.setdefault(e["d"].get("source") or "?", []).append(n)
            cost += resident_cost(n / cpt, price_at(s, e["i"], gp), turns_after(s, e["i"]))
    allv = [x for v in by.values() for x in v]
    stat = lambda v: {"count": len(v), "sumChars": round(sum(v)), "p50": round(pct(v, .5)), "p90": round(pct(v, .9)), "max": round(max(v) if v else 0)}
    return {"count": len(allv), **stat(allv), "bySource": {k: stat(v) for k, v in sorted(by.items())},
            "residencyCostUsd": r6(cost), "note": "cost side only: what carrying the summary text costs, no saving is attributed"}


def item_project_context(sessions, gp, since, marker, cutover, cpt):
    """Drop in the system prompt's project_context length between sessions started before and after `cutover`,
    among sessions whose working directory contains `marker`."""
    before, after = [], []
    saving, turns_total = 0.0, 0
    rows = []
    for s in sessions:
        if not marker or marker not in s.cwd or (s.started or 0) < since:
            continue
        pcs = [e["pc"] for e in s.ev if e["k"] == "system" and e["pc"] is not None]
        if not pcs:
            continue
        pc = pcs[0]
        n_turns = len(s.req)
        rows.append((s, pc, n_turns))
        if cutover is None:
            continue
        (after if (s.started or 0) >= cutover else before).append((s, pc, n_turns))
    res = {"marker": marker, "sessions": len(rows), "cutover": None}
    if not marker:
        res["note"] = "give --project-marker <substring of the working directory> and --project-cutover <ISO> to compute a saving"
    elif cutover is not None:
        mb = statistics.mean(p for _, p, _ in before) if before else None
        ma = statistics.mean(p for _, p, _ in after) if after else None
        res.update({"cutover": datetime.fromtimestamp(cutover, timezone.utc).isoformat(), "sessionsBefore": len(before),
                    "sessionsAfter": len(after), "meanProjectContextCharsBefore": round(mb) if mb is not None else None,
                    "meanProjectContextCharsAfter": round(ma) if ma is not None else None})
        if mb is not None and ma is not None:
            delta = mb - ma
            for s, _, n_turns in after:
                price = price_at(s, 0, gp)
                saving += delta / cpt * n_turns * price["cr"]
                turns_total += n_turns
            res["deltaChars"] = round(delta)
            res["turnsAfter"] = turns_total
    else:
        res["note"] = "give --project-cutover <ISO> to compute a saving"
    res["count"] = len(after) if cutover is not None else len(rows)
    res["savedTokens"] = round(res.get("deltaChars", 0) / cpt * turns_total) if cutover is not None else 0  # token-turns read from cache
    res["savedUsd"] = r6(saving)
    return res


def totals(sessions, since):
    cat = dict.fromkeys(("input", "cacheRead", "cacheWrite", "output"), 0.0)
    turns, warm, n_sessions = 0, 0.0, 0
    for s in sessions:
        seen = False
        for e in s.ev:
            if (e["t"] or 0) < since:
                continue
            if e["k"] == "req":
                turns += 1
                seen = True
                cat["input"] += e["c_in"]; cat["cacheRead"] += e["c_cr"]; cat["cacheWrite"] += e["c_cw"]; cat["output"] += e["c_out"]
            elif e["k"] == "usage":
                warm += e["cost"]
        n_sessions += seen
    total = sum(cat.values())
    k = 1000.0 / turns if turns else 0.0
    return {"sessions": n_sessions, "turns": turns, "costUsd": r6(total), "cacheWarmUsd": r6(warm),
            "byCategoryUsd": {a: r6(b) for a, b in cat.items()},
            "per1000Turns": {"total": r6(total * k), **{a: r6(b * k) for a, b in cat.items()}},
            "shareOfCost": {a: (round(b / total, 4) if total else 0) for a, b in cat.items()}}


def calibrate_bytes_per_token(sessions):
    """Median bytes per token over turns whose only new context is one large bash result:
    toolResult bytes / (prompt growth - the previous turn's output tokens)."""
    ratios = []
    for s in sessions:
        for a, b in zip(s.req, s.req[1:]):
            if any(a < c < b for c in s.comp):
                continue
            mid = [e for e in s.ev[a + 1:b]]
            res = [e for e in mid if e["k"] == "result"]
            if len(res) != 1 or res[0].get("name") != "bash" or any(e["k"] in ("user", "system", "compaction", "context") for e in mid):
                continue
            ea, eb = s.ev[a], s.ev[b]
            delta = (eb["in"] + eb["cr"] + eb["cw"]) - (ea["in"] + ea["cr"] + ea["cw"]) - ea["out"]
            if res[0]["bytes"] >= 4000 and delta > 500:
                ratios.append(res[0]["bytes"] / delta)
    if len(ratios) < 20:
        return {"samples": len(ratios), "bytesPerToken": None}
    return {"samples": len(ratios), "bytesPerToken": round(statistics.median(ratios), 2)}


# ---------------------------------------------------------------- main

def agent_dir():
    given = os.environ.get("PI_CODING_AGENT_DIR")
    return Path(given).expanduser() if given else Path.home() / ".pi" / "agent"


def build(args):
    since = parse_ts(args.since) if args.since else 0.0
    if args.since and since is None:
        sys.exit("bad --since: " + args.since)
    cutover = parse_ts(args.project_cutover) if args.project_cutover else None
    if args.project_cutover and cutover is None:
        sys.exit("bad --project-cutover: " + args.project_cutover)
    pattern = str(Path(args.sessions_dir).expanduser() / "*" / "*.jsonl") if args.sessions_dir else str(agent_dir() / "sessions" / "*" / "*.jsonl")
    sessions = []
    for p in sorted(glob.glob(pattern)):
        try:
            if since and os.path.getmtime(p) < since:  # nothing in it can be newer than its last write
                continue
        except OSError:
            continue
        s = load_session(p)
        if s is not None:
            sessions.append(s)
    gp = build_global_price(sessions)
    cal = calibrate_bytes_per_token(sessions)
    if args.bytes_per_token == "auto":
        bpt, bpt_src = (cal["bytesPerToken"], "calibrated from this machine's sessions") if cal["bytesPerToken"] else (3.5, "default (too few samples to calibrate)")
    else:
        bpt, bpt_src = float(args.bytes_per_token), "given by --bytes-per-token"
    cpt = float(args.chars_per_token)
    probes = sum(1 for s in sessions for e in s.ev if e["k"] == "probe")
    return {
        "since": args.since,
        "sessionsScanned": len(sessions),
        "probeRecords": probes,
        "assumptions": {
            "bytesPerToken": bpt, "bytesPerTokenSource": bpt_src, "charsPerToken": cpt, "calibration": cal,
            "residency": "removed tokens x (cacheWrite price + cacheRead price x requests until the next compaction or session end)",
            "cacheLifetime": "1 hour for every model (pi's long retention); a session on a shorter cache expires sooner, so "
                             "afterCacheExpiry can be undercounted there. A cache_warm usage entry counts as a use of the cache.",
            "idleCompactResend": "cost and tokens of the next request's cacheWrite + input (models that record cacheWrite as 0 "
                                 "bill the resent prompt as input); the no-compaction baseline is cacheRead within the lifetime, "
                                 "else the model's cacheWrite price (input price when it has none)",
            "prices": "per session and model: cost / tokens summed over assistant messages",
        },
        "items": {
            "idle-compact": item_idle(sessions, gp, since),
            "bash-cap": item_bash(sessions, gp, since, bpt),
            "team-goal": item_team_goal(sessions, gp, since, cpt, bpt),
            "lesson-search": item_lesson(sessions, gp, since, cpt, bpt),
            "handoff-summary": item_handoff(sessions, gp, since, cpt),
            "project-context": item_project_context(sessions, gp, since, args.project_marker, cutover, cpt),
        },
        "totals": totals(sessions, since),
    }


def table(rep):
    rows = [("item", "count", "saved tokens", "saved USD")]
    for name, it in rep["items"].items():
        if name == "handoff-summary":
            rows.append((name, str(it["count"]), "-", "-%.4f" % it["residencyCostUsd"] if it["count"] else "-0.0000"))
        else:
            rows.append((name, str(it.get("count", 0)), "%d" % it.get("savedTokens", 0), "%.4f" % it.get("savedUsd", 0)))
    w = [max(len(r[i]) for r in rows) for i in range(4)]
    out = ["  ".join(c.ljust(w[i]) if i == 0 else c.rjust(w[i]) for i, c in enumerate(r)) for r in rows]
    m = rep["items"]["idle-compact"]["idleRewritesWithoutCompaction"]
    out.append("")
    out.append("idle >1h full rewrites still happening: %d (cacheWrite $%.2f)" % (m["count"], m["costUsd"]))
    t = rep["totals"]
    out.append("period: %d sessions, %d turns, $%.2f; per 1000 turns: total $%.2f = cacheWrite $%.2f + cacheRead $%.2f + output $%.2f + input $%.2f"
               % (t["sessions"], t["turns"], t["costUsd"], t["per1000Turns"]["total"], t["per1000Turns"]["cacheWrite"],
                  t["per1000Turns"]["cacheRead"], t["per1000Turns"]["output"], t["per1000Turns"]["input"]))
    return "\n".join(out)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--since", help="ISO date or datetime (UTC when no zone is given); records and turns before it are ignored")
    ap.add_argument("--sessions-dir", help="directory holding <project>/<session>.jsonl (default: <agent dir>/sessions)")
    ap.add_argument("--project-marker", help="substring of the working directory selecting the project whose system prompt project_context length is compared")
    ap.add_argument("--project-cutover", help="ISO date/time of the project-context change; sessions started before and after it are compared (needs --project-marker)")
    ap.add_argument("--bytes-per-token", default="auto", help="bytes of bash output per token, or 'auto' (default): median over the sessions' own turns, 3.5 when fewer than 20 samples")
    ap.add_argument("--chars-per-token", default="3.0", help="chars of goal/lesson text per token (default 3.0)")
    ap.add_argument("--table", action="store_true", help="print a short table after the JSON")
    args = ap.parse_args(argv)
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    rep = build(args)
    print(json.dumps(rep, indent=2, ensure_ascii=False))
    if args.table:
        print()
        print(table(rep))


if __name__ == "__main__":
    main()
