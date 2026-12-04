/**
 * The harness config file in YAML or JSON, picked by extension (`.yaml`/`.yml` or `.json`).
 *
 * YAML writes keep the file's comments and layout: the existing document is updated key by key
 * (changed values replaced, removed keys deleted, new keys appended), not regenerated.
 *
 * Example:
 *   defaultConfigPath('/repo')          // '/repo/harness.config.yaml' if it exists, else '.json'
 *   readConfig('/repo/harness.config.yaml', {})   // {} when the file is missing
 *   writeConfig('/repo/harness.config.yaml', { plugins: { enabled: ['llm'] } })
 */
import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'

const isYaml = (file) => /\.ya?ml$/i.test(file)

/**
 * The default config file of a project: harness.config.yaml (or .yml) when present, else
 * harness.config.json.
 *
 * @param {string} root
 * @returns {string}
 */
export function defaultConfigPath(root) {
  for (const name of ['harness.config.yaml', 'harness.config.yml']) {
    if (fs.existsSync(path.join(root, name))) {
      return path.join(root, name)
    }
  }
  return path.join(root, 'harness.config.json')
}

/**
 * Read a config file. A missing file gives `fallback`; a file that does not parse throws, naming
 * the file and the line (a typo must not silently become an empty config).
 *
 * @param {string} file
 * @param {any} fallback
 * @returns {any}
 * @throws {Error} on a parse error, or when the top level is not a mapping
 */
export function readConfig(file, fallback) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') {
      return fallback
    }
    throw e
  }
  if (!text.trim()) {
    return fallback
  }
  let data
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
    throw new Error(`${file}: ${e.message}`)
  }
  if (data == null) {
    return fallback
  }
  if (typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${file}: the top level must be a mapping of settings`)
  }
  return data
}

/**
 * Make a YAML node hold `value`, keeping comments on what did not change.
 *
 * @param {YAML.Document} doc
 * @param {any} node  existing node (or undefined)
 * @param {any} value  plain JS value
 * @returns {any}  the node to store
 */
function syncNode(doc, node, value) {
  const plainObject = value && typeof value === 'object' && !Array.isArray(value)
  if (plainObject && YAML.isMap(node)) {
    for (const pair of [...node.items]) {
      const key = YAML.isScalar(pair.key) ? pair.key.value : pair.key
      if (!(key in value)) {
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
 * Write a config file atomically (temp file + rename). YAML keeps the existing comments.
 *
 * @param {string} file
 * @param {object} data
 * @param {number} [mode]
 */
export function writeConfig(file, data, mode = 0o644) {
  let text
  if (isYaml(file)) {
    let doc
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
