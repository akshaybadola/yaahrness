# discovery
Research-paper triage. Candidates come from your local s2cache service (citations and references of
your tagged or accepted papers, and S2 recommendations with your rejections as negatives). They are
de-duplicated against the log, scored by a heuristic, judged by a model on title and abstract, and
the best get a structured summary (from arXiv LaTeX when there is one, else the abstract). They then
wait in an inbox until you decide. **State is the session log only**: every record is a fold over
`discovery.*` events (`fold.py`).

## Interfaces
| kind | name | details |
|---|---|---|
| runtime | process | `python3 plugin.py`, stdlib only |
| permissions | `llm` | model calls via the kernel's `llm.complete`; each one is logged as an `llm_call` event (keys never reach the plugin) |
| uses (service) | `llm` | through `llm.complete` |
| tool | `discovery_objective` | READ. `{text, scopes?, preferences?}` → `discovery.objective` |
| tool | `discovery_import` | READ. Reads the file in config `emacsExport` → `discovery.import` |
| tool | `discovery_run` | ACT. One triage pass, bounded by `limits`; progress lines while it runs |
| tool | `discovery_inbox` | READ. `{limit?, include_deferred?}` → `PaperRecord[]` |
| tool | `discovery_resolve_citations` | READ. `{paper_id, arxiv_id?, unresolved_only?}` → `CitationMap` `{items: [{key, title, method: doi\|arxiv\|title\|fuzzy\|arxiv_only\|none, score, paper, arxiv}]}`. Bib entries come from the arXiv source's `.bib` files (needs `bibtexparser`, 1.x or 2.x) or else its `.bbl`, and are matched against the paper's S2 references |
| tool | `discovery_paper` | READ. `{paper_id}` → `PaperRecord` (provenance, scores, judgment, summary, decision, errors) |
| user events | `discovery.decision` `discovery.import` `discovery.objective` | posted by a UI (web, Emacs) to `POST /api/sessions/:id/events` |
| context | `discovery` | short note: the user decides; run only on request |
| routes / policies / services provided | – | |

## Events (payload `{schema, data}`, so a UI picks a renderer by schema name)
| kind | schema | written by |
|---|---|---|
| `discovery.objective` | `Objective` `{text, scopes[], preferences: DiscoveryPreferences}` | tool or UI |
| `discovery.import` | `EmacsExport` `{tags: {tag: [ssid \| {PAPERID, NOTES?}]}, notes: {ssid: text}}`; the latest import wins. The s2cache search-scopes format works as `tags` | tool or UI |
| `discovery.decision` | bare `{paper_id, decision: accept\|reject\|defer, reasons?[]}` | UI; malformed ones are ignored by the fold |
| `discovery.run` | `DiscoveryRun` `{run_id, phase: start\|end, limits \| counts, stopped}` | run |
| `discovery.candidates` | `DiscoveryEvent[]` `{items: [{paper_id, source_type, source_paper_id, hop, sources[], metadata}]}` | run |
| `discovery.scores` | `PaperScoreBreakdown[]` `{items: [{paper_id, score, status: scored\|screened_out}]}` | run |
| `discovery.judged` | `Judgment` `{paper_id, relevant, score, why, scope, prompt_sha, model, llm_seq, cached}` | run |
| `discovery.summary` | `DetailsAnnotation` (+ `source_tier`, `model`, `prompt_sha`, `llm_seq`) | run |
| `discovery.error` | `DiscoveryError` `{paper_id, stage, error}` | run |

Status of a paper: `discovered → scored → (screened_out | judged → (judged_out | inbox))`, and a decision on top.
Seeds are the tagged papers in the objective's `scopes` (all tags if empty) plus every accepted paper. A paper that was only
scored (below the judge cutoff) is scored again in later runs, with more sources. Everything further along is never fetched or judged again.

## Config (`plugins.config.discovery`)
```json
{
  "s2": { "url": "http://127.0.0.1:9999", "paper": "/s2_paper_local", "recommend": "/s2_recommendations", "timeout": 120 },
  "arxiv": { "srcUrl": "https://arxiv.org/src/{id}", "timeout": 60, "cacheDir": "" },
  "llm": { "provider": "azure", "model": "", "temperature": 0, "timeoutMs": 300000 },
  "limits": { "maxSeeds": 20, "maxCandidates": 300, "recommend": 30, "judge": 30, "summarize": 10, "llmCalls": 60, "maxSourceChars": 120000 },
  "weights": { "citation": 0.3, "influential": 0.2, "venue": 0.1, "year": 0.2, "keyword": 0.3, "sources": 0.2 },
  "emacsExport": "/home/me/papers/export.json"
}
```
`s2.paper` is POSTed with `?ssid=` and `{fields}` and must return `{details, citations, references}`. The lists may hold
PaperDetails or S2's `{citingPaper}`/`{citedPaper}` wrappers. `s2.recommend` (set it to `null` to disable) is POSTed `{pos_ids, neg_ids}`
and returns a list of PaperDetails (or `{recommendedPapers}`). Change the paths if your service uses other routes.

## Files
`<dataDir>/src/` (or `arxiv.cacheDir`) holds the arXiv source cache as `<id>.gz`; existing `<id>.gzip` files from the old tools are reused. `<dataDir>/memo/` caches model answers by (stage, paper, prompt sha, model, input sha), so the same
judgment is never paid for twice, even across sessions. The log still records a `discovery.judged`/`summary` event with `cached: true`.

## Example
```
POST /api/sessions/$S/events {"kind":"discovery.import","payload":{"tags":{"probing":["<ssid>"]},"notes":{"<ssid>":"why I care"}}}
POST /api/sessions/$S/events {"kind":"discovery.objective","payload":{"text":"…","preferences":{"exclude_keywords":["survey"]}}}
agent: discovery_run {}            -> "Run 2026…: candidates 120, screened_out 4, judged 30, relevant 9, summarized 9 …"
POST /api/sessions/$S/events {"kind":"discovery.decision","payload":{"paper_id":"<id>","decision":"reject","reasons":["off-topic"]}}
```
Tests: `tests/discovery.test.mjs` (fake s2cache, fake arXiv and fake LLM) and `test_discovery.py` (unit tests).
