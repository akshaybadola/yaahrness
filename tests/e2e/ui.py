"""Browser end-to-end test of the chat UI (Playwright, Python).

It drives the real app (served by `vite preview`) against a mock LLM and the podman stub, and checks
the user-visible behaviour: tool approval, sandboxed previews, stop, reload, regenerate.
Started by tests/e2e/run-ui.sh, which sets the environment variables below.

Example:
    bash tests/e2e/run-ui.sh        # prints PASS/FAIL lines, exit code 1 on any failure

Environment: UI_PORT (preview server port), HARNESS_HOME (kernel data dir), SHOTS (screenshot dir),
CHROME (optional path to a Chromium/Chrome binary), E2E_ONLY (comma-separated scenario names).
"""

import os
import subprocess

from playwright.sync_api import sync_playwright

PORT = os.environ.get("UI_PORT", "4182")
HOME = os.environ.get("HARNESS_HOME", "")
SHOTS = os.environ.get("SHOTS", "/tmp")
fails = []


def check(name, condition, detail=""):
    """Print PASS/FAIL for one assertion and remember failures.

    Example: check("plot rendered", width == 320, str(width))
    """
    print("PASS" if condition else "FAIL", name, detail)
    if not condition:
        fails.append(name)


def count_processes(pattern):
    """Count running processes whose command line matches a pattern (pgrep -fc).

    Example: count_processes("[m]ain.py")  # -> "0"
    """
    result = subprocess.run(["pgrep", "-fc", pattern], capture_output=True, text=True)
    return result.stdout.strip() or "0"


class Chat:
    """Small helper around a Playwright page for the chat UI."""

    def __init__(self, page):
        self.page = page
        self.tools = page.locator('select[title*="Podman"]')

    def send(self, text):
        """Type a message and press Send."""
        self.page.fill("textarea", text)
        self.page.click('button:has-text("Send")')

    def reply_has(self, text):
        """Wait until an assistant message contains the text."""
        self.page.wait_for_function(
            "t=>[...document.querySelectorAll('.msg.assistant')].some(e=>e.innerText.includes(t))",
            arg=text,
            timeout=20000,
        )

    def done_cards(self, at_least):
        """Wait until at least N tool cards are finished."""
        self.page.wait_for_function(
            f"document.querySelectorAll('.tool.done').length>={at_least}", timeout=15000
        )


def plain_chat(chat):
    """0) plain chat without tools."""
    chat.send("hello there")
    chat.reply_has("No tool needed")
    check("plain chat answered via the server-side agent loop", True)


def ask_mode_plot(chat):
    """1) ask mode: the card waits, approve, the image is served and rendered."""
    page = chat.page
    chat.tools.select_option("ask")
    chat.send("make a plot")
    page.wait_for_selector(".tool.pending")
    run_buttons = page.locator('button:has-text("Run in sandbox")').count()
    check("pending card shows code + buttons", run_buttons == 1)
    page.screenshot(path=f"{SHOTS}/s1_pending.png")
    page.click('button:has-text("Run in sandbox")')
    page.wait_for_selector(".tool.done img", timeout=20000)
    page.wait_for_selector(".msg.assistant .katex", timeout=10000)
    loaded = page.evaluate(
        "()=>{const i=document.querySelector('.tool.done img');"
        "return [i.complete,i.naturalWidth,i.naturalHeight]}"
    )
    check("plot image served & rendered", loaded[0] and loaded[1] == 320, str(loaded))
    check("stdout shown", "saved plot.png" in page.inner_text(".tool-out"))
    page.screenshot(path=f"{SHOTS}/s2_done.png")


def react_preview(chat):
    """2) auto mode: a React preview that really runs inside a sandboxed iframe."""
    page = chat.page
    chat.tools.select_option("auto")
    chat.send("build a react counter")
    page.wait_for_selector(".preview iframe", timeout=20000)
    frame = page.frame_locator(".preview iframe")
    frame.locator("#b").wait_for(timeout=10000)
    frame.locator("#b").click()
    frame.locator("#b").click()
    check(
        "react preview runs inside sandboxed iframe",
        "clicked 2" in frame.locator("#b").inner_text(),
    )
    sandbox = page.get_attribute(".preview iframe", "sandbox")
    check("iframe is sandboxed", sandbox == "allow-scripts")
    probe = page.evaluate("""()=>{const f=document.querySelector('.preview iframe');
        try{f.contentWindow.localStorage.getItem('x');return 'LEAK'}
        catch(e){return 'blocked:'+e.name}}""")
    check("preview cannot reach parent origin storage", probe.startswith("blocked"), probe)


