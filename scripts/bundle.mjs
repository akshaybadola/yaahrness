/**
 * `npm run bundle`: bundle the enabled in-process Node plugins with esbuild into one module
 * (dist-server/harness.mjs) for a faster start, and lint every enabled Node plugin for direct system
 * access its capabilities do not declare (an in-process plugin can bypass `k`; this catches it at
 * build time, it does not stop a determined plugin).
 *
 * Lint rules (warnings; `--strict` makes them errors):
 *   env   `process.env` or `env` from kernel/util.ts        needs capabilities.secrets
 *   exec  node:child_process / node:worker_threads           needs capabilities.exec
 *   net   node:net|http|https|tls|dgram|http2, fetch(       needs capabilities.net
 *
 * Example:
 *   node scripts/bundle.mjs              # lint + bundle, then: node dist-server/harness.mjs
 *   node scripts/bundle.mjs --lint-only --strict
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'
import { discover, runtimeOf } from '../kernel/plugins.ts'
import { readConfig } from '../kernel/configfile.ts'
import { resolveLocations } from '../kernel/settings.ts'

const root = process.cwd()
const args = new Set(process.argv.slice(2))
// the config file the server would read (YAML, or the deprecated JSON; HARNESS_CONFIG wins)
const home = path.resolve(process.env.HARNESS_HOME || path.join(root, 'harness-data'))
const config = readConfig(resolveLocations(root, home).config.path, {})
const dirs = [
  path.join(root, 'plugins'),
  ...(config.pluginDirs || []).map((d) => path.resolve(root, d)),
]
const enabled = config.plugins?.enabled
const manifests = [...discover(dirs).entries()]
  .filter(([key, m]) => !key.startsWith('!') && m.runtime === 'node')
  .map(([, m]) => m)
  .filter((m) => (enabled ? enabled.includes(m.id) : m.default !== false))
const fake = { config, root }

/** esbuild plugin: keep each plugin file's own import.meta.url (they locate assets with it). */
const keepUrl = {
  name: 'keep-import-meta-url',
  /** Register the loader. */
  setup(b) {
    b.onLoad({ filter: /\/plugins\/.*\.(m?js|jsx|ts)$/ }, (a) => ({
      contents: fs
        .readFileSync(a.path, 'utf8')
        .replaceAll('import.meta.url', JSON.stringify(pathToFileURL(a.path).href)),
      loader: a.path.endsWith('.ts') ? 'ts' : a.path.endsWith('x') ? 'jsx' : 'js',
    }))
  },
}

/**
 * Lint one plugin: bundle it in memory and look at what it imports and reads.
 *
 * @param {object} m  manifest
 * @returns {Promise<{rule: string, detail: string}[]>}
 */
async function lint(m) {
  const r = await esbuild.build({
    entryPoints: [path.join(m.dir, m.entry)],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    external: ['../../kernel/*'],
    logLevel: 'silent',
  })
  const out = Object.values(r.metafile.outputs)[0]
  const imports = out.imports.map((i) => i.path)
  const files = Object.keys(r.metafile.inputs).filter((f) => !f.includes('node_modules'))
  const caps = m.capabilities || {}
  const found = []
  const src = files.map((f) => [f, fs.readFileSync(path.resolve(f), 'utf8')])
  const envFiles = src.filter(
    ([, t]) =>
      /process\.env/.test(t) ||
      /import\s*{[^}]*\benv\b[^}]*}\s*from\s*['"][./]*kernel\/util\.[jt]s/.test(t),
  )
  if (envFiles.length && !(caps.secrets || []).length) {
    found.push({
      rule: 'env',
      detail: `reads the environment (${envFiles.map(([f]) => f).join(', ')})`,
    })
  }
  const exec = imports.filter((p) => /^(node:)?(child_process|worker_threads)$/.test(p))
  if (exec.length && !caps.exec) {
    found.push({ rule: 'exec', detail: `imports ${[...new Set(exec)].join(', ')}` })
  }
  // node:net only counts when a socket is opened (isIP and friends are pure helpers)
  const sockets = src.some(([, t]) =>
    /\bnet\.(connect|createConnection|createServer|Socket)\b/.test(t),
  )
  const net = imports.filter(
    (p) => /^(node:)?(http|https|tls|dgram|http2)$/.test(p) || (/^(node:)?net$/.test(p) && sockets),
  )
  const fetches = src.filter(([, t]) => /\bfetch\(/.test(t)).map(([f]) => f)
  if ((net.length || fetches.length) && !(caps.net || []).length) {
    found.push({
      rule: 'net',
      detail: [...new Set(net), ...fetches.map((f) => `fetch in ${f}`)].join(', '),
    })
  }
  return found
}

let problems = 0
for (const m of manifests) {
  const mode = runtimeOf(fake, m)
  const found = await lint(m)
  problems += found.length
  const tag = found.length ? 'WARN' : 'ok  '
  console.log(
    `${tag} ${m.id} (${mode})${found.map((f) => `\n       ${f.rule}: ${f.detail}`).join('')}`,
  )
}

if (!args.has('--lint-only')) {
  const inproc = manifests.filter((m) => runtimeOf(fake, m) === 'inproc')
  const outDir = path.join(root, 'dist-server')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, 'entry.mjs')
  fs.writeFileSync(
    entry,
    [
      ...inproc.map(
        (m, i) => `import * as p${i} from ${JSON.stringify(path.join(m.dir, m.entry))}`,
      ),
      `globalThis.__HARNESS_BUNDLED__ = {${inproc.map((m, i) => `${JSON.stringify(`${m.id}/${m.entry}`)}: p${i}`).join(', ')}}`,
      `await import(${JSON.stringify(path.join(root, 'kernel', 'serve.ts'))})`,
    ].join('\n') + '\n',
  )
  await esbuild.build({
    entryPoints: [entry],
    outfile: path.join(outDir, 'harness.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    // the kernel stays on disk: it finds the host runtime, SDK and package.json next to itself
    external: [path.join(root, 'kernel', '*')],
    plugins: [keepUrl],
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    logLevel: 'warning',
  })
  fs.rmSync(entry)
  console.log(`bundled ${inproc.length} in-process plugins -> dist-server/harness.mjs`)
}
if (args.has('--strict') && problems) {
  console.error(`${problems} capability problem(s)`)
  process.exit(1)
}
