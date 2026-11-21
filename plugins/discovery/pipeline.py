"""The triage run: feeds -> dedupe -> heuristic score -> LLM judge (abstract) -> LLM summary.

Deterministic stages first; the model only judges what they hand it. Every stage writes
`discovery.*` events; every model call goes through the kernel (`llm.complete`, logged as
`llm_call`). Limits are enforced here, in code.

Example:
    result = run(kernel, ctx, cfg, limits={"judge": 10})
    result["data"]["data"]["counts"]  # {"candidates": 120, "judged": 10, "summarized": 4, ...}
"""

import datetime
from dataclasses import asdict
import hashlib
import json
import math
import os
import re

from fold import fold
from models import (
    DetailsAnnotation,
    DiscoveryPreferences,
    PaperScoreBreakdown,
    RankerWeights,
    wrap,
)
from s2client import S2Client, compact
from source import Source

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_LIMITS = {
    "maxSeeds": 20,
    "maxCandidates": 300,
    "recommend": 30,
    "judge": 30,
    "summarize": 10,
    "llmCalls": 60,
    "maxSourceChars": 120_000,
}


def load_prompt(name):
    """Prompt template text and its sha256 (part of every LLM cache key).

    Example: text, sha = load_prompt("judge")
    """
    with open(os.path.join(HERE, "prompts", name + ".md"), encoding="utf-8") as f:
        text = f.read()
    return text, hashlib.sha256(text.encode()).hexdigest()[:16]


def parse_json(text):
    """First JSON object in a model answer (tolerates code fences and chatter), or None.

    Example: parse_json('```json\\n{"a": 1}\\n```') -> {"a": 1}
    """
    text = re.sub(r"```(?:json)?", "", text or "")
    start = text.find("{")
    while start != -1:
        depth = 0
        for i in range(start, len(text)):
            if text[i] == "{":
                depth += 1
            elif text[i] == "}":
                depth -= 1
                if depth == 0:
                    try:
                        value = json.loads(text[start : i + 1])
                        return value if isinstance(value, dict) else None
                    except ValueError:
                        break
        start = text.find("{", start + 1)
    return None


def heuristic(meta, n_sources, prefs, weights, this_year):
    """Stage-1 score of one candidate. Returns (PaperScoreBreakdown, excluded_reason | None).

    Example: heuristic({"title": "Probing BERT", "year": 2024}, 2, DiscoveryPreferences(),
                       RankerWeights(), 2026)
    """
    text = f"{meta.get('title') or ''} {meta.get('abstract') or ''}".lower()
    for kw in prefs.exclude_keywords:
        if kw.lower() in text:
            return PaperScoreBreakdown(heuristic_reasons=[f"excluded: '{kw}'"]), f"keyword '{kw}'"
    w = RankerWeights.from_dict({**vars(weights), **prefs.weight_overrides})
    s = PaperScoreBreakdown()
    reasons = []
    cites = meta.get("citationCount") or 0
    s.citation_contribution = w.citation * min(1.0, math.log1p(cites) / math.log1p(1000))
    infl = meta.get("influentialCitationCount") or 0
    s.influential_contribution = w.influential * min(1.0, math.log1p(infl) / math.log1p(100))
    venue = (meta.get("venue") or "").lower()
    vb = max([b for v, b in prefs.venue_boosts.items() if v.lower() in venue] or [0.0])
    if venue and any(v.lower() in venue for v in prefs.preferred_venues):
        vb = max(vb, 1.0)
    s.venue_contribution = w.venue * min(1.0, vb)
    try:
        age = max(0, this_year - int(meta.get("year")))
    except (TypeError, ValueError):
        age = None
    if age is not None:
        span = {"recent": 5, "balanced": 15}.get(prefs.recency_mode)
        y = max(0.0, 1 - age / span) if span else 0.0
        if prefs.preferred_years and int(meta.get("year")) in prefs.preferred_years:
            y = 1.0
        s.year_contribution = w.year * y
    hits = [k for k in prefs.include_keywords if k.lower() in text]
    boost = sum(b for k, b in prefs.keyword_boosts.items() if k.lower() in text)
    kw = (len(hits) / len(prefs.include_keywords) if prefs.include_keywords else 0) + boost
    s.title_objective_keyword_contribution = w.keyword * min(1.0, kw)
    if hits:
        reasons.append("keywords: " + ", ".join(hits))
    s.sources_contribution = w.sources * min(1.0, (n_sources - 1) / 3)
    if n_sources > 1:
        reasons.append(f"{n_sources} sources")
    s.heuristic_score = round(
        s.citation_contribution
        + s.influential_contribution
        + s.venue_contribution
        + s.year_contribution
        + s.title_objective_keyword_contribution
        + s.sources_contribution,
        4,
    )
    s.final_score = s.heuristic_score
    s.heuristic_reasons = reasons
    return s, None


