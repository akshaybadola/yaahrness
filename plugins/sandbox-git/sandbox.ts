/**
 * Sandbox side of sandbox-git: shell scripts run with `sandbox.exec` (argv, no host access). Paths
 * are relative to the sandbox workdir; `.harness/` holds transfer files and is cleaned up.
 *
 * Example:
 *   await sandbox.writeFile(s, '.harness/in.tar', pack.tar)
 *   await sandbox.exec({ session: s, argv: ['sh', '-c', UNPACK_SH, 'sh', 'repo', 'main'] })
 */

/** Identity for commits the harness makes in the sandbox (the agent's own commits use its config). */
export const GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'agent',
  GIT_AUTHOR_EMAIL: 'agent@sandbox',
  GIT_COMMITTER_NAME: 'agent',
  GIT_COMMITTER_EMAIL: 'agent@sandbox',
}

/** $1 name, $2 branch: unpack .harness/in.tar as the repo's .git and check the branch out. */
export const UNPACK_SH = `set -e
name="$1"; br="$2"
if [ -e "$name" ]; then echo "$name already exists in the workspace" >&2; exit 3; fi
mkdir -p "$name/.git"
tar -C "$name/.git" -xf .harness/in.tar
rm -f .harness/in.tar
cd "$name"
git config user.name agent
git config user.email agent@sandbox
git checkout -q -f "$br"
git log -1 --format='%h %s'
`

/** $1 name, $2 branch: fetch .harness/in.bundle into refs/remotes/host/<branch>. */
export const UPDATE_SH = `set -e
name="$1"; br="$2"
[ -d "$name/.git" ] || { echo "no git repo $name in the workspace" >&2; exit 3; }
git -C "$name" fetch -q --no-tags ../.harness/in.bundle "+refs/heads/$br:refs/remotes/host/$br"
rm -f .harness/in.bundle
git -C "$name" log -1 --format='%h %s' "refs/remotes/host/$br"
`

/**
 * $1 name, $2 base sha ('' for a repo with no host base): snapshot the repo (commits + uncommitted
 * changes, via a temporary index, without touching the working tree or branches) as
 * refs/harness/export and write .harness/out.{bundle,patch,json}. Exit 4 = nothing to export.
 */
export const EXPORT_SH = `set -e
name="$1"; base="$2"
[ -d "$name/.git" ] || { echo "no git repo $name in the workspace" >&2; exit 3; }
mkdir -p .harness
out="$PWD/.harness"
cd "$name"
idx=$(mktemp)
trap 'rm -f "$idx"' EXIT
if [ -f .git/index ]; then cp .git/index "$idx"; else rm -f "$idx"; fi
GIT_INDEX_FILE="$idx" git add -A
tree=$(GIT_INDEX_FILE="$idx" git write-tree)
head=$(git rev-parse -q --verify HEAD || true)
dirty=0
if [ -n "$head" ] && [ "$tree" = "$(git rev-parse "$head^{tree}")" ]; then
  tip="$head"
else
  tip=$(git commit-tree "$tree" \${head:+-p "$head"} -m "Uncommitted changes (exported by the harness)")
  dirty=1
fi
if [ -n "$base" ]; then
  git cat-file -e "$base^{commit}" 2>/dev/null || { echo "base $base is not in this repo" >&2; exit 3; }
  git merge-base --is-ancestor "$base" "$tip" || { echo "HEAD does not contain the imported base $base (rebased onto something else?)" >&2; exit 3; }
  range="$base..refs/harness/export"
  [ "$tip" != "$base" ] || exit 4
else
  [ -n "$head" ] || [ "$dirty" = 1 ] || exit 4
  range="refs/harness/export"
fi
git update-ref refs/harness/export "$tip"
git bundle create -q "$out/out.bundle" $range
if [ -n "$base" ]; then
  git format-patch -q --stdout --binary "$base..$tip" > "$out/out.patch"
  stat=$(git diff --shortstat "$base" "$tip")
  files=$(git diff --name-status "$base" "$tip" | head -200)
  log=$(git log --format='%h%x09%s' "$base..$tip" | head -100)
else
  git format-patch -q --stdout --binary --root "$tip" > "$out/out.patch"
  stat=$(git diff --shortstat 4b825dc642cb6eb9a060e54bf8d69288fbee4904 "$tip")
  files=$(git diff --name-status 4b825dc642cb6eb9a060e54bf8d69288fbee4904 "$tip" | head -200)
  log=$(git log --format='%h%x09%s' "$tip" | head -100)
fi
printf '%s\\n%s\\n%s\\n--files--\\n%s\\n--log--\\n%s\\n' "$tip" "$dirty" "$stat" "$files" "$log" > "$out/out.txt"
`

/**
 * Parse .harness/out.txt written by EXPORT_SH.
 */
/** What EXPORT_SH reports about an export. */
export interface ExportInfo {
  head: string
  uncommitted: boolean
  stat: string
  files: Array<{ status: string; path: string }>
  commits: Array<{ sha: string; subject: string }>
}

export function parseExport(text: string): ExportInfo {
  const [top = '', rest = ''] = text.split('\n--files--\n')
  const [files = '', log = ''] = rest.split('\n--log--\n')
  const [head = '', dirty, stat] = top.split('\n')
  const lines = (s: string) => s.split('\n').filter(Boolean)
  return {
    head,
    uncommitted: dirty === '1',
    stat: (stat || '').trim(),
    files: lines(files).map((l) => {
      const [status = '', ...p] = l.split('\t')
      return { status, path: p.join(' → ') }
    }),
    commits: lines(log).map((l) => {
      const [sha = '', ...s] = l.split('\t')
      return { sha, subject: s.join('\t') }
    }),
  }
}
