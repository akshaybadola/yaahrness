"""Test fixture: a process plugin that returns its own environment and pid, so a test can check
that the kernel does not leak secrets (API keys) into plugin processes and that the plugin dies
with the kernel.

Example:
    kernel -> {"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}
    plugin -> {"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"env_dump", ...}]}}
    kernel -> {"jsonrpc":"2.0","id":2,"method":"tool.call","params":{"tool":"env_dump", ...}}
    plugin -> {"jsonrpc":"2.0","id":2,"result":{"content":"{\\"env\\": [...], \\"pid\\": 123}"}}
"""

import json
import os
import sys


def send(message):
    """Write one JSON line to the kernel.

    Example: send({"jsonrpc": "2.0", "id": 1, "result": {}})
    """
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


def main():
    """Answer initialize and tool.call until the kernel sends shutdown (or closes stdin)."""
    for line in sys.stdin:
        message = json.loads(line)
        method = message.get("method")
        if method == "initialize":
            tool = {
                "name": "env_dump",
                "description": "d",
                "tier": "READ",
                "parameters": {"type": "object", "properties": {}},
            }
            send({"jsonrpc": "2.0", "id": message["id"], "result": {"tools": [tool]}})
        elif method == "tool.call":
            content = json.dumps({"env": sorted(os.environ), "pid": os.getpid()})
            send({"jsonrpc": "2.0", "id": message["id"], "result": {"content": content}})
        elif method == "shutdown":
            break


if __name__ == "__main__":
    main()
