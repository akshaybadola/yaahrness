/**
 * TEST-ONLY sandbox backend for the sandbox console (NO isolation: never enable outside tests).
 *
 * exec: real `bash` (argv as given) in `<tmp>/<session>` with a clean environment, so the
 * console's cwd/env wrapper is tested against a real shell. reset() kills running commands.
 * pty (unless config `noPty`): a scripted terminal. It echoes what is written, and reacts to lines:
 *   "flood <n>\r"  writes n bytes of "y\n" in 64 KB pieces
 *   "alt\r"        enters the alternate screen, prints "secret", leaves it
 *   "exit <c>\r"   exits with code c
 * The service also exposes `ptyLog` (writes, resizes, kills, opens) for assertions.
 *
 * Example:
 *   const t = await sandbox.pty('s1', { argv: ['bash'], cols: 80, rows: 24 })
 *   t.onData((d) => out.push(d)); await t.write('hi\r')   // out: ['hi\r']
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export default {
  /** @param {object} k */
  setup(k) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sbl-'))
    const running = new Map() // session -> Set(child)
    const ptyLog = { opened: [], writes: [], resizes: [], kills: 0, open: 0 }
    const dir = (s) => {
      const d = path.join(root, s)
      fs.mkdirSync(d, { recursive: true })
      return d
    }
    const svc = {
      ptyLog,
      root,
      capabilities: () => ({
        backend: 'local',
        workdir: root,
        network: 'none',
        persistentFiles: true,
        console: k.config.noPty ? 'exec' : 'pty',
      }),
      health: async () => ({ ok: true, backend: 'local', problems: [] }),
      async exec({ session, argv, timeoutMs = 10_000 }) {
        const cwd = dir(session)
        const child = spawn(argv[0], argv.slice(1), {
          cwd,
          detached: true, // own process group: reset() kills the command's children too
          env: { PATH: process.env.PATH, HOME: cwd, LANG: 'C.UTF-8', BASELINE_VAR: 'base' },
        })
        const set = running.get(session) || new Set()
        running.set(session, set)
        set.add(child)
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (d) => (stdout += d))
        child.stderr.on('data', (d) => (stderr += d))
        let timedOut = false
        const t = setTimeout(() => {
          timedOut = true
          try {
            process.kill(-child.pid, 'SIGKILL')
          } catch {
            // already gone
          }
        }, timeoutMs)
        const code = await new Promise((r) => child.on('close', (c, sig) => r(sig ? 137 : c)))
        clearTimeout(t)
        set.delete(child)
        return {
          stdout,
          stderr,
          exitCode: code,
          timedOut,
          aborted: false,
          truncated: false,
          durationMs: 1,
          files: [],
        }
      },
      async reset(session) {
        for (const c of running.get(session) || []) {
          try {
            process.kill(-c.pid, 'SIGKILL')
          } catch {
            // already gone
          }
        }
      },
      writeFile: async () => {},
      readFile: async () => ({ data: Buffer.alloc(0), size: 0, mime: 'text/plain' }),
      listFiles: async () => [],
      destroy: async () => {},
      fork: async () => {},
    }
    if (!k.config.noPty) {
      svc.pty = async (session, { argv, cols, rows } = {}) => {
        ptyLog.opened.push({ session, argv, cols, rows })
        ptyLog.open += 1
        const dataFns = []
        const exitFns = []
        let exited = null
        let line = ''
        const out = (d) => setImmediate(() => dataFns.forEach((fn) => fn(d)))
        const exit = (code) => {
          if (exited) {
            return
          }
          exited = { code }
          ptyLog.open -= 1
          setImmediate(() => exitFns.forEach((fn) => fn(code)))
        }
        return {
          write: (d) => {
            if (exited) {
              return
            }
            ptyLog.writes.push(d)
            out(d)
            line += d
            const i = line.indexOf('\r')
            if (i < 0) {
              return
            }
            const cmd = line.slice(0, i).trim()
            line = line.slice(i + 1)
            let m
            if ((m = cmd.match(/^flood (\d+)$/))) {
              let n = Number(m[1])
              while (n > 0) {
                const piece = 'y\n'.repeat(Math.min(n, 65536) / 2)
                n -= piece.length || n
                out(piece)
              }
            } else if (cmd === 'alt') {
              out('\x1b[?1049hsecret\x1b[?1049l\x1b[32mback\x1b[0m\r\n')
            } else if ((m = cmd.match(/^exit (\d+)$/))) {
              exit(Number(m[1]))
            }
          },
          resize: (c, r) => ptyLog.resizes.push([c, r]),
          kill: () => {
            ptyLog.kills += 1
            exit(null)
          },
          onData: (fn) => dataFns.push(fn),
          onExit: (fn) => (exited ? fn(exited.code) : exitFns.push(fn)),
        }
      }
    }
    k.services.provide('sandbox', svc)
    k.onStop(() => fs.rmSync(root, { recursive: true, force: true }))
  },
}
