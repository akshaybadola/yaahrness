/**
 * The egress allowlist: a text file with one host per line that the user can also edit by hand.
 *
 * Example:
 *   const allow = createAllowlist('/data/allow.txt', ['pypi.org'])
 *   allow.list()                       // ['pypi.org']
 *   allow.add('https://HuggingFace.co/models')   // 'huggingface.co'
 *   allow.isAllowed('huggingface.co')  // true
 *   allow.add('10.0.0.1')              // throws: IP addresses are not allowed
 */
import fs from 'node:fs'
import { matches, parseAllow } from './filter.ts'

/** What a valid allowlist entry looks like: a host name, optionally with a leading "*." wildcard. */
export const DOMAIN_RE = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/

/**
 * Turn user or model input into a clean allowlist entry.
 *
 * @throws {Error} for IP addresses, junk and wildcards on a bare TLD ("*.com")
 */
export function normalizeDomain(input: unknown): string {
  const domain = String(input || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
  if (!DOMAIN_RE.test(domain)) {
    throw new Error(
      `"${domain}" is not a valid domain (IP addresses and bare TLDs are not allowed)`,
    )
  }
  if (/^\*\.[a-z]{2,24}$/.test(domain)) {
    throw new Error('wildcards on a bare TLD are not allowed')
  }
  return domain
}

/**
 * Open (and create if needed) an allowlist file.
 */
/** The allowlist file's operations. */
export interface Allowlist {
  list(): string[]
  add(domain: unknown): string
  isAllowed(host: string): boolean
}

export function createAllowlist(file: string, defaults: string[]): Allowlist {
  if (!fs.existsSync(file)) {
    const header = '# one host per line; "*.example.com" matches subdomains only\n'
    fs.writeFileSync(file, `${header}${defaults.join('\n')}\n`, { mode: 0o600 })
  }

  let cache = { mtime: -1, parsed: parseAllow('') }

  /** Parsed file, re-read only when its modification time changed (so hand edits take effect). */
  function current() {
    const mtime = fs.statSync(file).mtimeMs
    if (mtime !== cache.mtime) {
      cache = { mtime, parsed: parseAllow(fs.readFileSync(file, 'utf8')) }
    }
    return cache.parsed
  }

  /** All entries in file order, comments removed. */
  function list(): string[] {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .map((line) => line.replace(/#.*/, '').trim().toLowerCase())
      .filter(Boolean)
  }

  /** Add one entry (idempotent). The file is replaced atomically so readers never see a partial write. */
  function add(domain: unknown): string {
    const entry = normalizeDomain(domain)
    if (!list().includes(entry)) {
      const tmp = `${file}.tmp`
      const text = fs.readFileSync(file, 'utf8').replace(/\n*$/, '\n')
      fs.writeFileSync(tmp, `${text}${entry}\n`, { mode: 0o600 })
      fs.renameSync(tmp, file)
    }
    return entry
  }

  /** True when the host matches an entry exactly or through a "*." wildcard. */
  function isAllowed(host: string): boolean {
    return matches(current(), host)
  }

  return { list, add, isAllowed }
}
