"""Browser check of the Configuration editor (run by tests/e2e/config-ui.sh).

Typed settings from a manifest, validation errors, enable/disable, the env tab, and the restart
button applying everything.

Example:
    bash tests/e2e/config-ui.sh
"""

import json
import re
import os
import sys
import urllib.request

from playwright.sync_api import sync_playwright

PORT = os.environ.get("UI_PORT", "4183")
ROOT = os.environ["CONFIG_ROOT"]
SHOTS = os.environ.get("SHOTS", "/tmp")
BASE = f"http://127.0.0.1:{PORT}"
failed = []


def check(name, ok, detail=""):
    """Print PASS/FAIL and remember failures.

    Example: check("saved", True)
    """
    print(("PASS " if ok else "FAIL ") + name, detail if not ok else "")
    if not ok:
        failed.append(name)


def get(path):
    """GET a JSON API route with the API token (every route needs it).

    Example: get("/api/hello")
    """
    with open(os.environ["API_TOKEN_FILE"]) as f:
        token = f.read().strip()
    req = urllib.request.Request(BASE + path, headers={"x-harness-token": token})
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read())


def config_file():
    """The harness.config.json the editor writes.

    Example: config_file()["plugins"]["enabled"]
    """
    with open(os.path.join(ROOT, "harness.config.json")) as f:
        return json.load(f)


