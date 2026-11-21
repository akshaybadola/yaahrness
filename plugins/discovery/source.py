"""arXiv LaTeX source: download (cached), find the main file, inline \\input/\\include/\\subfile.

Ported from ArxivPaper / ExtractLaTeXSource. The main file is found without an LLM: the .tex that
has both \\documentclass and \\begin{document} (ties: most \\input lines, then largest).

Example:
    src = Source({"cacheDir": "/tmp/src"})
    text = src.latex("2101.00001")   # flattened LaTeX, or None when there is no usable source
"""

import gzip
import io
import os
import re
import tarfile
import urllib.request

INPUT_RE = re.compile(r"\\(?:input|include|subfile)\{([^}]+)\}")
COMMENT_RE = re.compile(r"(?<!\\)%.*")
ARXIV_RE = re.compile(r"^(\d{4}\.\d{4,5}|[a-z\-]+(\.[A-Z]{2})?/\d{7})(v\d+)?$")


def _members(blob):
    """Map of member name -> text for every .tex/.bbl/.sty file in a source blob.

    arXiv serves a gzipped tar, or a single gzipped .tex for one-file papers.

    Example: _members(open("x.gz", "rb").read())["main.tex"]
    """
    try:
        with tarfile.open(fileobj=io.BytesIO(blob), mode="r:*") as tar:
            out = {}
            for m in tar.getmembers():
                if m.isfile() and m.name.endswith((".tex", ".bbl")):
                    out[m.name] = tar.extractfile(m).read().decode("utf-8", "replace")
            return out
    except tarfile.TarError:
        pass
    try:
        text = gzip.decompress(blob).decode("utf-8", "replace")
    except OSError:
        return {}
    return {"main.tex": text} if "\\documentclass" in text else {}


def find_main(files):
    """Name of the main .tex file, or None.

    Example: find_main({"a.tex": "\\\\documentclass{x}\\\\begin{document}"}) -> "a.tex"
    """
    best = None
    for name, text in files.items():
        if not name.endswith(".tex"):
            continue
        body = COMMENT_RE.sub("", text)
        if "\\documentclass" in body and "\\begin{document}" in body:
            key = (len(INPUT_RE.findall(body)), len(body))
            if best is None or key > best[0]:
                best = (key, name)
    return best and best[1]


def _resolve(name, files, here):
    """Find the member an \\input refers to (relative to the including file, .tex optional)."""
    name = name.strip()
    candidates = [name, name + ".tex"]
    candidates += [os.path.normpath(os.path.join(here, c)) for c in list(candidates)]
    for c in candidates:
        if c in files:
            return c
    tail = [f for f in files if f.endswith("/" + name) or f.endswith("/" + name + ".tex")]
    return sorted(tail)[0] if tail else None


def flatten(files, main, max_depth=10):
    """Inline every \\input/\\include/\\subfile recursively; missing files become empty.

    Example: flatten({"m.tex": "\\\\input{a}", "a.tex": "A"}, "m.tex") -> "A"
    """

    def expand(name, depth, seen):
        """Return the text of `name` with its inputs inlined."""
        text = COMMENT_RE.sub("", files.get(name, ""))
        if depth >= max_depth:
            return text
        here = os.path.dirname(name)

        def sub(match):
            """Replace one \\input with the included file's expanded text."""
            target = _resolve(match.group(1), files, here)
            if not target or target in seen:
                return ""
            return expand(target, depth + 1, seen | {target})

        return INPUT_RE.sub(sub, text)

    return expand(main, 0, {main})


class Source:
    """Downloads and caches arXiv sources.

    Example: Source({"cacheDir": d, "srcUrl": "https://arxiv.org/src/{id}"}).latex("2101.00001")
    """

    def __init__(self, cfg, cache_dir):
        """Config keys: srcUrl (with {id}), timeout (s). Blobs are cached under `cache_dir`."""
        self.src_url = cfg.get("srcUrl", "https://arxiv.org/src/{id}")
        self.timeout = cfg.get("timeout", 60)
        self.cache_dir = cache_dir
        os.makedirs(cache_dir, exist_ok=True)

    def blob(self, arxiv_id):
        """Raw source bytes (cached), or None.

        Example: src.blob("2101.00001")[:2] == b"\\x1f\\x8b"
        """
        if not ARXIV_RE.match(arxiv_id):
            return None
        path = os.path.join(self.cache_dir, arxiv_id.replace("/", "_") + ".gz")
        if os.path.exists(path):
            with open(path, "rb") as f:
                return f.read()
        req = urllib.request.Request(
            self.src_url.format(id=arxiv_id), headers={"User-Agent": "harness-discovery/1"}
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                data = resp.read()
        except OSError:
            return None
        if data[:2] != b"\x1f\x8b":  # PDF-only submissions are not gzip
            return None
        with open(path, "wb") as f:
            f.write(data)
        return data

    def latex(self, arxiv_id):
        """Flattened LaTeX of the paper, or None.

        Example: src.latex("2101.00001")[:20]
        """
        data = self.blob(arxiv_id)
        if not data:
            return None
        files = _members(data)
        main = find_main(files)
        return flatten(files, main) if main else None
