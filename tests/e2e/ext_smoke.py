"""Browser smoke test of the UI extension features: ask_user answer form (notify renderer with
foldKey grouping), editing tool arguments before approval, the sandbox-files diff in the tool card,
the context breakdown and a side-pane panel opened through the host API.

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
        page.locator(".pane-tab button[title='Close']").click()
        check("panel closed", page.locator(".pane").count() == 0)

        # ---- discovery: search panel -> PDF panel -> text and area selections into the composer
        page.locator(".composer .bar button[title='Search your papers']").click()
        page.wait_for_selector(".pane .dsearch input.q", timeout=5000)
        page.fill(".pane .dsearch input.q", "probing")
        page.locator(".pane .dsearch button:has-text('Search')").click()
        page.wait_for_selector(".pane .dsearch .hit", timeout=10000)
        check("search hit shown", "Probing frozen encoders" in page.inner_text(".pane .dsearch"))
        page.locator(".pane .dsearch .hit button:has-text('PDF')").click()
        page.wait_for_selector(".pane .dpdf .textLayer span", timeout=15000)
        check("pdf rendered", page.locator(".pane .dpdf canvas").count() == 1)
        span = page.locator(".pane .dpdf .textLayer span").first
        box_ = span.bounding_box()
        page.mouse.move(box_["x"] + 1, box_["y"] + box_["height"] / 2)
        page.mouse.down()
        page.mouse.move(box_["x"] + box_["width"] - 1, box_["y"] + box_["height"] / 2, steps=5)
        page.mouse.up()
        page.wait_for_timeout(200)
        page.locator(".pane .dpdf button:has-text('Ask')").click()
        page.wait_for_function(
            "() => document.querySelector('.composer textarea').value.includes('pp1 p.1')",
            timeout=3000,
        )
        check(
            "text selection attached", "probing" in page.locator(".composer textarea").input_value()
        )
        page.locator(".pane .dpdf button:has-text('Area')").click()
        pg = page.locator(".pane .dpdf .page").first.bounding_box()
        page.mouse.move(pg["x"] + 50, pg["y"] + 80)
        page.mouse.down()
        page.mouse.move(pg["x"] + 400, pg["y"] + 200, steps=5)
        page.mouse.up()
        page.locator(".pane .dpdf button:has-text('Ask')").click()
        page.wait_for_selector(".composer .thumbs img", timeout=3000)
        check(
            "area selection attached as an image",
            page.locator(".composer .thumbs img").count() == 1,
        )
        check("two provenance chips", page.locator(".meta-chips .chip").count() == 2)
        page.screenshot(path=f"{SHOTS}/ext-pdf.png")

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
