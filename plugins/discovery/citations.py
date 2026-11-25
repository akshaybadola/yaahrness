"""Resolve a paper's LaTeX citation keys to Semantic Scholar papers (ported from ResolveCitations).

Entries come from the .bib files in the arXiv source (bibtexparser 1.x or 2.x), or, when the
submission ships only a compiled .bbl (common on arXiv), from its \\bibitem entries. Each entry is
matched against the paper's S2 references, in order: DOI, arXiv id, exact title, then fuzzy title +
author surnames (+ year as a tie-break).

Example:
    entries = bib_entries(files)               # files: {member name: text} from Source.members()
    out = resolve(entries, s2.paper(pid)["references"])
    out[0]  # {"key": "devlin2019", "method": "doi", "score": 1.0, "paper": {...}, "arxiv": None}
"""

import re
from difflib import SequenceMatcher

ARXIV_ID_RE = re.compile(r"(\d{4}\.\d{4,5})(v\d+)?")
DOI_RE = re.compile(r"\b(10\.\d{4,9}/[^\s{}\\,;]+)", re.I)
BIBITEM_RE = re.compile(r"\\bibitem(?:\[[^\]]*\])?\{([^}]+)\}")
TITLE_SIM = 0.85  # fuzzy match: title similarity needed on its own
TITLE_SIM_WITH_AUTHORS = 0.7  # ... or this much when at least half the surnames agree
AUTHOR_SIM = 0.5


def normalize(s):
    """Lowercase, drop TeX commands/braces and punctuation, squeeze spaces.

    Example: normalize("{BERT}: Pre-training of \\\\emph{Deep}") -> "bert pretraining of deep"
    """
    s = re.sub(r"\\[a-zA-Z]+\*?", " ", s or "")
    s = re.sub(r"[{}$]", "", s)
    s = re.sub(r"[^\w\s]", "", s.lower())
    return re.sub(r"\s+", " ", s).strip()


def surnames(authors):
    """Normalized surnames from a BibTeX author string or a list of names.

    BibTeX names are "Last, First" or "First Last", joined by " and ".
    Example: surnames("Devlin, Jacob and Ming-Wei Chang") -> {"devlin", "chang"}
    """
    names = authors if isinstance(authors, list) else re.split(r"\s+and\s+", authors or "")
    out = set()
    for n in names:
        n = n.get("name", "") if isinstance(n, dict) else n
        n = n.split(",")[0] if "," in n else (n.split() or [""])[-1]
        n = normalize(n)
        if n and n != "others":
            out.add(n)
    return out


def _parse_bib(text):
    """Entries of one .bib text as plain dicts with an "ID" key, via bibtexparser 2.x or 1.x."""
    import bibtexparser

    if hasattr(bibtexparser, "parse_string"):  # 2.x
        lib = bibtexparser.parse_string(text)
        return [
            {"ID": e.key, **{k.lower(): str(v) for k, v in e.fields_dict.items()}}
            for e in lib.entries
        ]
    from bibtexparser.bparser import BibTexParser  # 1.x
    from bibtexparser.customization import convert_to_unicode

    parser = BibTexParser(common_strings=True)
    parser.ignore_nonstandard_types = False
    parser.customization = convert_to_unicode
    return [
        {k.lower() if k != "ID" else k: v for k, v in e.items()} for e in parser.parse(text).entries
    ]


def _parse_bbl(text):
    """Entries from a compiled .bbl: key and the raw item text (title guessed from \\newblock).

    Example: _parse_bbl("\\\\bibitem{a} A. B.\\n\\\\newblock Some title.\\n\\\\newblock In ACL.")
    """
    out = []
    items = BIBITEM_RE.split(text)  # [preamble, key1, body1, key2, body2, ...]
    for key, body in zip(items[1::2], items[2::2]):
        body = body.split("\\end{thebibliography}")[0]
        blocks = [b.strip() for b in body.split("\\newblock")]
        entry = {"ID": key.strip(), "raw": " ".join(blocks)}
        if len(blocks) > 1:  # natbib/plain styles: authors, title, venue
            entry["author"] = blocks[0]
            entry["title"] = blocks[1].rstrip(".")
        if m := re.search(r"\b(19|20)\d{2}\b", body):
            entry["year"] = m.group(0)
        if m := DOI_RE.search(body):
            entry["doi"] = m.group(1).rstrip(".")
        out.append(entry)
    return out


