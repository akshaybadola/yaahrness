import os, subprocess
from playwright.sync_api import sync_playwright
PORT = os.environ.get('UI_PORT', '4182'); HOME = os.environ.get('HARNESS_HOME', '')
SHOTS = os.environ.get('SHOTS', '/tmp')
fails = []
def ok(n, c, x=''):
    print('PASS' if c else 'FAIL', n, x)
    if not c: fails.append(n)

with sync_playwright() as p:
    b = p.chromium.launch(**({'executable_path': os.environ['CHROME']} if os.environ.get('CHROME') else {}), headless=True, args=['--no-sandbox'])
    pg = b.new_page(viewport={'width': 1100, 'height': 900})
    errs = []; pg.on('pageerror', lambda e: errs.append(str(e)))
    pg.on('response', lambda r: errs.append(f'{r.status} {r.url}') if r.status >= 400 else None)
    pg.goto(f'http://localhost:{PORT}/'); pg.wait_for_selector('select.pick option', state='attached')
    pg.wait_for_function("(()=>{const s=document.querySelector('select[title*=\"Podman\"]');return s&&!s.disabled})()")
    tools_sel = pg.locator('select[title*="Podman"]')
    def send(t):
        pg.fill('textarea', t); pg.click('button:has-text("Send")')
    def reply_has(txt): pg.wait_for_function("t=>[...document.querySelectorAll('.msg.assistant')].some(e=>e.innerText.includes(t))", arg=txt, timeout=20000)

    # 0) plain chat without tools
    send('hello there'); reply_has('No tool needed')
    ok('plain chat answered via the server-side agent loop', True)

    # 1) ask mode: approve
    tools_sel.select_option('ask')
    send('make a plot')
    pg.wait_for_selector('.tool.pending')
    ok('pending card shows code + buttons', pg.locator('button:has-text("Run in sandbox")').count() == 1)
    pg.screenshot(path=f'{SHOTS}/s1_pending.png')
    pg.click('button:has-text("Run in sandbox")')
    pg.wait_for_selector('.tool.done img', timeout=20000)
    pg.wait_for_selector('.msg.assistant .katex', timeout=10000)
    loaded = pg.evaluate("()=>{const i=document.querySelector('.tool.done img');return [i.complete,i.naturalWidth,i.naturalHeight]}")
    ok('plot image served & rendered', loaded[0] and loaded[1] == 320, str(loaded))
    ok('stdout shown', 'saved plot.png' in pg.inner_text('.tool-out'))
    pg.screenshot(path=f'{SHOTS}/s2_done.png')

    # 2) auto mode: React preview that actually runs
    tools_sel.select_option('auto')
    send('build a react counter')
    pg.wait_for_selector('.preview iframe', timeout=20000)
    fr = pg.frame_locator('.preview iframe')
    fr.locator('#b').wait_for(timeout=10000)
    fr.locator('#b').click(); fr.locator('#b').click()
    ok('react preview runs inside sandboxed iframe', 'clicked 2' in fr.locator('#b').inner_text())
    ok('iframe is sandboxed', pg.get_attribute('.preview iframe', 'sandbox') == 'allow-scripts')
    probe = pg.evaluate("""()=>{const f=document.querySelector('.preview iframe');try{f.contentWindow.localStorage.getItem('x');return 'LEAK'}catch(e){return 'blocked:'+e.name}}""")
    ok('preview cannot reach parent origin storage', probe.startswith('blocked'), probe)

    # 3) bash tool
    send('use the shell please')
    pg.wait_for_function("[...document.querySelectorAll('.tool')].some(e=>e.innerText.includes('bash') && e.innerText.includes('from-bash'))", timeout=20000)
    ok('bash tool ran, output shown', True)

    # 4) failing program
    send('please break it')
    pg.wait_for_selector('.tool.error', timeout=20000)
    reply_has('ValueError')
    ok('error card + model sees failure', 'boom' in pg.inner_text('.tool.error .tool-out') and pg.locator('.tool.error .stderr').count() == 1)

    # 5) APPROVE tier pauses even in auto mode; deny -> not executed; approve -> executed
    send('allow a new domain')
    pg.wait_for_selector('.tool.pending', timeout=15000)
    ok('APPROVE-tier tool waits for a human even with tools=auto', pg.locator('button:has-text("Approve")').count() == 1 and pg.locator('button:has-text("Always allow")').count() == 0)
    pg.click('button:has-text("Deny")')
    pg.wait_for_selector('.tool.denied')
    reply_has("won't run it")
    allow = os.path.join(HOME, 'plugins', 'sandbox-egress', 'allow.txt')
    ok('denied domain was NOT added', 'huggingface.co' not in open(allow).read())
    send('allow a new domain again')
    pg.wait_for_selector('.tool.pending', timeout=15000)
    pg.click('button:has-text("Approve")')
    pg.wait_for_function("document.querySelectorAll('.tool.done').length>=4", timeout=15000)
    ok('approved domain was added to the allowlist', 'huggingface.co' in open(allow).read())

    # 6) 'Always allow' in ask mode
    tools_sel.select_option('ask')
    send('use the shell please')
    pg.wait_for_selector('.tool.pending'); pg.click('button:has-text("Always allow")')
    pg.wait_for_function("document.querySelectorAll('.tool.done').length>=5", timeout=15000)
    send('use the shell please')
    pg.wait_for_function("document.querySelectorAll('.tool.done').length>=6", timeout=15000)
    ok('Always allow: second bash call needed no click', pg.locator('.tool.pending').count() == 0)

    # 7) stop a long-running program
    tools_sel.select_option('auto')
    send('sleep please')
    pg.wait_for_selector('.tool.running', timeout=10000)
    pg.wait_for_function("(e=>e&&e.innerText.includes('started'))(document.querySelector('.tool.running .tool-out'))")
    before = subprocess.run("pgrep -fc '[m]ain.py'", shell=True, capture_output=True, text=True).stdout.strip()
    pg.click('button:has-text("Stop")')
    pg.wait_for_selector('.tool.cancelled', timeout=10000)
    pg.wait_for_timeout(1500)
    after = subprocess.run("pgrep -fc '[m]ain.py'", shell=True, capture_output=True, text=True).stdout.strip()
    ok('Stop cancels the card and kills the process', int(before) >= 1 and after == '0', f'before={before} after={after}')
    pg.screenshot(path=f'{SHOTS}/s4_all.png')

    # 8) reload: history comes from the server log
    pg.reload(); pg.wait_for_selector('.tool.done img', timeout=15000)
    pg.wait_for_function("document.querySelector('.tool.done img').complete")
    ok('after reload: cards + image intact', pg.locator('.tool').count() >= 8 and pg.evaluate("document.querySelector('.tool.done img').naturalWidth") == 320)
    ok('no pending/running leftovers', pg.locator('.tool.pending, .tool.running').count() == 0)
    ok('session listed in sidebar', pg.locator('aside .item').count() >= 1)

    # 9) regenerate forks the chat
    n = pg.locator('aside .item').count()
    send('thanks, nothing else'); reply_has('No tool needed')
    pg.click('button:has-text("Regenerate")')
    pg.wait_for_function(f"document.querySelectorAll('aside .item').length>{n}", timeout=15000)
    ok('Regenerate created a fork (new session in sidebar)', pg.locator('aside .item .title:has-text("⑂")').count() >= 1)

    ok('no page errors / failed requests', not [e for e in errs if 'favicon' not in e], str(errs[:3]))
    b.close()
raise SystemExit(1 if fails else 0)