def bash_tool(chat):
    """3) the bash tool runs and its output is shown."""
    chat.send("use the shell please")
    chat.page.wait_for_function(
        "[...document.querySelectorAll('.tool')].some("
        "e=>e.innerText.includes('bash') && e.innerText.includes('from-bash'))",
        timeout=20000,
    )
    check("bash tool ran, output shown", True)


def failing_program(chat):
    """4) a failing program: error card, and the model sees the failure."""
    page = chat.page
    chat.send("please break it")
    page.wait_for_selector(".tool.error", timeout=20000)
    chat.reply_has("ValueError")
    shows_boom = "boom" in page.inner_text(".tool.error .tool-out")
    check(
        "error card + model sees failure",
        shows_boom and page.locator(".tool.error .stderr").count() == 1,
    )


def approve_tier(chat):
    """5) APPROVE tier pauses even in auto mode: deny -> not executed, approve -> executed."""
    page = chat.page
    chat.send("allow a new domain")
    page.wait_for_selector(".tool.pending", timeout=15000)
    approve = page.locator('button:has-text("Approve")').count()
    always = page.locator('button:has-text("Always allow")').count()
    check("APPROVE-tier tool waits for a human even with tools=auto", approve == 1 and always == 0)
    page.click('button:has-text("Deny")')
    page.wait_for_selector(".tool.denied")
    chat.reply_has("won't run it")
    allow_file = os.path.join(HOME, "plugins", "sandbox-egress", "allow.txt")
    check("denied domain was NOT added", "huggingface.co" not in open(allow_file).read())
    chat.send("allow a new domain again")
    page.wait_for_selector(".tool.pending", timeout=15000)
    page.click('button:has-text("Approve")')
    chat.done_cards(4)
    check("approved domain was added to the allowlist", "huggingface.co" in open(allow_file).read())


def always_allow(chat):
    """6) 'Always allow' in ask mode: the second call needs no click."""
    page = chat.page
    chat.tools.select_option("ask")
    chat.send("use the shell please")
    page.wait_for_selector(".tool.pending")
    check(
        "approval card offers 'Allow all code-exec' for the bash tool's plugin",
        page.locator('button:has-text("Allow all code-exec")').count() == 1,
    )
    page.screenshot(path=os.path.join(SHOTS, "allow-all-plugin.png"))
    page.click('button:has-text("Always allow")')
    chat.done_cards(5)
    chat.send("use the shell please")
    chat.done_cards(6)
    check(
        "Always allow: second bash call needed no click", page.locator(".tool.pending").count() == 0
    )


def stop_long_run(chat):
    """7) stop a long-running program: the card is cancelled and the process is gone."""
    page = chat.page
    chat.tools.select_option("auto")
    chat.send("sleep please")
    page.wait_for_selector(".tool.running", timeout=10000)
    page.wait_for_function(
        "(e=>e&&e.innerText.includes('started'))(document.querySelector('.tool.running .tool-out'))"
    )
    before = count_processes("[m]ain.py")
    check(
        "Copy stays on finished answers while a tool runs, Regenerate waits",
        page.locator('.msg.assistant button:has-text("Copy")').count() >= 1
        and page.locator('button:has-text("Regenerate")').count() == 0,
    )
    page.click('button:has-text("Stop")')
    page.wait_for_selector(".tool.cancelled", timeout=10000)
    page.wait_for_timeout(1500)
    after = count_processes("[m]ain.py")
    check(
        "Stop cancels the card and kills the process",
        int(before) >= 1 and after == "0",
        f"before={before} after={after}",
    )
    page.screenshot(path=f"{SHOTS}/s4_all.png")