class Run:
    """One discovery_run call. Holds the budget and writes the events.

    Example: Run(kernel, ctx, cfg, limits).execute()
    """

    def __init__(self, kernel, ctx, cfg, limits, data_dir):
        """Bind kernel, tool context, plugin config and limits."""
        self.kernel = kernel
        self.ctx = ctx
        self.cfg = cfg
        self.limits = {**DEFAULT_LIMITS, **(cfg.get("limits") or {}), **(limits or {})}
        self.s2 = S2Client(cfg.get("s2") or {})
        self.source = Source(cfg.get("arxiv") or {}, os.path.join(data_dir, "src"))
        self.memo_dir = os.path.join(data_dir, "memo")
        os.makedirs(self.memo_dir, exist_ok=True)
        self.model = (cfg.get("llm") or {}).get("model") or "default"
        self.llm_calls = 0
        self.counts = {"candidates": 0, "screened_out": 0, "judged": 0, "relevant": 0}
        self.counts.update({"summarized": 0, "cached": 0, "errors": 0})

    # ---- plumbing
    def append(self, kind, payload):
        """Append one event to the session.

        Example: self.append("discovery.error", {...})
        """
        return self.kernel.call(
            "log.append", {"session": self.ctx.session, "kind": kind, "payload": payload}
        )

    def error(self, pid, stage, err):
        """Log a per-paper error and keep going.

        Example: self.error("p9", "summary", "no JSON in answer")
        """
        self.counts["errors"] += 1
        self.append(
            "discovery.error",
            wrap({"paper_id": pid, "stage": stage, "error": str(err)[:500]}, "DiscoveryError"),
        )

    def memo_path(self, kind, pid, prompt_sha, input_text):
        """Disk cache file for one model answer (shared across sessions)."""
        key = f"{kind}|{pid}|{prompt_sha}|{self.model}|{hashlib.sha256(input_text.encode()).hexdigest()}"
        return os.path.join(self.memo_dir, hashlib.sha256(key.encode()).hexdigest() + ".json")

    def complete(self, kind, pid, prompt_sha, prompt):
        """Model answer as a dict: (data, llm_seq, cached). Uses the disk memo, counts the budget.

        Example: data, seq, cached = self.complete("judge", "p9", sha, prompt)
        """
        path = self.memo_path(kind, pid, prompt_sha, prompt)
        if os.path.exists(path):
            with open(path, encoding="utf-8") as f:
                self.counts["cached"] += 1
                return json.load(f), None, True
        if self.llm_calls >= self.limits["llmCalls"]:
            raise BudgetExhausted()
        self.llm_calls += 1
        answer = self.kernel.call(
            "llm.complete",
            {
                "session": self.ctx.session,
                "purpose": f"discovery.{kind}:{pid}",
                "messages": [{"role": "user", "content": prompt}],
            },
        )
        data = parse_json(answer.get("content", ""))
        if data is None:
            raise ValueError("model answer had no JSON object")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f)
        return data, answer.get("seq"), False

    # ---- stages
    def gather(self, state):
        """Feeds -> new candidate items (deduped against the log). Returns {pid: item}."""
        seeds = state.seeds()[: self.limits["maxSeeds"]]
        if not seeds:
            raise ValueError(
                "no seed papers: import Emacs tags (discovery_import) or accept papers first"
            )
        found = {}

        def add(paper, source_type, source_id, hop):
            """Add one candidate, merging sources when it was found more than once."""
            pid = paper["paperId"]
            item = found.setdefault(
                pid,
                {
                    "paper_id": pid,
                    "status": "discovered",
                    "source_type": source_type,
                    "source_paper_id": source_id,
                    "hop": hop,
                    "sources": [],
                    "metadata": compact(paper),
                },
            )
            src = [source_type, source_id]
            if src not in item["sources"]:
                item["sources"].append(src)

        for i, seed in enumerate(seeds):
            self.ctx.check()
            self.ctx.progress(f"feeds: seed {i + 1}/{len(seeds)}")
            hop = state.papers[seed].hop + 1 if seed in state.papers else 1
            try:
                data = self.s2.paper(seed)
            except OSError as e:
                self.error(seed, "feed", e)
                continue
            for p in data["citations"]:
                add(p, "citation", seed, hop)
            for p in data["references"]:
                add(p, "reference", seed, hop)
        if self.limits["recommend"]:
            try:
                for p in self.s2.recommend(seeds, state.rejected(), self.limits["recommend"]):
                    add(p, "recommendation", None, 1)
            except OSError as e:
                self.error("-", "recommend", e)
        done = {
            p
            for p, r in state.papers.items()
            if r.status not in ("discovered", "scored") or r.decision.decision
        }
        return {p: v for p, v in found.items() if p not in done and p not in seeds}

    def execute(self):
        """Run every stage; returns the tool result dict."""
        events = self.kernel.call("log.readAll", {"session": self.ctx.session})
        state = fold(events)
        if not state.objective.get("text"):
            raise ValueError("no objective: call discovery_objective first")
        prefs = DiscoveryPreferences.from_dict(state.objective.get("preferences"))
        run_id = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%S")
        self.append(
            "discovery.run",
            wrap({"run_id": run_id, "phase": "start", "limits": self.limits}, "DiscoveryRun"),
        )
        stopped = None
        try:
            self.stages(state, prefs)
        except BudgetExhausted:
            stopped = "llm call budget exhausted"
        state = fold(self.kernel.call("log.readAll", {"session": self.ctx.session}))
        inbox = state.inbox()
        self.append(
            "discovery.run",
            wrap(
                {"run_id": run_id, "phase": "end", "counts": self.counts, "stopped": stopped},
                "DiscoveryRun",
            ),
        )
        lines = [f"Run {run_id}: " + ", ".join(f"{k} {v}" for k, v in self.counts.items())]
        if stopped:
            lines.append(f"Stopped early: {stopped}.")
        lines.append(f"Inbox ({len(inbox)} undecided):")
        for r in inbox[:20]:
            lines.append(
                f"- {r.paper_id} | {r.metadata.get('title', '?')} ({r.metadata.get('year', '?')})"
                f" | score {r.judgment.get('score')} | {r.judgment.get('why', '')}"
            )
        return {
            "content": "\n".join(lines),
            "data": wrap(
                {"run_id": run_id, "counts": self.counts, "inbox": [r.paper_id for r in inbox]},
                "DiscoveryRun",
            ),
        }

    def stages(self, state, prefs):
        """Feeds, score, judge, summarize (raises BudgetExhausted when the model budget runs out)."""
        new = self.gather(state)
        items = list(new.values())[: self.limits["maxCandidates"]]
        fresh = [i for i in items if i["paper_id"] not in state.papers]
        self.counts["candidates"] = len(fresh)
        if items:
            self.append("discovery.candidates", wrap({"items": items}, "DiscoveryEvent[]"))
        state = fold(self.kernel.call("log.readAll", {"session": self.ctx.session}))

        # stage 1: heuristic over every candidate still at "discovered"/"scored"
        this_year = datetime.date.today().year
        weights = RankerWeights.from_dict(self.cfg.get("weights"))
        pool = [
            r
            for r in state.papers.values()
            if r.status in ("discovered", "scored") and not r.decision.decision and r.metadata
        ]
        scores = []
        for r in pool:
            s, excluded = heuristic(r.metadata, max(1, len(r.sources)), prefs, weights, this_year)
            scores.append(
                {
                    "paper_id": r.paper_id,
                    "score": asdict(s),
                    "status": "screened_out" if excluded else "scored",
                }
            )
            if excluded:
                self.counts["screened_out"] += 1
        if scores:
            self.append("discovery.scores", wrap({"items": scores}, "PaperScoreBreakdown[]"))
        ranked = sorted(
            (s for s in scores if s["status"] == "scored"),
            key=lambda s: -s["score"]["heuristic_score"],
        )[: self.limits["judge"]]

        # stage 2: model judgment on title + abstract
        judge_t, judge_sha = load_prompt("judge")
        objective = state.objective["text"]
        pref_text = json.dumps({k: v for k, v in vars(prefs).items() if v}, ensure_ascii=False)
        relevant = []
        for i, s in enumerate(ranked):
            self.ctx.check()
            pid = s["paper_id"]
            rec = state.papers[pid]
            self.ctx.progress(f"judge {i + 1}/{len(ranked)}: {rec.metadata.get('title', pid)[:60]}")
            cached = state.judged_cache.get((pid, judge_sha, self.model))
            if cached:
                if cached.get("relevant"):
                    relevant.append(cached)
                continue
            notes = [
                f"- {state.notes[src]}" for _, src in rec.sources if src and src in state.notes
            ]
            paper = json.dumps(
                {k: rec.metadata.get(k) for k in ("title", "year", "venue", "authors", "abstract")},
                ensure_ascii=False,
            )
            prompt = judge_t.format(
                objective=objective,
                preferences=pref_text or "(none)",
                notes="\n".join(notes) or "(none)",
                paper=paper,
            )
            try:
                data, seq, cached_disk = self.complete("judge", pid, judge_sha, prompt)
            except BudgetExhausted:
                raise
            except Exception as e:
                self.error(pid, "judge", e)
                continue
            try:
                score = max(0.0, min(1.0, float(data.get("score") or 0)))
            except (TypeError, ValueError):
                score = 0.0
            j = {
                "paper_id": pid,
                "relevant": bool(data.get("relevant")),
                "score": score,
                "why": str(data.get("why") or "")[:1000],
                "scope": data.get("scope"),
                "prompt_sha": judge_sha,
                "model": self.model,
                "llm_seq": seq,
                "cached": cached_disk,
            }
            self.append("discovery.judged", wrap(j, "Judgment"))
            self.counts["judged"] += 1
            if j["relevant"]:
                relevant.append(j)
        self.counts["relevant"] = len(relevant)
        # papers judged relevant in earlier runs but not summarized yet (budget ran out)
        have = {j["paper_id"] for j in relevant}
        for r in state.papers.values():
            if r.status == "judged" and r.paper_id not in have and not r.decision.decision:
                relevant.append(r.judgment)

        # stage 3: structured summary, best first
        sum_t, sum_sha = load_prompt("summary")
        relevant.sort(key=lambda j: -j["score"])
        for i, j in enumerate(relevant[: self.limits["summarize"]]):
            self.ctx.check()
            pid = j["paper_id"]
            if (pid, sum_sha, self.model) in state.summary_cache:
                continue
            rec = state.papers[pid]
            self.ctx.progress(f"summary {i + 1}: {rec.metadata.get('title', pid)[:60]}")
            arxiv = (rec.metadata.get("externalIds") or {}).get("ArXiv")
            text = self.source.latex(str(arxiv)) if arxiv else None
            tier = "latex" if text else "abstract"
            if not text:
                text = f"{rec.metadata.get('title', '')}\n\n{rec.metadata.get('abstract') or ''}"
            text = text[: self.limits["maxSourceChars"]]
            prompt = sum_t.format(objective=state.objective["text"], source_kind=tier, text=text)
            try:
                data, seq, cached_disk = self.complete("summary", pid, sum_sha, prompt)
            except BudgetExhausted:
                raise
            except Exception as e:
                self.error(pid, "summary", e)
                continue
            ann = DetailsAnnotation.from_llm(pid, data)
            ann.source_tier = tier
            ann.model = self.model
            ann.prompt_sha = sum_sha
            ann.llm_seq = seq
            self.append("discovery.summary", wrap(ann))
            self.counts["summarized"] += 1


class BudgetExhausted(Exception):
    """The run used its `llmCalls` limit.

    Example: raise BudgetExhausted()
    """
