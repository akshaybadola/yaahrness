# sandbox-files
File tools for the agent in the sandbox workspace. Edits are token-cheap and checked: exact search/replace, SEARCH/REPLACE
blocks or unified diffs, validated in memory and applied all-or-nothing. Access rules set by the user are enforced in code:
a policy denies or asks **before** a tool runs, and each tool checks again. Every change is logged with before/after
content blobs, so `fs_undo` can restore it.

It talks to the sandbox only through the `sandbox` service contract (`readFile`, `writeFile`, `listFiles`, `exec` with fixed argv
for `grep` and `rm`), so it works with any backend.

## Interfaces
| kind | name | details |
|---|---|---|
| uses (service) | `sandbox` | required |
| tool | `fs_read` | READ. `{path, start?, end?}`: lines [start, end], 1-based and inclusive, numbered. Negative start means the last N lines; end -1 means EOF. At most `maxReadLines` lines |
| tool | `fs_list` | READ. `{dir?, glob?}`: recursive file list. Hidden paths are left out; read-only ones are marked |
| tool | `fs_search` | READ. `{pattern, regex?, ignore_case?, dir?, glob?, max_results?}`: `grep -rnI` in the sandbox (falls back to reading files through the sandbox). Hidden paths are filtered out |
| tool | `fs_rules` | READ. The session's effective rules |
| tool | `fs_write` | ACT. `{path, content}`: create or replace a whole file |
| tool | `fs_edit` | ACT. `{path, edits: [{old_string, new_string, replace_all?}]}` (or a single `old_string`/`new_string`) |
| tool | `fs_patch` | ACT. `{patch}`: unified diff (many files, `/dev/null` creates or deletes) or SEARCH/REPLACE blocks |
| tool | `fs_delete` | ACT. `{path}` |
| tool | `fs_move` | ACT. `{from, to, overwrite?}` |
| tool | `fs_undo` | ACT. `{path?, force?}`: undo the newest change not yet undone; repeat to go further back |
| policy | `sandbox-files` | `deny` when a rule forbids the access; `approve` for writes to paths with `approve: true` (asks even in auto mode) |
| workspaces | optional service `workspace` | registers section `sandbox-files` (`{default?, rules}`); a chat's rules are its workspace's unless its own `sandbox-files.rules` event is newer than the pick |
| contributes | `ui.toolcard` | `{tools: [fs_write, fs_edit, fs_patch, fs_delete, fs_move, fs_undo], module: 'diff.js'}`: a unified diff per changed file in the tool card, from the call's `sandbox-files.change` blobs; `assets:ui` serves `ui/*` |
| user events | `sandbox-files.rules` | a UI appends per-session rules: `{rules: [...], default?}`, checked by a validator. The model cannot post it |
| route | `POST /api/sandbox-files/sessions/:id/upload?name=<file>` | the user's file (raw body, ≤ `maxUploadBytes`, default 100 MB) written to `<uploadDir>/<name>` (default `uploads/`) after starting the container with `true`; returns `{path, size, workdir}`. Used by the composer's attach button for non-image files; not checked against access rules |
| context | `sandbox-files` | how to use the tools, plus the session's restricted paths |
| log kinds | `sandbox-files.change` `sandbox-files.undo` | `{path, before, after, call_id}` (blob shas, null = absent) and `{change_seq, path, call_id}` |

## Access rules
```json
"sandbox-files": {
  "default": "rw",
  "rules": [
    { "path": ".git/**",        "access": "r" },
    { "path": "*.pem",          "access": "none" },
    { "path": "data/",          "access": "r" },
    { "path": "configs/**",     "access": "rw", "approve": true }
  ]
}
```
- `access`: `none` (hidden, cannot be read), `r` (read-only) or `rw`. The last matching rule wins; otherwise `default` applies.
- Globs: `*` (within a folder), `**` (any depth), `?`. A pattern without `/` matches the file name anywhere (`*.pem`). A trailing `/` means everything below.
- Session rules from `sandbox-files.rules` come after the config rules, so they win. The user can tighten or loosen rules for one session.
- Paths are relative to the sandbox workdir. Absolute paths under the workdir are accepted; anything outside it is refused.
- **Scope:** these rules govern the `fs_*` tools. `bash` and `run_code` (code-exec) can still touch any file inside the sandbox. To make a rule hard, disable code-exec or set its tools to ask.

## Edit formats the tools accept
- **fs_edit:** `old_string` must match exactly once (or set `replace_all`). If it doesn't match verbatim but its lines match uniquely after ignoring trailing whitespace or indentation, that match is used, the replacement is re-indented, and the result says so.
- **Unified diff:** `--- a/p`, `+++ b/p`, and `@@` hunks. Line numbers are only hints; `@@ @@` without numbers works if the context is unique. Hunks apply top to bottom. Context matching tolerates trailing whitespace, then indentation. Blank context lines that lost their leading space are accepted. Renames aren't supported (use `fs_move`).
- **SEARCH/REPLACE:** the path on its own line, then `<<<<<<< SEARCH`, the old lines, `=======`, the new lines, `>>>>>>> REPLACE`. An empty SEARCH creates the file. Code fences around blocks are fine.
- **Errors:** nothing is written. The message names the hunk or edit and the closest matching line, so the model can re-read and retry.
- CRLF files keep CRLF. Binary files are refused for text operations; `fs_move`, `fs_delete` and `fs_undo` handle them.

## Config
| key | default |
|---|---|
| `default`, `rules` | `rw`, `[]` |
| `maxReadLines` | 2000 |
| `maxLineChars` | 2000 (longer lines are cut in fs_read) |
| `maxFileBytes` | 4 MiB |
| `maxListEntries` | 1000 |
| `maxSearchResults` | 200 |
| `searchExclude` | `[".git", "node_modules", "__pycache__", ".venv"]` |
| `maxDiffLines` | 60 (diff shown in an edit's result) |

## Example
```
fs_search {"pattern": "def train", "glob": "**/*.py"}      -> src/train.py:41: def train(cfg):
fs_read   {"path": "src/train.py", "start": 41, "end": 60}
fs_patch  {"patch": "--- a/src/train.py\n+++ b/src/train.py\n@@ -44,1 +44,1 @@\n-    lr = 1e-3\n+    lr = cfg.lr\n"}
          -> edited src/train.py: 1 change(s), +1 -1 lines
fs_undo   {}
```
Tests: `tests/sandbox-files.test.mjs` (pure parser and rule tests, and tools end to end on the fake sandbox).
