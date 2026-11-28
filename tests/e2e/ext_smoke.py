"""Browser smoke test of the UI extension features: ask_user answer form (notify renderer with
foldKey grouping), editing tool arguments before approval, the sandbox-files diff in the tool card,
the context breakdown, a side-pane panel opened through the host API (scratchpad example) and
renaming chats inline. The discovery plugin has its own browser test in its repo.

Started by tests/e2e/run-ext.sh (vite preview + mock LLM + podman stub).

Example:
    bash tests/e2e/run-ext.sh        # PASS/FAIL lines, exit code 1 on any failure
"""

import json
import os
import urllib.request

from playwright.sync_api import sync_playwright

PORT = os.environ.get("UI_PORT", "4183")
SHOTS = os.environ.get("SHOTS", "/tmp")
BASE = f"http://localhost:{PORT}"
fails = []


def check(name, condition, detail=""):
    """Print PASS/FAIL for one assertion and remember failures.

    Example: check("form shown", n == 3)
    """
    print("PASS" if condition else "FAIL", name, detail)
    if not condition:
        fails.append(name)


def get(path):
    """GET a kernel API path and parse the JSON.

    Example: get("/api/hello")["token"]
    """
    with urllib.request.urlopen(BASE + path) as r:
        return json.loads(r.read())


def send(page, text):
    """Type a message into the composer and send it.

    Example: send(page, "askme")
    """
    box = page.locator(".composer textarea")
    box.fill(text)
    box.press("Enter")


