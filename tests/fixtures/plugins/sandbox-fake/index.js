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

export default {
  /**
   * Register the in-memory "sandbox" service.
   *
   * @param {object} k  kernel API object
   */
  setup(k) {
    const store = new Map() // session -> Map(path -> Buffer)
    const calls = []
    /** The file map of a session. */
    const files = (session) => {
      if (!store.has(session)) {
        store.set(session, new Map())
      }
      return store.get(session)
    }
    /** Build an error carrying an HTTP status. */
    const bad = (status) => Object.assign(new Error('Not readable'), { status })

    k.services.provide('sandbox', {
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
      async writeFile(session, rel, data) {
        calls.push(['writeFile', session, rel])
        files(session).set(rel, Buffer.from(data))
      },
      /** Contract: read a file. */
      async readFile(session, rel) {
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
      async listFiles(session) {
        return [...files(session)].map(([p, d]) => ({
          path: p,
          size: d.length,
          mime: 'text/plain',
        }))
      },
      /** Contract: run a command. */
      /** Contract (optional): a long-lived process with pipes. */
      async spawn(session, argv) {
        calls.push(['spawn', session, argv.join(' ')])
        const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] })
        child.stdin.on('error', () => {})
        const exited = new Promise((resolve) => {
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
      async exec({ session, argv, onOutput = () => {} }) {
        calls.push(['exec', session, argv])
        const f = files(session)
        const out = { stdout: '', stderr: '', exitCode: 0, timedOut: false, aborted: false }
        const cmd = argv[2] || ''
        if (argv[0] === 'rm') {
          f.delete(argv[argv.length - 1])
        } else if (argv[0] === 'python3') {
          out.stdout = `ran ${argv[2]}: ${String(f.get(argv[2]) || '').split('\n')[0]}\n`
        } else if (argv[0] === 'bash' && cmd.startsWith('cat ')) {
          out.stdout = String(f.get(cmd.slice(4).trim()) ?? '')
        } else if (argv[0] === 'bash' && /^echo (.*) > (\S+)$/.test(cmd)) {
          const [, text, name] = cmd.match(/^echo (.*) > (\S+)$/)
          f.set(name, Buffer.from(text + '\n'))
        } else {
          out.exitCode = 127
          out.stderr = 'fake: unknown command\n'
        }
        onOutput({ stream: 'stdout', text: out.stdout })
        return { ...out, truncated: false, durationMs: 1, files: [] }
      },
      reset: async () => {},
      destroy: async (session) => store.delete(session),
      /** Contract: copy a session's files. */
      fork: async (from, to) => store.set(to, new Map(files(from))),
    })
  },
}