def reload_page(chat):
    """8) reload: the history comes back from the server log."""
    page = chat.page
    page.reload()
    page.wait_for_selector(".tool.done img", timeout=15000)
    page.wait_for_function("document.querySelector('.tool.done img').complete")
    width = page.evaluate("document.querySelector('.tool.done img').naturalWidth")
    check("after reload: cards + image intact", page.locator(".tool").count() >= 8 and width == 320)
    check("no pending/running leftovers", page.locator(".tool.pending, .tool.running").count() == 0)
    check("session listed in sidebar", page.locator("aside .item").count() >= 1)


def regenerate(chat):
    """9) Regenerate forks the chat."""
    page = chat.page
    before = page.locator("aside .item").count()
    chat.send("thanks, nothing else")
    chat.reply_has("No tool needed")
    page.click('button:has-text("Regenerate")')
    page.wait_for_function(
        f"document.querySelectorAll('aside .item').length>{before}", timeout=15000
    )
    forks = page.locator('aside .item .title:has-text("⑂")').count()
    check("Regenerate created a fork (new session in sidebar)", forks >= 1)


def stale_session(browser):
    """A remembered session id the kernel does not have (harness-data cleared) shows no error."""
    page = browser.new_page()
    bad = []
    page.on("response", lambda r: bad.append(f"{r.status} {r.url}") if r.status >= 400 else None)
    page.add_init_script("localStorage.setItem('chatui.active.v1', JSON.stringify('gone123'))")
    page.goto(f"http://localhost:{PORT}/")
    page.wait_for_selector("select.pick option", state="attached")
    page.wait_for_timeout(800)
    check(
        "stale remembered session: no 'No such session'",
        "No such session" not in page.inner_text("body"),
    )
    check("stale remembered session: no failed requests", not bad, str(bad[:3]))
    page.close()


def new_chat(chat):
    """New chat creates a session right away, selects it, and it stays selected."""
    page = chat.page
    before = page.locator("aside .item").count()
    page.click('button:has-text("New chat")')
    page.wait_for_function(
        f"document.querySelectorAll('aside .item').length>{before}", timeout=5000
    )
    page.wait_for_timeout(500)
    active = page.locator("aside .item.active")
    check(
        "New chat adds a session to the sidebar",
        page.locator("aside .item").count() == before + 1,
    )
    check("New chat selects it (and it stays selected)", "New chat" in active.inner_text())
    check("New chat starts empty", page.locator(".msg").count() == 0)
    chat.send("hello there")
    chat.reply_has("No tool needed")
    check(
        "a message in the new chat stays in it",
        "hello there" in page.locator("aside .item.active").inner_text()
        and page.locator(".msg.user").count() == 1,
    )


def main():
    """Run all scenarios in one browser session and exit non-zero when anything failed."""
    with sync_playwright() as playwright:
        options = {"executable_path": os.environ["CHROME"]} if os.environ.get("CHROME") else {}
        browser = playwright.chromium.launch(**options, headless=True, args=["--no-sandbox"])
        stale_session(browser)
        page = browser.new_page(viewport={"width": 1100, "height": 900})
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on(
            "response",
            lambda r: errors.append(f"{r.status} {r.url}") if r.status >= 400 else None,
        )
        page.goto(f"http://localhost:{PORT}/")
        page.wait_for_selector("select.pick option", state="attached")
        page.wait_for_function(
            "(()=>{const s=document.querySelector('select[title*=\"Podman\"]');"
            "return s&&!s.disabled})()"
        )
        chat = Chat(page)
        for scenario in (
            plain_chat,
            ask_mode_plot,
            react_preview,
            bash_tool,
            failing_program,
            approve_tier,
            always_allow,
            stop_long_run,
            reload_page,
            regenerate,
            new_chat,
        ):
            only = os.environ.get("E2E_ONLY")
            if only and scenario.__name__ not in only.split(","):
                continue
            scenario(chat)
        real_errors = [e for e in errors if "favicon" not in e]
        check("no page errors / failed requests", not real_errors, str(errors[:3]))
        browser.close()
    raise SystemExit(1 if fails else 0)


if __name__ == "__main__":
    main()
