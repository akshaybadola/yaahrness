"""Test fixture: a process plugin whose tool `ask` calls back into the kernel (`llm.complete`) while
the kernel waits for the tool result, and which accepts UI events of kind `llm-proc.note`.

Example:
    kernel -> {"id":2,"method":"tool.call","params":{"tool":"ask","args":{"q":"hi"},"session":"s"}}
    plugin -> {"id":1,"method":"llm.complete","params":{"session":"s","messages":[...]}}
    kernel -> {"id":1,"result":{"content":"...","seq":5}}
    plugin -> {"id":2,"result":{"content":"..."}}
"""

import json
import sys
import threading

lock = threading.Lock()
pending = {}
next_id = [1000]


def send(message):
    """Write one JSON line to the kernel.

    Example: send({"jsonrpc": "2.0", "id": 1, "result": {}})
    """
    with lock:
        sys.stdout.write(json.dumps(message) + "\n")
        sys.stdout.flush()


def call(method, params):
    """Send a request to the kernel and block until its answer arrives.

    Example: call("llm.complete", {"session": "s", "messages": [...]})
    """
    with lock:
        next_id[0] += 1
        rid = next_id[0]
    box = {"event": threading.Event()}
    pending[rid] = box
    send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
    box["event"].wait(10)
    return box


def tool_call(message):
    """Answer one tool.call by asking the model through the kernel.

    Example: tool_call({"id": 2, "params": {"args": {"q": "hi"}, "session": "s"}})
    """
    params = message["params"]
    messages = [{"role": "user", "content": params["args"]["q"]}]
    box = call(
        "llm.complete", {"session": params["session"], "messages": messages, "purpose": "test"}
    )
    if "error" in box:
        result = {"content": "ERR " + box["error"]["message"], "isError": True}
    else:
        result = {"content": box["result"]["content"]}
    send({"jsonrpc": "2.0", "id": message["id"], "result": result})


def main():
    """Read kernel messages; run tool calls on threads so they can call back into the kernel."""
    for line in sys.stdin:
        message = json.loads(line)
        method = message.get("method")
        if method == "initialize":
            tool = {
                "name": "ask",
                "description": "ask the model",
                "tier": "READ",
                "parameters": {
                    "type": "object",
                    "properties": {"q": {"type": "string"}},
                    "required": ["q"],
                },
            }
            init = {"tools": [tool], "userEvents": [message["params"]["id"] + ".note"]}
            send({"jsonrpc": "2.0", "id": message["id"], "result": init})
        elif method == "tool.call":
            threading.Thread(target=tool_call, args=(message,), daemon=True).start()
        elif method == "shutdown":
            return
        elif method is None and message.get("id") in pending:
            box = pending.pop(message["id"])
            box.update({k: v for k, v in message.items() if k in ("result", "error")})
            box["event"].set()


main()
