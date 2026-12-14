/**
 * The harness config file: YAML (`.yaml`/`.yml`), or JSON (`.json`, deprecated: still read and
 * written, `npm run config:migrate` converts it). It holds every setting, API keys included, so it
 * is written 0600 and a copy others can read is tightened at start (`tightenMode`).
 *
 * YAML writes keep the file's comments and layout: the existing document is updated key by key
 * (changed values replaced, removed keys deleted, new keys appended), not regenerated.
 *
 * Example:
 *   defaultConfigPath('/repo')          // harness.config.yaml (or .yml), else an existing .json
 *   readConfig('/repo/harness.config.yaml', {})   // {} when the file is missing
 *   writeConfig('/repo/harness.config.yaml', { plugins: { enabled: ['llm'] } })
 *   tightenMode('/repo/harness.config.yaml', console.warn)   // chmod 600 if group/others can read
 */
import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'

/** Is this a YAML config file (by its extension)? */
const isYaml = (file: string): boolean => /\.ya?ml$/i.test(file)

/**
 * The default config file of a project: harness.config.yaml (or .yml) when present, else an
 * existing harness.config.json (deprecated), else harness.config.yaml (created on first save).
 */
export function defaultConfigPath(root: string): string {
  for (const name of ['harness.config.yaml', 'harness.config.yml', 'harness.config.json']) {
    if (fs.existsSync(path.join(root, name))) {
      return path.join(root, name)
    }
  }
  return path.join(root, 'harness.config.yaml')
}

/**
 * Why `file` may not be used as the config file, or null: it must have a .yaml/.yml/.json name,
 * be a regular file (not a link to one) owned by this user and not writable by group or others,
 * and not lie in a sub-folder of the harness data dir `home` (blobs, uploads, plugin data and
 * sandbox files are written there from the API: a config there could have been planted by browser
 * code, K-2). A file directly in `home` is allowed. A missing file is
 * fine (created on first save) when its name and folder pass.
 *
 * Example: configFileProblem('/h/data/blobs/ab12', '/h/data')   // 'it is not a .yaml/.yml/.json file'
 */
export function configFileProblem(file: string, home: string): string | null {
  const abs = path.resolve(file)
  if (!/\.(ya?ml|json)$/i.test(abs)) {
    return 'it is not a .yaml/.yml/.json file'
  }
  const inside = (p: string, d: string) => p === d || p.startsWith(d + '/')
  /** Real path of `p`, or `p` resolved when it does not exist. */
  const real = (p: string) => {
    try {
      return fs.realpathSync(p)
    } catch {
      return path.resolve(p)
    }
  }
  const dir = real(path.dirname(abs))
  const h = real(home)
  if (dir !== h && inside(dir, h)) {
    return 'it is in a folder the harness writes to (inside its data dir)'
  }
  let st: fs.Stats
  try {
    st = fs.lstatSync(abs)
  } catch {
    return null
  }
  if (!st.isFile()) {
    return 'it is not a regular file'
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    return 'it is owned by another user'
  }
  if (st.mode & 0o022) {
    return 'group or others can write it'
  }
  return null
}

/** Is this the deprecated JSON format? */
export const isJsonConfig = (file: string | null | undefined): boolean =>
  /\.json$/i.test(String(file || ''))

/**
 * Make an existing config file private (0600): it holds API keys. Returns true when it changed the
 * mode; a file owned by someone else is reported, not changed.
 */
export function tightenMode(file: string, warn: (line: string) => void = () => {}): boolean {
  let st: fs.Stats
  try {
    st = fs.statSync(file)
  } catch {
    return false
  }
  if ((st.mode & 0o077) === 0) {
    return false
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    warn(`${file} is readable by others and not yours: fix its mode (it holds API keys)`)
    return false
  }
  fs.chmodSync(file, st.mode & 0o700)
  warn(`${file} was readable by others: mode set to 600 (it holds API keys)`)
  return true
}

/**
 * Read a config file. A missing file gives `fallback`; a file that does not parse throws, naming
 * the file and the line (a typo must not silently become an empty config).
 *
 * @throws {Error} on a parse error, or when the top level is not a mapping
 */
export function readConfig(file: string, fallback: Record<string, any>): Record<string, any> {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return fallback
    }
    throw e
  }
  if (!text.trim()) {
    return fallback
  }
  let data: unknown
  try {
    if (isYaml(file)) {
      const doc = YAML.parseDocument(text, { prettyErrors: true })
      if (doc.errors.length) {
        throw doc.errors[0]
      }
      data = doc.toJS()
    } else {
      data = JSON.parse(text)
    }
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`)
  }
  if (data == null) {
    return fallback
  }
  if (typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${file}: the top level must be a mapping of settings`)
  }
  return data as Record<string, any>
}

/**
 * Make a YAML node hold `value`, keeping comments on what did not change.
 */
function syncNode(doc: YAML.Document, node: any, value: any): any {
  const plainObject = value && typeof value === 'object' && !Array.isArray(value)
  if (plainObject && YAML.isMap(node)) {
    for (const pair of [...node.items]) {
      const key = YAML.isScalar(pair.key) ? pair.key.value : pair.key
      if (!(String(key) in value)) {
        node.delete(pair.key)
      }
    }
    for (const [key, v] of Object.entries(value)) {
      const pair = node.items.find((p) => (YAML.isScalar(p.key) ? p.key.value : p.key) === key)
      if (pair) {
        pair.value = syncNode(doc, pair.value, v)
      } else {
        node.set(key, doc.createNode(v))
      }
    }
    return node
  }
  if (YAML.isScalar(node) && !(value && typeof value === 'object') && node.value === value) {
    return node // unchanged scalar: keep its style and comment
  }
  if (
    YAML.isSeq(node) &&
    Array.isArray(value) &&
    JSON.stringify(node.toJSON()) === JSON.stringify(value)
  ) {
    return node // unchanged list: keep its layout and comments
  }
  const fresh = doc.createNode(value)
  if (node && (node.comment || node.commentBefore)) {
    fresh.comment = node.comment
    fresh.commentBefore = node.commentBefore
  }
  return fresh
}

/**
 * Write a config file atomically (temp file + rename), private by default (it holds API keys).
 * YAML keeps the existing comments.
 */
export function writeConfig(file: string, data: unknown, mode: number = 0o600): void {
  let text: string
  if (isYaml(file)) {
    let doc: YAML.Document
    try {
      doc = YAML.parseDocument(fs.readFileSync(file, 'utf8'))
    } catch {
      doc = new YAML.Document({})
    }
    if (doc.errors?.length || !YAML.isMap(doc.contents)) {
      doc = new YAML.Document({})
    }
    doc.contents = syncNode(doc, doc.contents, data)
    text = doc.toString({ lineWidth: 0 })
  } else {
    text = JSON.stringify(data, null, 2) + '\n'
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text, { mode })
  fs.renameSync(tmp, file)
}
