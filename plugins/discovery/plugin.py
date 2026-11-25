"""discovery: research-paper triage as a harness process plugin.

Feeds (citations/references of your tagged or accepted papers, S2 recommendations) -> dedupe ->
heuristic score -> model judgment on the abstract -> structured summary -> an inbox you decide on.
State lives only in the session log (`discovery.*` events); model calls go through the kernel.

Example (from a UI or Emacs, with the kernel token):
    POST /api/sessions/<id>/events {"kind": "discovery.import", "payload": {"tags": {...}, "notes": {...}}}
    POST /api/sessions/<id>/events {"kind": "discovery.objective", "payload": {"text": "..."}}
    agent: discovery_run {}  ->  discovery_inbox {}
    POST /api/sessions/<id>/events {"kind": "discovery.decision",
                                    "payload": {"paper_id": "abc", "decision": "reject", "reasons": ["off-topic"]}}
"""

import json
import os
from dataclasses import asdict

from citations import bib_entries, resolve
from fold import fold
from s2client import S2Client, compact
from source import Source
from models import DiscoveryPreferences, wrap
from models import RankerWeights
from pipeline import DEFAULT_LIMITS, Run
from proto import Plugin

STATE = {"config": {}, "effective": {}, "dataDir": "."}

TOOLS = [
    {
        "name": "discovery_objective",
        "description": "Set the discovery objective for this session: what the papers should help with, "
        "which Emacs tags are the seeds (empty = all), and optional ranking preferences.",
        "tier": "READ",
        "parameters": {
            "type": "object",
            "properties": {
                "text": {
                    "type": "string",
                    "description": "The research objective, a few sentences",
                },
                "scopes": {"type": "array", "items": {"type": "string"}},
                "preferences": {
                    "type": "object",
                    "description": "include_keywords, exclude_keywords, preferred_venues, "
                    "venue_boosts, keyword_boosts, recency_mode (recent|balanced|any)",
                },
            },
            "required": ["text"],
        },
    },
    {
        "name": "discovery_import",
        "description": "Import the Emacs tags/notes export from the configured file (config emacsExport).",
        "tier": "READ",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "name": "discovery_run",
        "description": "Run one triage pass: find new candidate papers, score, judge and summarize the "
        "best. Spends model calls (bounded by limits). Returns the inbox.",
        "tier": "ACT",
        "timeoutMs": 3_600_000,
        "parameters": {
            "type": "object",
            "properties": {
                "limits": {
                    "type": "object",
                    "description": "Optional overrides: maxSeeds, maxCandidates, recommend, judge, "
                    "summarize, llmCalls, maxSourceChars",
                }
            },
        },
    },
    {
        "name": "discovery_inbox",
        "description": "List summarized papers that are waiting for the user's decision.",
        "tier": "READ",
        "parameters": {
            "type": "object",
            "properties": {
                "limit": {"type": "integer"},
                "include_deferred": {"type": "boolean"},
            },
        },
    },
    {
        "name": "discovery_resolve_citations",
        "description": "Map a paper's LaTeX citation keys (from its arXiv .bib/.bbl) to Semantic "
        "Scholar papers among its references: DOI, arXiv id, title, then fuzzy title+authors. "
        "Use it to tell which \\cite{key} in the source is which paper.",
        "tier": "READ",
        "parameters": {
            "type": "object",
            "properties": {
                "paper_id": {"type": "string", "description": "Semantic Scholar paper id"},
                "arxiv_id": {
                    "type": "string",
                    "description": "Optional: arXiv id of the source, when S2 has none",
                },
                "unresolved_only": {"type": "boolean"},
            },
            "required": ["paper_id"],
        },
    },
    {
        "name": "discovery_paper",
        "description": "Everything known about one paper: metadata, provenance (which feed and seed "
        "surfaced it), score breakdown, judgment, summary, decision, errors.",
        "tier": "READ",
        "parameters": {
            "type": "object",
            "properties": {"paper_id": {"type": "string"}},
            "required": ["paper_id"],
        },
    },
]

CONTEXT = (
    "Paper discovery tools are available. The user decides on papers (accept/reject/defer) "
    "in their UI; you never decide for them. Use discovery_inbox and discovery_paper to discuss "
    "candidates, and discovery_run only when the user asks for new candidates."
)


def init(params):
    """Answer initialize: tools, accepted UI event kinds, context.

    Example: init({"config": {...}, "dataDir": "/x"})["tools"][0]["name"]
    """
    STATE["config"] = params.get("config") or {}
    STATE["dataDir"] = params.get("dataDir") or "."
    cfg = STATE["config"]
    s2 = cfg.get("s2") or {}
    effective = {
        **cfg,
        "s2": {
            "url": "http://127.0.0.1:9999",
            "paper": "/s2_paper_local",
            "recommend": "/s2_recommendations",
            "timeout": 120,
            **s2,
        },
        "arxiv": {
            "srcUrl": "https://arxiv.org/src/{id}",
            "timeout": 60,
            **(cfg.get("arxiv") or {}),
        },
        "limits": {**DEFAULT_LIMITS, **(cfg.get("limits") or {})},
        "weights": asdict(RankerWeights.from_dict(cfg.get("weights"))),
    }
    STATE["effective"] = effective  # what Run uses: one place for the defaults
    return {
        "effectiveConfig": effective,
        "tools": TOOLS,
        "userEvents": ["discovery.decision", "discovery.import", "discovery.objective"],
        "context": [{"id": "discovery", "text": CONTEXT, "requiresTools": True}],
    }


