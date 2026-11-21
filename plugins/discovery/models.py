"""Discovery data models, ported from the earlier discovery tool (models.py). Every event payload
the plugin writes is `{"schema": <class name>, "data": asdict(obj)}`, so any UI (web, Emacs) can pick
a renderer by schema name.

Example:
    rec = PaperRecord(paper_id="abc", status="inbox")
    wrap(rec)  # {"schema": "PaperRecord", "data": {"paper_id": "abc", ...}}
"""

from dataclasses import asdict, dataclass, field, fields
from typing import Any, Optional


def _pick(cls, data):
    """Keep only the keys that are fields of `cls` (tolerates extra keys in stored data).

    Example: _pick(RankerWeights, {"citation": 1, "junk": 2}) -> {"citation": 1}
    """
    names = {f.name for f in fields(cls)}
    return {k: v for k, v in (data or {}).items() if k in names}


def wrap(obj, schema=None):
    """Event payload for a dataclass (or a plain dict with an explicit schema).

    Example: wrap(PaperDecision(accepted=True))
    """
    data = asdict(obj) if hasattr(obj, "__dataclass_fields__") else obj
    return {"schema": schema or type(obj).__name__, "data": data}


@dataclass
class RankerWeights:
    """Weights of the heuristic (stage 1) score components.

    Example: RankerWeights(citation=0.3, influential=0.2, venue=0.1, year=0.2)
    """

    citation: float = 0.3
    influential: float = 0.2
    venue: float = 0.1
    year: float = 0.2
    keyword: float = 0.3
    sources: float = 0.2

    @classmethod
    def from_dict(cls, data):
        """Build from config, ignoring unknown keys.

        Example: RankerWeights.from_dict({"year": 0.5})
        """
        return cls(**_pick(cls, data))


@dataclass
class DiscoveryPreferences:
    """Optional preferences used to guide ranking and selection.

    Example: DiscoveryPreferences(include_keywords=["probing"], exclude_keywords=["survey"])
    """

    objective_type: str = "general"
    preferred_venues: list = field(default_factory=list)
    preferred_years: list = field(default_factory=list)
    include_keywords: list = field(default_factory=list)
    exclude_keywords: list = field(default_factory=list)
    venue_boosts: dict = field(default_factory=dict)
    keyword_boosts: dict = field(default_factory=dict)
    recency_mode: str = "balanced"  # "recent" | "balanced" | "any"
    weight_overrides: dict = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data):
        """Build from a stored dict.

        Example: DiscoveryPreferences.from_dict({"recency_mode": "recent"})
        """
        return cls(**_pick(cls, data))


@dataclass
class PaperScoreBreakdown:
    """Explainable score components for a paper.

    Example: PaperScoreBreakdown(heuristic_score=0.62, heuristic_reasons=["2 sources"])
    """

    topic_relevance_score: float = 0.0
    objective_relevance_score: float = 0.0
    final_score: float = 0.0
    boost_reasons: list = field(default_factory=list)
    citation_contribution: float = 0.0
    influential_contribution: float = 0.0
    venue_contribution: float = 0.0
    year_contribution: float = 0.0
    title_objective_keyword_contribution: float = 0.0
    preference_boost_contribution: float = 0.0
    sources_contribution: float = 0.0
    heuristic_score: float = 0.0
    heuristic_reasons: list = field(default_factory=list)

    @classmethod
    def from_dict(cls, data):
        """Build from a stored dict.

        Example: PaperScoreBreakdown.from_dict({"final_score": 0.4})
        """
        return cls(**_pick(cls, data))


@dataclass
class PaperDecision:
    """Acceptance/rejection decision and associated reasons.

    Example: PaperDecision(accepted=False, rejection_reasons=["off-topic"])
    """

    accepted: bool = False
    decision: str = ""  # "accept" | "reject" | "defer" | "" (undecided)
    decision_reasons: list = field(default_factory=list)
    rejection_reasons: list = field(default_factory=list)


@dataclass
class DiscoveryEvent:
    """Provenance of one candidate: which feed surfaced it, from which paper, at which hop.

    Example: DiscoveryEvent(paper_id="p9", status="discovered", source_type="citation",
                            source_paper_id="seed1", hop=1)
    """

    paper_id: str
    status: str
    source_type: str = ""
    source_paper_id: Optional[str] = None
    hop: int = 0
    reasons: list = field(default_factory=list)
    timestamp: Optional[str] = None
    event_type: str = "paper"


@dataclass
class PaperRecord:
    """Per-paper tracking record. Never stored: always rebuilt from the log by fold.py.

    Example: fold(events).papers["p9"]  # -> PaperRecord(status="inbox", ...)
    """

    paper_id: str
    metadata: dict = field(default_factory=dict)
    source_type: str = ""
    source_paper_id: Optional[str] = None
    hop: int = 0
    sources: list = field(default_factory=list)  # every (source_type, source_paper_id) seen
    status: str = "discovered"
    score_breakdown: PaperScoreBreakdown = field(default_factory=PaperScoreBreakdown)
    decision: PaperDecision = field(default_factory=PaperDecision)
    judgment: dict = field(default_factory=dict)
    summary: dict = field(default_factory=dict)
    retry_count: int = 0
    last_error: str = ""
    failed_stage: str = ""
    last_error_timestamp: Optional[str] = None


@dataclass
class DetailsAnnotation:
    """Structured summary of a paper (stage 3).

    Example: DetailsAnnotation(paperId="p9", key_idea="...", source_tier="latex")
    """

    paperId: str
    key_idea: str = ""
    closest_papers: dict = field(default_factory=dict)
    method: dict = field(default_factory=dict)
    datasets: list = field(default_factory=list)
    benchmarks: list = field(default_factory=list)
    results: dict = field(default_factory=dict)
    limitations: list = field(default_factory=list)
    objective_support: str = ""
    comparison_targets: list = field(default_factory=list)
    supporting_conditions: list = field(default_factory=list)
    use_case: str = ""
    evidence_type: str = ""
    code_url: str = ""
    source_tier: str = ""  # "latex" | "abstract"
    model: str = ""
    prompt_sha: str = ""
    llm_seq: Optional[int] = None

    @classmethod
    def from_llm(cls, paper_id, data: dict[str, Any]):
        """Build from model JSON, coercing obviously wrong types instead of failing.

        Example: DetailsAnnotation.from_llm("p9", {"key_idea": "x", "datasets": "SST-2"})
        """
        out = cls(paperId=paper_id)
        for f in fields(cls):
            if f.name in ("paperId", "source_tier", "model", "prompt_sha", "llm_seq"):
                continue
            if f.name not in data:
                continue
            value = data[f.name]
            default = getattr(out, f.name)
            if isinstance(default, list) and not isinstance(value, list):
                value = [value] if value else []
            elif isinstance(default, dict) and not isinstance(value, dict):
                value = {"0": value} if value else {}
            elif isinstance(default, str) and not isinstance(value, str):
                value = "" if value is None else str(value)
            setattr(out, f.name, value)
        return out