def main():
    """Drive the editor."""
    with sync_playwright() as p:
        browser = p.chromium.launch(args=["--no-sandbox"])
        page = browser.new_page(viewport={"width": 1200, "height": 900})
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(os.environ["LOGIN_URL"])
        page.click('button:has-text("Settings")')
        check(
            "Settings has exactly the Config and Plugins tabs",
            page.locator(".tabs button").all_inner_texts() == ["Config", "Plugins"],
            str(page.locator(".tabs button").all_inner_texts()),
        )
        check(
            "no separate Configuration button",
            page.locator('aside button:has-text("Configuration")').count() == 0,
        )
        page.click('.tabs button:has-text("Plugins")')
        page.wait_for_selector(".pcard")
        check("plugins listed", page.locator(".pcard").count() >= 5)

        card = page.locator(".pcard", has_text="settings-demo")
        card.locator(".pname").click()
        card.locator(".field", has_text="count").locator("input").fill("99")
        card.locator('button:has-text("Save")').click()
        card.locator(".field-err").first.wait_for()
        check(
            "server validation shown on the field",
            "≤ 10" in card.locator(".field", has_text="count").inner_text(),
        )
        card.locator(".field", has_text="count").locator("input").fill("4")
        card.locator(".field", has_text="mode").locator("select").select_option("b")
        tags = card.locator(".field", has_text="tags").locator("input")
        tags.fill("x, y")
        tags.press("Enter")
        rules = card.locator(".field", has_text="rules")
        rules.locator('button:has-text("+ Add")').click()
        rules.locator(".field.inline", has_text="path").locator("input").fill("src/**")
        rules.locator(".field.inline", has_text="access").locator("select").select_option("r")
        card.locator(".field", has_text="limits.max").locator("input").fill("7")
        card.locator('button:has-text("Save")').click()
        page.wait_for_selector(".status.warnbox")
        cfg = config_file()["plugins"]["config"]["settings-demo"]
        check(
            "typed values written, other keys kept",
            cfg
            == {
                "keep": "me",
                "count": 4,
                "mode": "b",
                "tags": ["x", "y"],
                "rules": [{"path": "src/**", "access": "r"}],
                "limits": {"max": 7},
            },
            json.dumps(cfg),
        )
        card.locator(".switch input").click()
        page.wait_for_function(
            "[...document.querySelectorAll('.pcard')].some(c => c.innerText.includes('settings-demo')"
            " && c.innerText.includes('restart to enable'))"
        )
        check("enabled list written", "settings-demo" in config_file()["plugins"]["enabled"])
        ui = page.locator(".pcard", has_text="ui-web")
        ui.locator(".switch input").click()
        ui.locator(".confirm").wait_for()
        check(
            "disabling ui-web asks for confirmation",
            "only the HTTP API" in ui.locator(".confirm").inner_text(),
        )
        ui.locator('.confirm button:has-text("Cancel")').click()
        check("cancel leaves ui-web enabled", "ui-web" in config_file()["plugins"]["enabled"])
        plain = page.locator(".pcard", has_text="user-kinds")
        check(
            "a plugin without settings has no editor",
            plain.locator(".pname").is_disabled() and "no settings" in plain.inner_text(),
        )
        al = page.locator(".pcard").filter(
            has=page.locator(".pname b", has_text=re.compile("^agent-loop$"))
        )
        check("dependencies shown", "needs llm ^1.0.0" in al.inner_text(), al.inner_text()[:200])
        al.locator(".switch input").click()
        al.locator(".confirm").wait_for()
        check(
            "enabling agent-loop offers llm",
            "also needs: llm" in al.locator(".confirm").inner_text(),
        )
        al.locator('.confirm button:has-text("Enable all")').click()
        page.wait_for_function(
            "[...document.querySelectorAll('.pcard')].some(c => c.innerText.includes('agent-loop')"
            " && c.innerText.includes('restart to enable'))"
        )
        en = config_file()["plugins"]["enabled"]
        check("Enable all wrote both", "agent-loop" in en and "llm" in en, str(en))

        page.click('.tabs button:has-text("Config")')
        nav = page.locator(".settings-nav button").all_inner_texts()
        check(
            "sections in order",
            nav[:4] == ["General", "Server", "Kernel", "Provider"] and "settings-demo" in nav,
            str(nav),
        )
        page.click('.settings-nav button:has-text("Provider")')
        check(
            "LLM browser settings shown",
            "Temperature" in page.locator(".settings-main").inner_text(),
        )
        page.click('.settings-nav button:has-text("Kernel")')
        lvl = page.locator(".field", has_text="HARNESS_LOG_LEVEL")
        check("HARNESS_LOG_LEVEL has help text", "terminal" in lvl.inner_text())
        check(
            "unset variable with a default shows 'default'",
            lvl.locator(".pbadge").inner_text() == "default",
            lvl.locator(".pbadge").inner_text(),
        )
        page.click('.settings-nav button:has-text("settings-demo")')
        g = page.locator("fieldset", has_text="Demo")
        g.locator(".field", has_text="DEMO_MODEL").locator("input").fill("model-from-ui")
        g.locator(".field", has_text="DEMO_API_KEY").locator("input").fill("sk-secret-123456")
        page.locator('.config button:has-text("Save")').last.click()
        page.wait_for_selector("text=Saved to the config file")
        page.wait_for_selector(".pbadge.ok:has-text('file')")
        key_ph = (
            g.locator(".field", has_text="DEMO_API_KEY")
            .locator("input")
            .get_attribute("placeholder")
        )
        check("secret masked after save", "••••3456" in (key_ph or ""), str(key_ph))
        page.screenshot(path=f"{SHOTS}/config_env.png")

        page.click('button:has-text("Restart now")')
        page.wait_for_load_state("load")
        page.wait_for_timeout(1500)
        state = get("/api/settings-demo/state")
        check("restart applied config", state["config"].get("count") == 4, json.dumps(state))
        check("restart applied env", state["model"] == "model-from-ui", json.dumps(state))
        plugins = {p["id"]: p["status"] for p in get("/api/hello")["plugins"]}
        check(
            "settings-demo loaded after restart",
            plugins.get("settings-demo") == "loaded",
            str(plugins),
        )
        page.click('button:has-text("Settings")')
        page.click('.tabs button:has-text("Plugins")')
        page.wait_for_selector(".pcard")
        check("no restart pending after restart", page.locator(".status.warnbox").count() == 0)
        card = page.locator(".pcard", has_text="settings-demo")
        card.locator(".pname").click()
        check(
            "form shows the saved value",
            card.locator(".field", has_text="limits.max").locator("input").input_value() == "7",
        )
        card.locator('button:has-text("Edit as JSON")').click()
        text = card.locator("textarea.mono").last.input_value()
        shown = json.loads(text)
        check(
            "Edit as JSON starts from the config in effect",
            shown.get("count") == 4 and shown.get("mode") == "b" and shown.get("keep") == "me",
            text[:200],
        )
        before = config_file()["plugins"]["config"]["settings-demo"]
        card.locator('button:has-text("Save")').click()
        page.wait_for_selector("text=/^Saved/")
        check(
            "saving the unchanged JSON pins no defaults",
            config_file()["plugins"]["config"]["settings-demo"] == before,
            json.dumps(config_file()["plugins"]["config"]["settings-demo"]),
        )
        check("no page errors", not errors, str(errors[:3]))
        page.screenshot(path=f"{SHOTS}/config_after.png")
        browser.close()
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
