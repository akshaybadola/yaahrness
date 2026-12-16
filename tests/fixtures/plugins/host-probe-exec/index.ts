/**
 * Test fixture: report what a plugin host can see, read, write, connect to and run. Used with
 * plugins.runtime "host:<group>" to check bwrap around hosts (tests/hosts-bwrap.test.mjs).
 *
 * Example:
 *   dispatch hprobe_path {path: "/home/alice/.ssh"}     -> {"exists": false}
 *   dispatch hprobe_tcp  {host: "127.0.0.1", port: 8787} -> {"ok": false, "error": "…"}
 *   dispatch hprobe_sh   {cmd: "id"}                  -> {"status": 0, "out": "…"} (needs exec)
 */
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import type { Plugin, PluginApi } from '../../../../sdk/types.ts'

/** A string-keyed tool argument object. */
type Args = Record<string, unknown>
const OBJ = { type: 'object', properties: {} }

const plugin: Plugin = {
  /** Register the hprobe_* tools. */
  setup(k: PluginApi) {
    k.tools.register({
      name: 'hprobe_path',
      description: 'Can this path be seen (and listed or read)?',
      parameters: OBJ,
      /** Report exists/read for args.path. */
      run: (args: Args) => {
        const p = String(args.path)
        const out: Record<string, unknown> = { exists: false, read: false }
        try {
          out.exists = fs.existsSync(p)
          if (fs.statSync(p).isDirectory()) {
            fs.readdirSync(p)
          } else {
            fs.readFileSync(p)
          }
          out.read = true
        } catch (e) {
          out.error = (e as Error).message
        }
        return JSON.stringify(out)
      },
    })
    k.tools.register({
      name: 'hprobe_tcp',
      description: 'Open a TCP connection',
      parameters: OBJ,
      /** Try args.host:args.port for one second. */
      run: (args: Args) =>
        new Promise<string>((resolve) => {
          const s = net.connect({ host: String(args.host), port: Number(args.port) })
          const done = (o: Record<string, unknown>) => {
            s.destroy()
            resolve(JSON.stringify(o))
          }
          s.setTimeout(1000, () => done({ ok: false, error: 'timeout' }))
          s.on('connect', () => done({ ok: true }))
          s.on('error', (e) => done({ ok: false, error: e.message }))
        }),
    })
    k.tools.register({
      name: 'hprobe_env',
      description: 'HOME, pid, host name and environment names as the host sees them',
      parameters: OBJ,
      /** Return what the host knows about itself. */
      run: () =>
        JSON.stringify({
          home: process.env.HOME,
          pid: process.pid,
          env: Object.keys(process.env).sort(),
          host: os.hostname(),
        }),
    })
    k.tools.register({
      name: 'hprobe_sh',
      description: 'Run a shell command (needs capabilities.exec)',
      parameters: OBJ,
      /** Run args.cmd with sh and return its status and output. */
      run: (args: Args) => {
        try {
          const r = spawnSync('/bin/sh', ['-c', String(args.cmd)], { encoding: 'utf8' })
          return JSON.stringify({
            status: r.status,
            out: r.stdout,
            err: r.stderr,
            error: r.error?.message,
          })
        } catch (e) {
          return JSON.stringify({ refused: (e as Error).message })
        }
      },
    })
  },
}
export default plugin