def state_of(ctx):
    """Fold this session's log.

    Example: state_of(ctx).inbox()
    """
    return fold(ctx.kernel.call("log.readAll", {"session": ctx.session}))


def append(ctx, kind, payload):
    """Append one event to the tool's session.

    Example: append(ctx, "discovery.objective", wrap({...}, "Objective"))
    """
    return ctx.kernel.call("log.append", {"session": ctx.session, "kind": kind, "payload": payload})


def record_view(rec):
    """JSON-able view of a PaperRecord.

    Example: record_view(state.papers["p9"])["status"]
    """
    return asdict(rec)


def resolve_citations(args):
    """discovery_resolve_citations: bib entries of the paper's source, matched to its S2 references.

    Example: resolve_citations({"paper_id": "abc"})["data"]["data"]["resolved"]
    """
    cfg = STATE["effective"] or STATE["config"]
    pid = args["paper_id"]
    try:
        info = S2Client(cfg.get("s2") or {}).paper(pid)
    except OSError as e:
        return {"content": f"s2cache error for {pid}: {e}", "isError": True}
    arxiv = args.get("arxiv_id") or (info["details"].get("externalIds") or {}).get("ArXiv")
    if not arxiv:
        return {"content": f"{pid} has no arXiv id; pass arxiv_id.", "isError": True}
    src = Source(cfg.get("arxiv") or {}, os.path.join(STATE["dataDir"], "src"))
    files = src.members(str(arxiv), (".bib", ".bbl"))
    if not files:
        return {"content": f"No arXiv source (or no .bib/.bbl) for {arxiv}.", "isError": True}
    try:
        entries = bib_entries(files)
    except ImportError:
        return {
            "content": "This source has .bib files: install bibtexparser (pip install bibtexparser).",
            "isError": True,
        }
    if not entries:
        return {"content": f"No bibliography entries in the source of {arxiv}.", "isError": True}
    rows = resolve(entries, info["references"])
    for r in rows:
        r["paper"] = compact(r["paper"]) if r["paper"] else None
    n_ok = sum(1 for r in rows if r["paper"])
    shown = [r for r in rows if not r["paper"]] if args.get("unresolved_only") else rows
    lines = [
        f"{n_ok}/{len(rows)} citation keys of {arxiv} resolved "
        f"against {len(info['references'])} S2 references ({', '.join(sorted(files))})."
    ]
    for r in shown:
        p = r["paper"]
        target = (
            f"{p.get('paperId')} | {p.get('title')}"
            if p
            else (r["arxiv"] and f"arXiv:{r['arxiv']}") or "?"
        )
        lines.append(f"- {r['key']}: {r['method']} {r['score']} -> {target}")
    view = {
        "paper_id": pid,
        "arxiv": str(arxiv),
        "resolved": n_ok,
        "total": len(rows),
        "items": rows,
    }
    return {"content": "\n".join(lines)[:12000], "data": wrap(view, "CitationMap")}


def tool(name, args, ctx):
    """Dispatch one tool call.

    Example: tool("discovery_inbox", {"limit": 5}, ctx)
    """
    if name == "discovery_objective":
        prefs = DiscoveryPreferences.from_dict(args.get("preferences"))
        obj = {
            "text": args["text"],
            "scopes": args.get("scopes") or [],
            "preferences": asdict(prefs),
        }
        append(ctx, "discovery.objective", wrap(obj, "Objective"))
        return {"content": "Objective set.", "data": wrap(obj, "Objective")}
    if name == "discovery_import":
        path = STATE["config"].get("emacsExport")
        if not path or not os.path.exists(path):
            return {
                "content": "No Emacs export: set config emacsExport to an existing file.",
                "isError": True,
            }
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        append(ctx, "discovery.import", wrap(data, "EmacsExport"))
        st = state_of(ctx)
        n = sum(len(v) for v in st.tags.values())
        return f"Imported {len(st.tags)} tags ({n} tagged papers) and {len(st.notes)} notes."
    if name == "discovery_run":
        return Run(
            ctx.kernel, ctx, STATE["effective"], args.get("limits"), STATE["dataDir"]
        ).execute()
    if name == "discovery_inbox":
        st = state_of(ctx)
        items = st.inbox(bool(args.get("include_deferred")))[: int(args.get("limit") or 20)]
        lines = [f"{len(items)} papers waiting for a decision:"]
        for r in items:
            lines.append(
                f"- {r.paper_id} | {r.metadata.get('title', '?')} ({r.metadata.get('year', '?')})"
                f" | {r.judgment.get('score')} | {r.summary.get('key_idea') or r.judgment.get('why', '')}"
            )
        return {
            "content": "\n".join(lines),
            "data": wrap([record_view(r) for r in items], "PaperRecord[]"),
        }
    if name == "discovery_resolve_citations":
        return resolve_citations(args)
    if name == "discovery_paper":
        st = state_of(ctx)
        rec = st.papers.get(args["paper_id"])
        if rec is None:
            return {
                "content": f"Unknown paper {args['paper_id']} in this session.",
                "isError": True,
            }
        view = record_view(rec)
        return {
            "content": json.dumps(view, ensure_ascii=False)[:12000],
            "data": wrap(view, "PaperRecord"),
        }
    return {"content": f"unknown tool {name}", "isError": True}


if __name__ == "__main__":
    Plugin(init, tool).serve()
