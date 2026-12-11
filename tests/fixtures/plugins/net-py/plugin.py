"""Test fixture: environment, egress proxy and callback handles from a Python process plugin.

Example:
    dispatch net_env {}                       -> {"NET_PY_KEY": "k1", "OTHER": null, "proxy": true}
    dispatch net_get {"url": "http://127.0.0.1:PORT/"} -> "200 hello"
    dispatch net_direct {"url": "http://127.0.0.1:PORT/"} -> "failed: …" in its own network namespace
"""

import json
import os
import urllib.request

from harness_plugin import Plugin

p = Plugin()
ticks = []


@p.tool("net_env", "Report environment")
def net_env(args, ctx):
    """Which variables reached the process."""
    return json.dumps(
        {
            "NET_PY_KEY": os.environ.get("NET_PY_KEY"),
            "OTHER": os.environ.get("OTHER_SECRET"),
            "proxy": bool(os.environ.get("HTTPS_PROXY")),
        }
    )


@p.tool("net_get", "Fetch a URL", {"type": "object", "properties": {"url": {"type": "string"}}})
def net_get(args, ctx):
    """GET a URL through whatever proxy the environment names."""
    try:
        with urllib.request.urlopen(args["url"], timeout=5) as r:
            return f"{r.status} {r.read().decode()}"
    except Exception as e:  # noqa: BLE001
        return {"content": f"failed: {e}", "isError": True}


@p.tool(
    "net_direct",
    "Fetch a URL around the proxy",
    {"type": "object", "properties": {"url": {"type": "string"}}},
)
def net_direct(args, ctx):
    """GET a URL with the proxy variables ignored (a plugin that does not play by the rules)."""
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(args["url"], timeout=3) as r:
            return f"{r.status} {r.read().decode()}"
    except Exception as e:  # noqa: BLE001
        return {"content": f"failed: {e}", "isError": True}


@p.tool("net_tick", "Call the host-demo service with a callback")
def net_tick(args, ctx):
    """Hand a Python callable to a service; it is called back through a handle."""
    r = p.service("host-demo", "onTick", lambda word: ticks.append(word) or f"py got {word}")
    return json.dumps({"result": r, "ticks": ticks})


p.run()
