// Runs against REAL rootless Podman. Skipped unless REAL_PODMAN=1:   npm run test:podman
//   REAL_PODMAN_NET=1  also does one tiny HTTPS request to pypi.org through the egress proxy (needs internet)
//   SANDBOX_IMAGE=localhost/...   image to test (default localhost/chat-sandbox:latest)
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { boot, newSession } from './helpers.mjs'

const skip = !process.env.REAL_PODMAN && 'set REAL_PODMAN=1 to run against real podman'
const NET = !!process.env.REAL_PODMAN_NET
const sh = (...a) => { try { return execFileSync('podman', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) } catch (e) { return String(e.stdout || '') + String(e.stderr || '') } }
const run = (b, s, name, args, id = 'r' + Math.random().toString(36).slice(2, 6), o) => b.kernel.tools.dispatch(s, { id, name, args }, o)
const NETNAME = 'chatsbx-test-internal'
const opts = (extra = {}) => ({ plugins: ['sandbox-podman', 'code-exec'], env: { SANDBOX_NETWORK: 'none', SANDBOX_TIMEOUT_MS: '30000', ...extra } })

test('real podman: health, python, files persist, bash', { skip }, async () => {
  const b = await boot(opts()); try {
    b.kernel.tools.policies = []
    const h = (await b.api('GET', '/code-exec/health')).json
    assert.ok(h.ok, JSON.stringify(h))
    const s = newSession(b)
    const r = await run(b, s, 'run_code', { language: 'python', code: 'print(6*7); open("kept.txt","w").write("yes")' })
    assert.ok(r.ok, r.content); assert.match(r.content, /42/)
    assert.match((await run(b, s, 'bash', { command: 'cat kept.txt && echo $HOME && id -u' })).content, /yes/)
  } finally { await b.close() }
})

test('real podman: isolation — read-only root, no capabilities, no network, limits', { skip }, async () => {
  const b = await boot(opts()); try {
    b.kernel.tools.policies = []
    const s = newSession(b)
    const out = async (cmd) => (await run(b, s, 'bash', { command: cmd })).content
    assert.match(await out('touch /etc/x 2>&1; echo rc=$?'), /rc=[1-9]|Read-only|denied/i, 'root fs must be read-only')
    assert.match(await out('grep CapEff /proc/self/status'), /CapEff:\s*0+\s*$/m, 'no capabilities')
    assert.match(await out('grep NoNewPrivs /proc/self/status'), /NoNewPrivs:\s*1/)
    assert.match(await out(`python3 - <<'PY'\nimport socket\ns=socket.socket(); s.settimeout(3)\ntry:\n  s.connect(("1.1.1.1",443)); print("CONNECTED")\nexcept Exception as e: print("blocked:", type(e).__name__)\nPY`), /blocked/, 'no direct network')
    assert.match(await out(`python3 -c "import socket; print(socket.gethostbyname('example.com'))" 2>&1 | tail -1`), /Error|resolution|Name or service/i, 'no DNS')
    assert.match(await out('ls /sys/fs/cgroup >/dev/null 2>&1; cat /sys/fs/cgroup/memory.max 2>/dev/null || echo unknown'), /\d{6,}|unknown/)
    assert.match(await out('echo workspace-write-ok > /work/w.txt && cat /work/w.txt'), /workspace-write-ok/)
    assert.doesNotMatch(await out('ls /work/../ 2>&1 | head -50; test -e /home/claude && echo HOSTLEAK || echo nohost'), /HOSTLEAK/)
  } finally { await b.close() }
})

test('real podman: timeout kills the container; next call restarts it; Stop aborts', { skip }, async () => {
  const b = await boot(opts()); try {
    b.kernel.tools.policies = []
    const s = newSession(b)
    const r = await run(b, s, 'bash', { command: 'sleep 60', timeout_seconds: 2 })
    assert.equal(r.data.timedOut, true)
    assert.match((await run(b, s, 'bash', { command: 'echo back' })).content, /back/)
    const ac = new AbortController(); const p = run(b, s, 'bash', { command: 'sleep 60' }, 'stop1', { signal: ac.signal })
    await new Promise((r) => setTimeout(r, 1500)); ac.abort()
    assert.equal((await p).aborted, true)
  } finally { await b.close() }
})

