"""Unit tests for the discovery plugin's pure parts: LaTeX flattening, the log fold, the heuristic.

Example:
    cd plugins/discovery && python3 -m unittest -q test_discovery
"""

import gzip
import io
import tarfile
import unittest

from citations import _parse_bbl, bib_entries, entry_arxiv, resolve, surnames
from fold import fold
from models import DiscoveryPreferences, RankerWeights
from pipeline import heuristic, parse_json
from source import _members, find_main, flatten


def tgz(files):
    """Build a gzipped tar from {name: text}.

    Example: tgz({"main.tex": "..."})
    """
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for name, text in files.items():
            data = text.encode()
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return buf.getvalue()


class SourceTest(unittest.TestCase):
    """Main-file detection and \\input flattening."""

    def test_main_and_flatten(self):
        """Picks the file with documentclass+begin{document}; inlines nested, relative inputs."""
        files = _members(
            tgz(
                {
                    "notes.tex": "\\documentclass{x}% no body",
                    "paper/main.tex": "\\documentclass{x}\\begin{document}\\input{sec/a}\\include{b}",
                    "paper/sec/a.tex": "A\\input{c} 50\\% done % gone",
                    "paper/sec/c.tex": "C",
                    "paper/b.tex": "B\\input{b}",
                }
            )
        )
        main = find_main(files)
        self.assertEqual(main, "paper/main.tex")
        text = flatten(files, main)
        self.assertIn("AC 50\\% done", text)
        self.assertNotIn("gone", text)
        self.assertIn("B", text)

    def test_single_gzipped_tex(self):
        """One-file submissions are a gzipped .tex, not a tar."""
        files = _members(gzip.compress(b"\\documentclass{a}\\begin{document}X"))
        self.assertEqual(find_main(files), "main.tex")


class FoldTest(unittest.TestCase):
    """The log fold."""

    def test_statuses_and_decisions(self):
        """Status only moves forward; malformed decisions are ignored; the inbox excludes decided papers."""
        ev = [
            {"seq": 1, "kind": "discovery.objective", "payload": {"text": "t", "scopes": ["a"]}},
            {"seq": 2, "kind": "discovery.import", "payload": {"tags": {"a": ["s1"], "b": ["s9"]}}},
            {
                "seq": 3,
                "kind": "discovery.candidates",
                "payload": {
                    "schema": "DiscoveryEvent[]",
                    "data": {"items": [{"paper_id": "p", "metadata": {"title": "T"}}]},
                },
            },
            {
                "seq": 4,
                "kind": "discovery.summary",
                "payload": {"schema": "DetailsAnnotation", "data": {"paperId": "p"}},
            },
            {
                "seq": 5,
                "kind": "discovery.scores",
                "payload": {"schema": "x", "data": {"items": [{"paper_id": "p", "score": {}}]}},
            },
            {"seq": 6, "kind": "discovery.decision", "payload": {"paper_id": "p", "decision": "x"}},
        ]
        st = fold(ev)
        self.assertEqual(st.seeds(), ["s1"])
        self.assertEqual(st.papers["p"].status, "inbox")
        self.assertEqual([r.paper_id for r in st.inbox()], ["p"])
        self.assertEqual(st.invalid, [6])
        ev.append(
            {
                "seq": 7,
                "kind": "discovery.decision",
                "payload": {"paper_id": "p", "decision": "accept"},
            }
        )
        st = fold(ev)
        self.assertEqual(st.inbox(), [])
        self.assertEqual(st.seeds(), ["s1", "p"])


class HeuristicTest(unittest.TestCase):
    """Stage-1 score."""

    def test_exclude_and_boosts(self):
        """Exclude keywords screen out; keywords, recency and multiple sources add up."""
        prefs = DiscoveryPreferences(include_keywords=["probe"], exclude_keywords=["survey"])
        _, why = heuristic({"title": "A survey"}, 1, prefs, RankerWeights(), 2026)
        self.assertEqual(why, "keyword 'survey'")
        lo, _ = heuristic({"title": "x", "year": 2000}, 1, prefs, RankerWeights(), 2026)
        hi, _ = heuristic({"title": "probe", "year": 2025}, 3, prefs, RankerWeights(), 2026)
        self.assertGreater(hi.heuristic_score, lo.heuristic_score)
        self.assertIn("3 sources", hi.heuristic_reasons)

    def test_parse_json(self):
        """Model answers with fences or chatter still parse."""
        self.assertEqual(parse_json('ok:\n```json\n{"a": {"b": 1}}\n``` bye'), {"a": {"b": 1}})
        self.assertIsNone(parse_json("no json"))


