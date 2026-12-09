/**
 * TEST-ONLY sandbox backend that keeps files in memory and "runs" a tiny command language.
 * If code-exec works on top of it, nothing above the sandbox contract depends on Podman.
 *
 * spawn: runs argv as a real local process (test only: ['cat'] echoes stdin, which is enough to
 * check that a long-lived process with pipes works, including across the plugin-host pipe).
 *
 * Commands: ['rm', '-f', '--', <file>] deletes it; ['python3', '-u', <file>] prints "ran <file>: <first line>"; ['bash', '-c', 'cat <f>']
 * prints the file; ['bash', '-c', 'echo <text> > <f>'] writes it. Anything else exits 127.
 *
 * Example:
 *   const sb = k.services.get('sandbox')
 *   await sb.writeFile('s1', 'main.py', 'print(1)')
 *   await sb.exec({ session: 's1', argv: ['python3', '-u', 'main.py'] })  // stdout 'ran main.py: print(1)\n'
 */
import { spawn } from 'node:child_process'
import type { Plugin, PluginApi } from '../../../../sdk/types.ts'
import type { ExecOptions, SandboxService } from '../../../../sdk/services.ts'

const plugin: Plugin = {
  /** Register the in-memory "sandbox" service. */
  setup(k: PluginApi) {
    const store = new Map<string, Map<string, Buffer>>()
    const calls: unknown[][] = []
    /** The file map of a session. */
    const files = (session: string): Map<string, Buffer> => {
      let f = store.get(session)
      if (!f) {
        f = new Map()
        store.set(session, f)
      }
      return f
    }
    /** Build an error carrying an HTTP status. */
    const bad = (status: number) => Object.assign(new Error('Not readable'), { status })

    const svc: SandboxService & { calls: unknown[][] } = {
      calls,
      /** Contract: backend facts. */
      capabilities: () => ({
        backend: 'fake',
        workdir: '/ws',
        network: 'none',
        persistentFiles: true,
      }),
      /** Contract: always healthy. */
      health: async () => ({ ok: true, backend: 'fake', problems: [] }),
      /** Contract: store a file. */
      async writeFile(session: string, rel: string, data: string | Buffer) {
        calls.push(['writeFile', session, rel])
        files(session).set(rel, Buffer.from(data))
      },
      /** Contract: read a file. */
      async readFile(session: string, rel: string) {
        if (String(rel).split('/').includes('..') || String(rel).startsWith('/')) {
          throw bad(400)
        }
        const data = files(session).get(rel)
        if (!data) {
          throw bad(404)
        }
        return { data, size: data.length, mime: rel.endsWith('.png') ? 'image/png' : 'text/plain' }
      },
      /** Contract: list files. */
      async listFiles(session: string) {
        return [...files(session)].map(([p, d]) => ({
          path: p,
          size: d.length,
          mime: 'text/plain',
        }))
      },
      /** Contract (optional): a long-lived process with pipes. */
      async spawn(session: string, argv: string[]) {
        calls.push(['spawn', session, argv.join(' ')])
        const child = spawn(argv[0] ?? 'true', argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] })
        child.stdin.on('error', () => {
          // ignore: writes after the process ended
        })
        const exited = new Promise<number | null>((resolve) => {
          child.on('error', () => resolve(-1))
          child.on('close', (code) => resolve(code))
        })
        return {
          stdin: child.stdin,
          stdout: child.stdout,
          stderr: child.stderr,
          kill: () => child.kill('SIGKILL'),
          exited,
        }
      },
      /** Contract: run a command (the tiny language in the header). */
      async exec({ session, argv, onOutput = () => {} }: ExecOptions) {
        calls.push(['exec', session, argv])
        const f = files(session)
        const out = { stdout: '', stderr: '', exitCode: 0, timedOut: false, aborted: false }
        const cmd = argv[2] || ''
        const echo = /^echo (.*) > (\S+)$/.exec(cmd)
        if (argv[0] === 'rm') {
          f.delete(argv[argv.length - 1] ?? '')
        } else if (argv[0] === 'python3') {
          out.stdout = `ran ${argv[2]}: ${String(f.get(argv[2] ?? '') || '').split('\n')[0]}\n`
        } else if (argv[0] === 'bash' && cmd.startsWith('cat ')) {
          out.stdout = String(f.get(cmd.slice(4).trim()) ?? '')
        } else if (argv[0] === 'bash' && echo) {
          const [, text = '', name = ''] = echo
          f.set(name, Buffer.from(text + '\n'))
        } else {
          out.exitCode = 127
          out.stderr = 'fake: unknown command\n'
        }
        onOutput({ stream: 'stdout', text: out.stdout })
        return { ...out, truncated: false, durationMs: 1, files: [] }
      },
      /** Contract: nothing runs between calls. */
      reset: async () => {},
      /** Contract: forget the session's files. */
      destroy: async (session: string) => {
        store.delete(session)
      },
      /** Contract: copy a session's files. */
      fork: async (from: string, to: string) => {
        store.set(to, new Map(files(from)))
      },
    }
    k.services.provide('sandbox', svc)
  },
}

export default plugin
