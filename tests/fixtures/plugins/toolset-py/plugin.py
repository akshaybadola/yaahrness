#!/usr/bin/env python3
"""Fixture: toolsets, toolset-tagged context blocks and a playbook of a process plugin.

Example:
    kernel -> plugin {"id":1,"method":"initialize","params":{...}}
    plugin -> kernel {"id":1,"result":{"tools":[{"name":"tsp_find","toolset":"find",...}],"context":[...]}}
"""

import json
import sys


def reply(i, result=None, error=None):
    """Answer one request."""
    m = {"jsonrpc": "2.0", "id": i}
    m.update({"error": {"code": -1, "message": error}} if error else {"result": result})
    sys.stdout.write(json.dumps(m) + "\n")
    sys.stdout.flush()


def tool(name, toolset):
    """One READ tool in a toolset."""
    t = {
        "name": name,
        "tier": "READ",
        "description": name,
        "parameters": {"type": "object", "properties": {}},
    }
    if toolset:
        t["toolset"] = toolset
    return t


for line in sys.stdin:
    msg = json.loads(line)
    method, p, i = msg.get("method"), msg.get("params") or {}, msg.get("id")
    if method == "initialize":
        reply(
            i,
            {
                "tools": [
                    tool("tsp_base", "base"),
                    tool("tsp_find", "find"),
                    tool("tsp_deep", "deep"),
                    tool("tsp_loose", None),
                ],
                "context": [
                    {"id": "tsp-intro", "text": "TSP-INTRO"},
                    {"id": "tsp-find", "text": "TSP-FIND-HELP", "toolset": "find"},
                    {"id": "tsp-deep", "text": "TSP-DEEP-HELP", "toolset": "deep"},
                    {"id": "tsp-howto", "text": "TSP-HOWTO-PLAYBOOK", "playbook": "howto"},
                ],
            },
        )
    elif method == "tool.call":
        reply(i, {"content": "ran " + p["tool"]})
    elif method == "shutdown":
        break
    elif i is not None:
        reply(i, None)