test('real podman: egress — sandbox has only the internal network; proxy name resolves; auth + allowlist enforced', { skip }, async () => {
  sh('rm', '-f', 'chatsbx-egress')
  const b = await boot({ plugins: ['sandbox-egress', 'sandbox-podman', 'code-exec'], env: { SANDBOX_NETWORK: 'auto', SANDBOX_EGRESS_NETWORK: NETNAME, SANDBOX_TIMEOUT_MS: '45000' } }); try {
    b.kernel.tools.policies = []
    const s = newSession(b)
    const py = (code) => run(b, s, 'run_code', { language: 'python', code })
    // 1. the sandbox container is attached to the internal network ONLY
    await run(b, s, 'bash', { command: 'true' })
    const nets = JSON.parse(sh('inspect', '--format', '{{json .NetworkSettings.Networks}}', `chatsbx-${s}`))
    assert.deepEqual(Object.keys(nets), [NETNAME])
    assert.ok(JSON.parse(sh('network', 'inspect', NETNAME))[0].internal, 'network must be --internal')
    // 2. no direct route to the internet
    assert.match((await py('import socket\ns=socket.socket(); s.settimeout(3)\ntry:\n  s.connect(("1.1.1.1",443)); print("CONNECTED")\nexcept Exception as e: print("blocked")')).content, /blocked/)
    // 3. the proxy is reachable by name and refuses a host that is not allowlisted (no internet needed for this)
    const denied = await py('import os, urllib.request, urllib.error\nu=os.environ["HTTP_PROXY"]\nh=urllib.request.ProxyHandler({"http":u,"https":u})\ntry:\n  urllib.request.build_opener(h).open("http://example.org/", timeout=15); print("GOT")\nexcept urllib.error.HTTPError as e: print("status", e.code)\nexcept Exception as e: print("error", repr(e))')
    assert.match(denied.content, /status 403/, denied.content)
    // 4. wrong credentials are refused (407)
    const bad = await py('import os, urllib.request, urllib.error\nu=os.environ["HTTP_PROXY"].split("@")[1]\nh=urllib.request.ProxyHandler({"http":"http://x:wrong@"+u})\ntry:\n  urllib.request.build_opener(h).open("http://pypi.org/", timeout=15); print("GOT")\nexcept urllib.error.HTTPError as e: print("status", e.code)\nexcept Exception as e: print("error", repr(e))')
    assert.match(bad.content, /status 407/, bad.content)
    // 5. the proxy logged decisions, attributed to the session, and the kernel turned them into x.egress events
    const ev = await (async () => { for (let i = 0; i < 50; i++) { const e = b.kernel.store.open(s).readAll().filter((x) => x.kind === 'x.egress'); if (e.length) return e; await new Promise((r) => setTimeout(r, 200)) } return [] })()
    assert.ok(ev.some((e) => e.payload.host === 'example.org' && e.payload.verdict === 'deny'), JSON.stringify(ev.map((e) => e.payload)))
    // 6. optional: an allowlisted host really works through CONNECT (tiny request)
    if (NET) {
      const ok = await py('import os, urllib.request\nu=os.environ["HTTPS_PROXY"]\nh=urllib.request.ProxyHandler({"https":u})\nr=urllib.request.build_opener(h).open(urllib.request.Request("https://pypi.org/simple/", method="HEAD"), timeout=30); print("status", r.status)')
      assert.match(ok.content, /status 200/, ok.content)
    }
  } finally { await b.close(); sh('rm', '-f', 'chatsbx-egress'); sh('network', 'rm', '-f', NETNAME) }
})
