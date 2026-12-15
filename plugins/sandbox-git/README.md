# sandbox-git
Git repositories between your machine and the sandbox, one direction at a time: **a branch goes in, a reviewed bundle comes out, and only you apply it.**
The sandbox never sees a host path, config, hook or other ref; the host never runs anything from the sandbox (bundles are data; `git fetch` runs no hooks of the bundle's repo).

- **In** (`repo_import`, tier APPROVE: always asks; or the "Data & repos" panel): a fresh `--single-branch --no-checkout` clone of one branch of a repo under a configured root (optionally `--depth N`), with the remote removed, `refs/remotes/host/<branch>` set to the imported commit and no hooks, sent as a tar of its `.git` through `sandbox.writeFile` and unpacked into `./<name>`. Importing the same repo again bundles the branch's new commits (`<branch> ^<base>`) and fetches them into `refs/remotes/host/<branch>`; the agent rebases or merges itself.
- **Out** (`repo_export`, READ): snapshots `./<name>` — commits since the imported base plus uncommitted changes (a commit made from a temporary index; the working tree, index and branches are untouched) — as `refs/harness/export`, then `git bundle` + `git format-patch`. Both are stored as blobs and logged as `sandbox-git.export`. Fails if HEAD no longer contains the base (history rewritten). A repo made in the sandbox (no import) exports its whole history.
- **Back** (user only, token route or the chat card): `git bundle verify` + `git fetch <bundle> refs/harness/export:refs/heads/<branch>` into the repo it came from (or another repo / a NEW folder under a root, which becomes a new repo). The default branch is `agent/<session8>-<seq>`; existing branches, the checked-out branch and the working tree are never touched.

Forks get everything for free: the workspace (with the clone) is copied by the sandbox backend, and the events come with the log.

## Interfaces
| kind | name | details |
|---|---|---|
| uses (service) | `sandbox` | `exec`, `writeFile`, `readFile` (scripts in `sandbox.ts`; transfer files under `.harness/` in the workdir, removed after use; the image needs `git` and `tar`) |
| workspaces | optional service `workspace`; subscribes `workspace.select` | registers section `sandbox-git` (`{repos}`); when a chat picks a workspace its repos are imported (actor `user`, payload `via: "workspace:<id>"`), then `sandbox-git.workspace` `{workspace, imported: [name], failed: [{repo, error}]}` is logged and drawn as one line (`ui.renderer`) |
| tools | `repo_import` | APPROVE. `{root, path, name?, branch?, depth?}` → imports (or updates) `./<name>` |
| | `repo_export` | READ. `{name}` → `sandbox-git.export` event (`data.export` = its seq), or "nothing to export" |
| routes | `POST /api/sandbox-git/sessions/:id/import` | token. same body as `repo_import` → the `sandbox-git.repo` payload |
| | `POST /api/sandbox-git/sessions/:id/export` | token. `{name}` → `{seq}` (null when nothing changed) |
| | `POST /api/sandbox-git/sessions/:id/apply` | token. `{seq, root?, path?, branch?}` → `{seq, root, path, branch, head, created}`; target default: where the repo was imported from |
| | `GET /api/sandbox-git/sessions/:id/repos` | `{roots, repos: [latest sandbox-git.repo payload per name]}` |
| events | `sandbox-git.repo` | `{name, root, path, branch, base, depth, update, tip, unchanged?}` (actor `user` or `agent`) |
| | `sandbox-git.export` | `{repo, origin: {root, path, branch}\|null, base\|null, head, uncommitted, stat, files: [{status, path}], commits: [{sha, subject}], bundle, patch (blob shas), bytes}` |
| | `sandbox-git.applied` | `{seq, root, path, branch, head, created}` (actor `user`) |
| context | `sandbox-git` | how to hand changes over (commit, `repo_export`) and the repos imported in this session |
| ui | `ui.renderer` `sandbox-git.export` (+ `sandbox-git.applied`) → `ui/export.ts` | commits, files, patch view, downloads, "Apply to my machine" |
| | `ui.renderer` `sandbox-git.repo` → `ui/repo.ts` | one line per import/update |
| | `ui.panel` `sandbox-git` → `ui/panel.ts` | "Data & repos": read-only data folders (sandbox-podman) and repo import/update/export |
| processes | host `git` (`clone --no-local`, `bundle create/verify`, `fetch`, `init`), `tar` | only on repos under `roots` |
| policies / lifecycle | – | |

## Settings
| key | default | |
|---|---|---|
| `roots` | none | `[{name, path}]` host folders whose repos may be imported and receive branches (`~` expanded; realpath must stay inside) |
| `depth` | `0` | default import depth (0 = full history) |
| `maxMB` | `200` | max size of an import or update transfer |

## Example
```
# harness.config.yaml (as JSON)
"plugins": {"config": {"sandbox-git": {"roots": [{"name": "src", "path": "~/src"}]},
                       "sandbox-podman": {"mountRoots": [{"name": "data", "path": "/mnt/data"}]}}}

repo_import {"root": "src", "path": "lm_scorer", "branch": "main", "depth": 50}     # user approves → ./lm_scorer
… agent edits, commits …
repo_export {"name": "lm_scorer"}                                                  # card in the chat
POST /api/sandbox-git/sessions/<s>/apply {"seq": 42}                               # → branch agent/<s8>-42 in ~/src/lm_scorer
git -C ~/src/lm_scorer log main..agent/<s8>-42                                     # review, merge as usual
```