try:
    import bibtexparser  # noqa: F401

    HAVE_BIB = True
except ImportError:
    HAVE_BIB = False

REFS = [
    {"paperId": "d", "title": "Journal paper", "externalIds": {"DOI": "10.1/ABC"}},
    {
        "paperId": "a",
        "title": "BERT: Pre-training of deep bidirectional transformers",
        "externalIds": {"ArXiv": "1810.04805"},
        "authors": [{"name": "Jacob Devlin"}],
    },
    {
        "paperId": "f",
        "title": "Probing classifiers: promises, shortcomings, and advances",
        "authors": [{"name": "Yonatan Belinkov"}],
        "year": 2022,
    },
    {"paperId": "z", "title": "Attention is all you need", "authors": [{"name": "Ashish Vaswani"}]},
]


class CitationsTest(unittest.TestCase):
    """Bib parsing and matching order: DOI, arXiv, exact title, fuzzy, none."""

    def test_helpers(self):
        """Surnames from both BibTeX name forms; arXiv ids from eprint or journal text."""
        self.assertEqual(
            surnames("Devlin, Jacob and Ming-Wei Chang and others"), {"devlin", "chang"}
        )
        self.assertEqual(entry_arxiv({"eprint": "1810.04805v2"}), "1810.04805")
        self.assertEqual(entry_arxiv({"journal": "arXiv preprint arXiv:2101.00001"}), "2101.00001")
        self.assertIsNone(entry_arxiv({"journal": "ACL"}))

    def test_match_order(self):
        """Each method wins where it applies; a near title with matching authors is fuzzy."""
        entries = [
            {"ID": "k1", "doi": "10.1/abc", "title": "whatever"},
            {"ID": "k2", "title": "{BERT}", "eprint": "1810.04805"},
            {"ID": "k3", "title": "Probing Classifiers: Promises, Shortcomings, and Advances"},
            {
                "ID": "k4",
                "title": "Attention is all we need",
                "author": "Vaswani, Ashish and Shazeer, Noam",
            },
            {"ID": "k5", "title": "Unrelated", "journal": "arXiv:2301.00001"},
            {"ID": "k6", "title": "Totally unrelated work"},
        ]
        got = {
            r["key"]: (r["method"], r["paper"] and r["paper"]["paperId"])
            for r in resolve(entries, REFS)
        }
        self.assertEqual(got["k1"], ("doi", "d"))
        self.assertEqual(got["k2"], ("arxiv", "a"))
        self.assertEqual(got["k3"], ("title", "f"))
        self.assertEqual(got["k4"], ("fuzzy", "z"))
        self.assertEqual(got["k5"], ("arxiv_only", None))
        self.assertEqual(got["k6"], ("none", None))

    def test_bbl(self):
        """natbib-style \\bibitem with \\newblock: key, authors, title, year."""
        bbl = "\\begin{thebibliography}{1}\n\\bibitem[V(2017)]{vas17} A. Vaswani.\n\\newblock Attention is all you need.\n\\newblock In NeurIPS, 2017.\n\\end{thebibliography}"
        (e,) = _parse_bbl(bbl)
        self.assertEqual(
            (e["ID"], e["title"], e["year"]), ("vas17", "Attention is all you need", "2017")
        )

    @unittest.skipUnless(HAVE_BIB, "bibtexparser not installed")
    def test_bib_preferred_and_deduped(self):
        """.bib wins over .bbl; duplicate keys across .bib files are kept once."""
        bib = "@article{k1, title={Journal paper}, doi={10.1/abc}}\n"
        files = {"a.bib": bib, "b.bib": bib + "@misc{k2, title={X}}", "m.bbl": "\\bibitem{zz} Z."}
        self.assertEqual([e["ID"] for e in bib_entries(files)], ["k1", "k2"])


if __name__ == "__main__":
    unittest.main()
