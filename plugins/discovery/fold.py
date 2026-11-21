"""Rebuild discovery state from the session log. The log is the only state: PaperRecords, the
objective, the Emacs import and the LLM cache are all folds over `discovery.*` events.

Example:
    state = fold(kernel.call("log.readAll", {"session": s}))
    state.objective["text"]; state.papers["p9"].status; state.inbox()
"""

from dataclasses import dataclass, field

from models import PaperDecision, PaperRecord, PaperScoreBreakdown

DECISIONS = {"accept", "reject", "defer"}
# How far each status is along the pipeline; a later stage never moves a record backwards.
ORDER = {
    "discovered": 0,
    "scored": 1,
    "screened_out": 2,
    "judged": 2,
    "judged_out": 3,
    "summarized": 3,
    "inbox": 4,
}


def _data(event):
    """The `data` of a `{schema, data}` payload; a bare payload (e.g. posted by a UI) as is.

    Example: _data({"payload": {"schema": "X", "data": {"a": 1}}}) -> {"a": 1}
    """
    p = event.get("payload") or {}
    return p["data"] if isinstance(p, dict) and "data" in p and "schema" in p else p


@dataclass
class State:
    """Folded discovery state of one session.

    Example: State().papers  # {}
    """

    objective: dict = field(default_factory=dict)
    tags: dict = field(default_factory=dict)  # tag -> [ssid]
    notes: dict = field(default_factory=dict)  # ssid -> text
    papers: dict = field(default_factory=dict)  # paper_id -> PaperRecord
    judged_cache: dict = field(default_factory=dict)  # (paper_id, prompt_sha, model) -> judgment
    summary_cache: dict = field(default_factory=dict)  # (paper_id, prompt_sha, model) -> summary
    runs: list = field(default_factory=list)
    invalid: list = field(default_factory=list)  # seqs of ignored (malformed) user events

    def record(self, pid):
        """Get or create the record of a paper.

        Example: state.record("p9").status
        """
        if pid not in self.papers:
            self.papers[pid] = PaperRecord(paper_id=pid)
        return self.papers[pid]

    def advance(self, pid, status):
        """Move a record forward to `status` (never backwards).

        Example: state.advance("p9", "judged")
        """
        rec = self.record(pid)
        if ORDER.get(status, 0) >= ORDER.get(rec.status, 0):
            rec.status = status

    def seeds(self):
        """Seed paper ids: tagged papers in the objective's scopes (all tags if none), plus accepted.

        Example: state.seeds()  # ["s1", "s2", "accepted9"]
        """
        scopes = self.objective.get("scopes") or list(self.tags)
        out = []
        for tag in scopes:
            out += [p for p in self.tags.get(tag, []) if p not in out]
        out += [
            p for p, r in self.papers.items() if r.decision.decision == "accept" and p not in out
        ]
        return out

    def rejected(self):
        """Ids of papers the user rejected.

        Example: state.rejected()  # ["p3"]
        """
        return [p for p, r in self.papers.items() if r.decision.decision == "reject"]

    def inbox(self, include_deferred=False):
        """Summarized papers without a decision (optionally deferred ones too), best first.

        Example: [r.paper_id for r in state.inbox()]
        """
        out = []
        for r in self.papers.values():
            d = r.decision.decision
            if r.status == "inbox" and (not d or (include_deferred and d == "defer")):
                out.append(r)
        return sorted(out, key=lambda r: -(r.judgment.get("score") or 0))


def _decision(state, event):
    """Apply a `discovery.decision` event (from a UI or a tool); malformed ones are ignored."""
    d = _data(event)
    pid = d.get("paper_id")
    choice = d.get("decision")
    reasons = d.get("reasons") or []
    if not isinstance(pid, str) or choice not in DECISIONS or not isinstance(reasons, list):
        state.invalid.append(event.get("seq"))
        return
    reasons = [str(x) for x in reasons]
    state.record(pid).decision = PaperDecision(
        accepted=choice == "accept",
        decision=choice,
        decision_reasons=reasons if choice != "reject" else [],
        rejection_reasons=reasons if choice == "reject" else [],
    )


def _import(state, event):
    """Apply an Emacs export: `{tags: {tag: [ssid | {PAPERID, NOTES?}]}, notes: {ssid: text}}`.

    The s2cache search-scopes file format (`{scope: [{"PAPERID": ...}]}`) is accepted as `tags`.
    """
    d = _data(event)
    tags = d.get("tags", d if "notes" not in d else {})
    if not isinstance(tags, dict):
        state.invalid.append(event.get("seq"))
        return
    state.tags = {}
    state.notes = dict(d.get("notes") or {})
    for tag, items in tags.items():
        ids = []
        for item in items if isinstance(items, list) else []:
            if isinstance(item, dict):
                pid = item.get("PAPERID") or item.get("paper_id")
                note = item.get("NOTES") or item.get("COMMENTS") or item.get("notes")
                if pid and note and pid not in state.notes:
                    state.notes[str(pid)] = str(note)
            else:
                pid = item
            if pid:
                ids.append(str(pid))
        state.tags[str(tag)] = ids


def fold(events):
    """Fold a session's events into a State.

    Example: fold([{"kind": "discovery.objective", "payload": {"text": "probing"}}]).objective
    """
    state = State()
    for e in events:
        kind = e.get("kind", "")
        if not kind.startswith("discovery."):
            continue
        d = _data(e)
        if kind == "discovery.objective":
            if isinstance(d, dict) and isinstance(d.get("text"), str):
                state.objective = d
            else:
                state.invalid.append(e.get("seq"))
        elif kind == "discovery.import":
            _import(state, e)
        elif kind == "discovery.decision":
            _decision(state, e)
        elif kind == "discovery.candidates":
            for c in d.get("items", []):
                rec = state.record(c["paper_id"])
                if not rec.metadata:
                    rec.metadata = c.get("metadata", {})
                    rec.source_type = c.get("source_type", "")
                    rec.source_paper_id = c.get("source_paper_id")
                    rec.hop = c.get("hop", 0)
                for src in c.get("sources", []):
                    if src not in rec.sources:
                        rec.sources.append(src)
        elif kind == "discovery.scores":
            for s in d.get("items", []):
                rec = state.record(s["paper_id"])
                rec.score_breakdown = PaperScoreBreakdown.from_dict(s.get("score"))
                state.advance(s["paper_id"], s.get("status") or "scored")
        elif kind == "discovery.judged":
            pid = d["paper_id"]
            state.record(pid).judgment = d
            state.judged_cache[(pid, d.get("prompt_sha"), d.get("model"))] = d
            state.advance(pid, "judged" if d.get("relevant") else "judged_out")
        elif kind == "discovery.summary":
            pid = d["paperId"]
            state.record(pid).summary = d
            state.summary_cache[(pid, d.get("prompt_sha"), d.get("model"))] = d
            state.advance(pid, "inbox")
        elif kind == "discovery.error":
            rec = state.record(d["paper_id"])
            rec.retry_count += 1
            rec.last_error = d.get("error", "")
            rec.failed_stage = d.get("stage", "")
            rec.last_error_timestamp = str(e.get("ts", ""))
        elif kind == "discovery.run":
            state.runs.append(d)
    return state
