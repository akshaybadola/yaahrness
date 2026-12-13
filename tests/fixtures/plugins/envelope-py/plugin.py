#!/usr/bin/env python3
"""Fixture: envelope hooks of a process plugin (docs/PLUGIN_PROTOCOL.md `envelope.*`).

`envp_go` is APPROVE tier; a mandate rule `{"envelope": {"max": N}}` covers calls with `n <= N`.
The pin returns a fixed value the checker can read back as `ctx.pinned`.

Example:
    kernel -> plugin {"id":3,"method":"envelope.check","params":{"tool":"envp_go","envelope":{"max":5},"args":{"n":4},"ctx":{...}}}
    plugin -> kernel {"id":3,"result":{"ok":true}}
"""

import json
import sys


def reply(i, result=None, error=None):
    """Answer one request."""
    m = {"jsonrpc": "2.0", "id": i}
    m.update({"error": {"code": -1, "message": error}} if error else {"result": result})
    sys.stdout.write(json.dumps(m) + "\n")
    sys.stdout.flush()


for line in sys.stdin:
    msg = json.loads(line)
    method, p, i = msg.get("method"), msg.get("params") or {}, msg.get("id")
    if method == "initialize":
        reply(
            i,
            {
                "tools": [
                    {
                        "name": "envp_go",
                        "tier": "APPROVE",
                        "description": "go",
                        "parameters": {"type": "object", "properties": {"n": {"type": "integer"}}},
                        "envelope": {"check": True, "pin": True, "validate": True},
                    }
                ]
            },
        )
    elif method == "tool.call":
        reply(i, {"content": "went %s" % p["args"].get("n")})
    elif method == "envelope.validate":
        reply(
            i,
            (
                "max must be a number"
                if not isinstance((p["envelope"] or {}).get("max"), (int, float))
                else None
            ),
        )
    elif method == "envelope.pin":
        reply(i, {"pinned": True})
    elif method == "envelope.check":
        ok = p["args"].get("n", 0) <= p["envelope"]["max"] and (p["ctx"] or {}).get("pinned") == {
            "pinned": True
        }
        reply(i, {"ok": True} if ok else {"ok": False, "reason": "n above max"})
    elif method == "shutdown":
        break
    elif i is not None:
        reply(i, None)