def bib_entries(files):
    """All bibliography entries of a source: .bib files first, else .bbl.

    Example: bib_entries({"refs.bib": "@article{a, title={X}}"})[0]["ID"] -> "a"
    """
    bibs = [t for n, t in sorted(files.items()) if n.endswith(".bib")]
    if bibs:
        seen, out = set(), []
        for e in _parse_bib("\n".join(bibs)):
            if e["ID"] not in seen:
                seen.add(e["ID"])
                out.append(e)
        return out
    return [e for n, t in sorted(files.items()) if n.endswith(".bbl") for e in _parse_bbl(t)]


def entry_arxiv(entry):
    """arXiv id named by an entry (eprint, url, doi, journal or note), or None.

    Example: entry_arxiv({"journal": "arXiv preprint arXiv:1810.04805"}) -> "1810.04805"
    """
    if m := ARXIV_ID_RE.fullmatch((entry.get("eprint") or "").strip()):
        return m.group(1)
    for k in ("url", "doi", "journal", "note", "howpublished", "raw"):
        v = entry.get(k) or ""
        if "arxiv" in v.lower() and (m := ARXIV_ID_RE.search(v)):
            return m.group(1)
    return None


class Matcher:
    """Index of candidate papers (S2 PaperDetails dicts) for matching bib entries.

    Example: Matcher(refs).match({"ID": "k", "title": "..."})
    """

    def __init__(self, papers):
        """Index by DOI, arXiv id and normalized title."""
        self.papers = papers
        self.by_doi, self.by_arxiv, self.by_title = {}, {}, {}
        for p in papers:
            ids = p.get("externalIds") or {}
            if ids.get("DOI"):
                self.by_doi[str(ids["DOI"]).lower()] = p
            if ids.get("ArXiv"):
                self.by_arxiv[str(ids["ArXiv"])] = p
            if p.get("title"):
                self.by_title[normalize(p["title"])] = p
        self.norm = [
            (normalize(p.get("title")), surnames(p.get("authors") or []), p) for p in papers
        ]

    def fuzzy(self, entry):
        """Best (score, paper) by title similarity, helped by surnames and year; (0, None) if none pass."""
        title = normalize(entry.get("title"))
        if not title:
            return 0.0, None
        names = surnames(entry.get("author") or "")
        year = str(entry.get("year") or "")
        best = (0.0, None)
        for ptitle, pnames, p in self.norm:
            if not ptitle:
                continue
            ts = SequenceMatcher(None, title, ptitle).ratio()
            if ts < TITLE_SIM_WITH_AUTHORS:
                continue
            asim = len(names & pnames) / max(len(names), len(pnames)) if names and pnames else 0.0
            ok = ts >= TITLE_SIM or asim >= AUTHOR_SIM
            if not ok:
                continue
            score = 0.7 * ts + 0.3 * asim + (0.02 if year and str(p.get("year")) == year else 0)
            if score > best[0]:
                best = (round(min(score, 1.0), 3), p)
        return best

    def match(self, entry):
        """Resolve one entry: {key, title, method, score, paper|None, arxiv|None}.

        method is doi | arxiv | title | fuzzy | arxiv_only (an arXiv id that is not among the
        references) | none.
        """
        out = {"key": entry["ID"], "title": entry.get("title") or "", "arxiv": None}
        doi = (entry.get("doi") or "").strip().lower()
        if doi and doi in self.by_doi:
            return {**out, "method": "doi", "score": 1.0, "paper": self.by_doi[doi]}
        ax = entry_arxiv(entry)
        if ax and ax in self.by_arxiv:
            return {**out, "method": "arxiv", "score": 1.0, "paper": self.by_arxiv[ax], "arxiv": ax}
        t = normalize(entry.get("title"))
        if t and t in self.by_title:
            return {**out, "method": "title", "score": 1.0, "paper": self.by_title[t], "arxiv": ax}
        score, p = self.fuzzy(entry)
        if p is not None:
            return {**out, "method": "fuzzy", "score": score, "paper": p, "arxiv": ax}
        if ax:
            return {**out, "method": "arxiv_only", "score": 0.0, "paper": None, "arxiv": ax}
        return {**out, "method": "none", "score": 0.0, "paper": None}


def resolve(entries, papers):
    """Match every entry against `papers`.

    Example: resolve([{"ID": "a", "doi": "10.1/x"}], [{"paperId": "p", "externalIds": {"DOI": "10.1/X"}}])
    """
    m = Matcher(papers)
    return [m.match(e) for e in entries]