def main():
    """Run the scenarios.

    Example: main()
    """
    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get("CHROME") or None)
        page = browser.new_page(viewport={"width": 1400, "height": 900})
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(BASE)
        page.wait_for_selector(".composer textarea")
        page.select_option(".composer select.pick >> nth=0", "ask")

        # ---- ask_user: multi-choice form, answer grouped onto the question
        send(page, "askme")
        page.wait_for_selector(".pq-card input[type=checkbox]", timeout=15000)
        check(
            "question shows 3 checkboxes",
            page.locator(".pq-card input[type=checkbox]").count() == 3,
        )
        check("no duplicate notify banner", page.locator(".banner-msg").count() == 0)
        page.locator(".pq-card label", has_text="ASAP").click()
        page.locator(".pq-card label", has_text="TOEFL").click()
        page.locator(".pq-card button", has_text="Answer").click()
        page.wait_for_selector(".pq-answer", timeout=10000)
        check("answer shown on the card", "ASAP, TOEFL" in page.inner_text(".pq-answer"))
        page.wait_for_selector("text=Done. Here is the result", timeout=15000)
        page.screenshot(path=f"{SHOTS}/ext-question.png")


        # ---- edit arguments, then the diff in the card
        send(page, "writefile")
        page.wait_for_selector(".tool.pending button:has-text('Edit')", timeout=15000)
        page.locator(".tool.pending button:has-text('Edit')").click()
        area = page.locator(".args-edit textarea")
        value = json.loads(area.input_value())
        value["content"] = "alpha\nBETA\ngamma\ndelta\n"
        area.fill(json.dumps(value, indent=2))
        page.locator(".args-edit button:has-text('Run edited')").click()
        page.wait_for_selector(".tool.done", timeout=15000)
        card = page.locator(".tool.done").last
        try:
            page.wait_for_selector(".tool.done .chip:has-text('edited')", timeout=5000)
            check("card marked edited", True)
        except Exception as e:  # noqa: BLE001
            check("card marked edited", False, str(e)[:200])
        page.wait_for_selector(".pdiff-file", timeout=10000)
        check("diff header", "notes.txt" in card.locator(".pdiff-head").inner_text())
        check("diff body has edited content", "BETA" in card.locator(".pdiff-body").inner_text())
        page.screenshot(path=f"{SHOTS}/ext-diff.png")

        # ---- context breakdown
        page.locator(".stats button.link", has_text="context").click()
        page.wait_for_selector(".stats button.link:has-text('system')", timeout=5000)
        check("context breakdown shown", "history" in page.inner_text(".stats"))

        # ---- side pane: the scratchpad example (ui.toolbar -> ui.panel -> composer.attach + meta)
        page.locator(".composer .bar button[title='Open the scratchpad']").click()
        page.wait_for_selector(".pane .scratch-text", timeout=5000)
        check("panel tab shown", "Scratchpad" in page.inner_text(".pane-tabs"))
        page.fill(".pane .scratch-text", "first note\nsecond note")
        page.locator(".pane .scratch-attach").click()
        box = page.locator(".composer textarea")
        page.wait_for_function(
            "() => document.querySelector('.composer textarea').value.includes('> first note')",
            timeout=3000,
        )
        check("attached text in composer", "> second note" in box.input_value())
        check("meta chip shown", page.locator(".meta-chips .chip").count() == 1)
        box.press("Enter")
        page.wait_for_timeout(1500)
        sid = page.evaluate("() => JSON.parse(localStorage.getItem('chatui.active.v1'))")
        users = [e for e in get(f"/api/sessions/{sid}/events")["events"] if e["kind"] == "user"]
        check("attached text sent", "> first note" in users[-1]["payload"]["text"])
        check(
            "meta recorded on the user event",
            users[-1]["payload"].get("meta", [{}])[0].get("kind") == "scratchpad",
        )
        page.screenshot(path=f"{SHOTS}/ext-panel.png")
        page.locator(".pane .pane-fold").click()
        check("panel collapsed", page.locator(".pane.collapsed").count() == 1)
        check("rail shown", page.locator(".pane-rail:not(.hidden) button").count() >= 1)
        page.reload()
        page.wait_for_selector(".pane-rail:not(.hidden)", timeout=5000)
        check("collapse remembered", page.locator(".pane.collapsed").count() == 1)
        page.locator(".pane-rail button[title='Scratchpad']").click()
        page.wait_for_selector(".pane:not(.collapsed) .scratch-text", timeout=5000)
        check("rail reopens the tab", "Scratchpad" in page.inner_text(".pane-tab.active"))
        page.locator(".pane .pane-fold").click()

        # ---- non-image attachment: uploaded into the sandbox (container started with `true` first)
        import io, json as _json, zipfile

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("hello.txt", "hi")
        page.locator(".composer input[type=file]").set_input_files(
            files=[{"name": "proj.zip", "mimeType": "application/zip", "buffer": buf.getvalue()}]
        )
        page.wait_for_selector(".chip.upload.done", timeout=15000)
        check("upload chip shows path", "uploads/proj.zip" in page.inner_text(".chip.upload"))
        page.locator(".composer textarea").fill("unzip it")
        page.locator(".composer textarea").press("Enter")
        page.wait_for_timeout(1500)
        sid = page.evaluate("() => JSON.parse(localStorage.getItem('chatui.active.v1'))")
        users = [e for e in get(f"/api/sessions/{sid}/events")["events"] if e["kind"] == "user"]
        check(
            "upload noted in the message",
            "[uploaded to the sandbox: uploads/proj.zip" in users[-1]["payload"]["text"],
        )
        calls = [
            _json.loads(l)
            for l in open(os.path.join(os.environ["STUB_DIR"], "argv.log")).read().splitlines()
        ]
        execs = [c for c in calls if c and c[0] == "exec"]
        i_true = next((i for i, c in enumerate(execs) if c[-1] == "true"), -1)
        i_write = next(
            (i for i, c in enumerate(execs) if c[-1].endswith("uploads/proj.zip")), -1
        )
        check("container warmed before the write", 0 <= i_true < i_write)

        # ---- chat list folds to a rail
        page.locator("aside .side-fold").click()
        check("chat list folded", page.locator(".app.side-collapsed .side-rail").count() == 1)
        page.locator(".side-rail button[title='Show chats']").click()
        check("chat list back", page.locator(".app.side-collapsed").count() == 0)

        # ---- rename the chat inline: header title, then the sidebar ✎
        page.locator("header .chat-title").click()
        page.locator("header .title-input").fill("Renamed in header")
        page.locator("header .title-input").press("Enter")
        page.wait_for_selector(
            "aside .item.active .title:has-text('Renamed in header')", timeout=5000
        )
        check("renamed from the header", True)
        page.locator("aside .item.active .rename").click()
        page.locator("aside .item.active .title-input").fill("Renamed in sidebar")
        page.locator("aside .item.active .title-input").press("Enter")
        page.wait_for_selector("header .chat-title:has-text('Renamed in sidebar')", timeout=5000)
        check("renamed from the sidebar", True)
        page.locator("aside .item.active .rename").click()
        page.locator("aside .item.active .title-input").fill("discarded")
        page.locator("aside .item.active .title-input").press("Escape")
        check("escape cancels", "Renamed in sidebar" in page.inner_text("header"))

        # ---- an unknown panel is reported, not crashed on
        page.evaluate("""() => window.dispatchEvent(new CustomEvent('harness:ui.open',
                 {detail: {session: localStorage.getItem('chatui.active.v1')?.replaceAll('"',''),
                           panel: 'nope.panel'}}))""")
        page.wait_for_timeout(300)
        check("unknown panel reported", "nope.panel" in page.inner_text("body"))

        check("no page errors", not errors, "; ".join(errors))
        browser.close()


main()
if fails:
    raise SystemExit(1)
