"""Client for the local s2cache HTTP service (paper details, citations, references, recommendations).

Endpoint paths are configurable because the service is yours; the defaults match the routes the
earlier tools used (`/s2_paper_local`, `/s2_recommendations`).

Example:
    s2 = S2Client({"url": "http://127.0.0.1:9999"})
    data = s2.paper("abc123")   # {"details": {...}, "citations": [{...}], "references": [{...}]}
"""

import json
import urllib.parse
import urllib.request

PAPER_FIELDS = [
    "paperId",
    "title",
    "authors",
    "abstract",
    "venue",
    "year",
    "url",
    "corpusId",
    "externalIds",
    "referenceCount",
    "citationCount",
    "influentialCitationCount",
    "publicationVenue",
]
# Metadata kept in the log for each candidate (enough for ranking, the inbox and the judge prompt).
KEEP = [
    "paperId",
    "title",
    "abstract",
    "venue",
    "year",
    "citationCount",
    "influentialCitationCount",
    "externalIds",
]


def compact(paper):
    """The subset of a PaperDetails dict that the plugin stores; authors become a name list.

    Example: compact({"paperId": "a", "authors": [{"name": "X"}], "url": "..."})
    """
    out = {k: paper.get(k) for k in KEEP if paper.get(k) is not None}
    out["authors"] = [a.get("name", "") for a in paper.get("authors") or [] if isinstance(a, dict)]
    return out


def _unwrap(items, key):
    """Accept both a list of papers and S2's `{data: [{citingPaper: {...}}]}` shape.

    Example: _unwrap({"data": [{"citedPaper": {"paperId": "a"}}]}, "citedPaper")
    """
    if isinstance(items, dict):
        items = items.get("data") or []
    out = []
    for item in items or []:
        if isinstance(item, dict) and key in item:
            item = item[key]
        if isinstance(item, dict) and item.get("paperId"):
            out.append(item)
    return out


class S2Client:
    """HTTP client for s2cache.

    Example: S2Client({"url": "http://127.0.0.1:9999", "timeout": 60}).paper("abc")
    """

    def __init__(self, cfg):
        """Config keys: url, paper (path), recommend (path or null), timeout (s)."""
        self.url = (cfg.get("url") or "http://127.0.0.1:9999").rstrip("/")
        self.paper_path = cfg.get("paper", "/s2_paper_local")
        self.recommend_path = cfg.get("recommend", "/s2_recommendations")
        self.timeout = cfg.get("timeout", 120)

    def _post(self, path, query, body):
        """POST JSON and parse the JSON answer."""
        url = f"{self.url}{path}?{urllib.parse.urlencode(query)}"
        req = urllib.request.Request(
            url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"}
        )
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            return json.loads(resp.read().decode())

    def paper(self, ssid):
        """Details plus citations and references of one paper, normalized.

        Example: s2.paper("abc")["citations"][0]["title"]
        """
        fields = {
            "paper_fields": PAPER_FIELDS,
            "references_fields": PAPER_FIELDS,
            "citations_fields": PAPER_FIELDS,
        }
        raw = self._post(self.paper_path, {"ssid": ssid}, {"fields": fields})
        if isinstance(raw, dict) and "data" in raw and "details" not in raw:
            raw = raw["data"]
        details = raw.get("details") or {}
        return {
            "details": details,
            "citations": _unwrap(raw.get("citations") or details.get("citations"), "citingPaper"),
            "references": _unwrap(raw.get("references") or details.get("references"), "citedPaper"),
        }

    def recommend(self, pos_ids, neg_ids, count=50):
        """Recommended papers for positive/negative examples ([] when the route is disabled).

        Example: s2.recommend(["seed1"], ["rejected1"], 20)
        """
        if not self.recommend_path or not pos_ids:
            return []
        raw = self._post(
            self.recommend_path, {"count": count}, {"pos_ids": pos_ids, "neg_ids": neg_ids}
        )
        if isinstance(raw, dict):
            raw = raw.get("recommendedPapers") or raw.get("data") or []
        return [p for p in raw if isinstance(p, dict) and p.get("paperId")]
