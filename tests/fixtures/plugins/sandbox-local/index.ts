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
import type { ChildProcess } from 'node:child_process'
import type { Plugin, PluginApi } from '../../../../sdk/types.ts'
import type {
  ExecOptions,
  PtyOptions,
  SandboxService,
  SandboxTerm,
} from '../../../../sdk/services.ts'

/** What the scripted terminal recorded, for assertions. */
interface PtyLog {
  opened: Array<{
    session: string
    argv?: string[] | undefined
    cols?: number | undefined
    rows?: number | undefined
  }>
  writes: string[]
  resizes: Array<[number, number]>
  kills: number
  open: number
}

const plugin: Plugin<{ noPty?: boolean }> = {
  /** Register the local "sandbox" service (real bash, scripted pty). */
  setup(k: PluginApi<{ noPty?: boolean }>) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sbl-'))
    const running = new Map<string, Set<ChildProcess>>()
    const ptyLog: PtyLog = { opened: [], writes: [], resizes: [], kills: 0, open: 0 }
    /** The session's folder (created on first use). */
    const dir = (s: string) => {
      const d = path.join(root, s)
      fs.mkdirSync(d, { recursive: true })
      return d
    }
    const svc: SandboxService & { ptyLog: PtyLog; root: string } = {
      ptyLog,
      root,
      /** Contract: a local backend; pty unless config noPty. */
      capabilities: () => ({
        backend: 'local',
        workdir: root,
        network: 'none',
        persistentFiles: true,
        console: k.config.noPty ? 'exec' : 'pty',
      }),
      /** Contract: always healthy. */
      health: async () => ({ ok: true, backend: 'local', problems: [] }),
      /** Contract: run argv in the session folder with a clean environment. */
      async exec({ session, argv, timeoutMs = 10_000 }: ExecOptions) {
        const cwd = dir(session)
        const child = spawn(argv[0] ?? 'true', argv.slice(1), {
          cwd,
          detached: true, // own process group: reset() kills the command's children too
          env: { PATH: process.env.PATH ?? '', HOME: cwd, LANG: 'C.UTF-8', BASELINE_VAR: 'base' },
        })
        const set = running.get(session) || new Set()
        running.set(session, set)
        set.add(child)
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (d: Buffer) => {
          stdout += d
        })
        child.stderr.on('data', (d: Buffer) => {
          stderr += d
        })
        let timedOut = false
        const t = setTimeout(() => {
          timedOut = true
          try {
            process.kill(-(child.pid ?? 0), 'SIGKILL')
          } catch {
            // already gone
          }
        }, timeoutMs)
        const code = await new Promise<number | null>((r) =>
          child.on('close', (c, sig) => r(sig ? 137 : c)),
        )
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
      /** Contract: kill the session's running commands (and their children). */
      async reset(session: string) {
        for (const c of running.get(session) || []) {
          try {
            process.kill(-(c.pid ?? 0), 'SIGKILL')
          } catch {
            // already gone
          }
        }
      },
      /** Contract: not needed by the console tests. */
      writeFile: async () => {},
      readFile: async () => ({ data: Buffer.alloc(0), size: 0, mime: 'text/plain' }),
      listFiles: async () => [],
      destroy: async () => {},
      fork: async () => {},
    }
    if (!k.config.noPty) {
      /** Contract (optional): the scripted terminal described above. */
      svc.pty = async (
        session: string,
        { argv, cols, rows }: PtyOptions = {},
      ): Promise<SandboxTerm> => {
        ptyLog.opened.push({ session, argv, cols, rows })
        ptyLog.open += 1
        const dataFns: Array<(d: string) => void> = []
        const exitFns: Array<(code: number | null) => void> = []
        let exited: { code: number | null } | null = null
        let line = ''
        /** Send output to the listeners (asynchronously, like a real pty). */
        const out = (d: string) => setImmediate(() => dataFns.forEach((fn) => fn(d)))
        /** End the terminal once. */
        const exit = (code: number | null) => {
          if (exited) {
            return
          }
          exited = { code }
          ptyLog.open -= 1
          setImmediate(() => exitFns.forEach((fn) => fn(code)))
        }
        return {
          write: (d: string) => {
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
          resize: (c: number, r: number) => {
            ptyLog.resizes.push([c, r])
          },
          kill: () => {
            ptyLog.kills += 1
            exit(null)
          },
          onData: (fn: (d: string) => void) => {
            dataFns.push(fn)
          },
          onExit: (fn: (code: number | null) => void) => {
            if (exited) {
              fn(exited.code)
            } else {
              exitFns.push(fn)
            }
          },
        }
      }
    }
    k.services.provide('sandbox', svc)
    k.onStop(() => fs.rmSync(root, { recursive: true, force: true }))
  },
}

export default plugin
