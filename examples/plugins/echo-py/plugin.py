#!/usr/bin/env python3
"""Example out-of-process plugin written in Python (stdlib only).

Protocol: docs/PLUGIN_PROTOCOL.md (JSON lines over stdio). The kernel starts this file, sends
`initialize`, and then forwards tool calls; the plugin may call back into the kernel (log.read,
log.append, ...) while a tool runs.

Example (what travels over stdin/stdout, one JSON object per line):

    kernel -> plugin  {"jsonrpc":"2.0","id":1,"method":"tool.call",
                       "params":{"tool":"py_echo","args":{"text":"hi"},"session":"s1","call_id":"c1"}}
    plugin -> kernel  {"jsonrpc":"2.0","id":1,"result":{"content":"hi"}}
"""

import json
import sys
import threading
import time

out_lock = threading.Lock()
pending = {}  # request id -> [Event, response]
cancelled = set()  # call_ids the kernel asked us to cancel
next_id = [1]  # mutable counter shared by threads

TOOLS = [
    {
        "name": "py_echo",
        "tier": "READ",
        "description": "Echo text back (example plugin written in Python).",
        "parameters": {
            "type": "object",
            "required": ["text"],
            "properties": {"text": {"type": "string"}},
        },
    },
    {
        "name": "py_stats",
        "tier": "READ",
        "description": "Count the events of each kind in this session's log.",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "name": "py_slow",
        "tier": "ACT",
        "description": "Count to N slowly, streaming progress; stops when cancelled.",
        "parameters": {"type": "object", "properties": {"n": {"type": "integer"}}},
    },
]


def send(message):
    """Write one JSON message to the kernel (thread safe).

    Example: send({"jsonrpc": "2.0", "method": "log", "params": {"message": "hello"}})
    """
    with out_lock:
        sys.stdout.write(json.dumps(message) + "\n")
        sys.stdout.flush()


def call(method, params=None, timeout=15):
    """Send a request to the kernel and wait for its answer.

    Example: call("log.readAll", {"session": "s1"})  # -> list of events
    Raises TimeoutError when the kernel does not answer, RuntimeError on an error response.
    """
    request_id = next_id[0]
    next_id[0] += 1
    event = threading.Event()
    pending[request_id] = [event, None]
    send({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params or {}})
    if not event.wait(timeout):
        raise TimeoutError(method)
    response = pending.pop(request_id)[1]
    if "error" in response:
        raise RuntimeError(response["error"]["message"])
    return response.get("result")


def run_tool(name, args, session, call_id):
    """Run one of our tools and return its result object.

    Example: run_tool("py_echo", {"text": "hi"}, "s1", "c1")  # -> {"content": "hi"}
    """
    if name == "py_echo":
        return {"content": args["text"]}
    if name == "py_stats":
        counts = {}
        for event in call("log.readAll", {"session": session}):
            counts[event["kind"]] = counts.get(event["kind"], 0) + 1
        return {"content": json.dumps(counts, sort_keys=True), "data": counts}
    if name == "py_slow":
        for i in range(int(args.get("n", 5))):
            if call_id in cancelled:
                return {"content": "cancelled", "aborted": True}
            progress = {
                "session": session,
                "call_id": call_id,
                "stream": "stdout",
                "text": f"{i + 1}\n",
            }
            send({"jsonrpc": "2.0", "method": "tool.progress", "params": progress})
            time.sleep(0.2)
        return {"content": "counted"}
    raise ValueError("unknown tool " + name)


def handle(message):
    """Handle one message from the kernel (runs in its own thread).

    Example: handle({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
    """
    method = message.get("method")
    params = message.get("params") or {}
    request_id = message.get("id")
    try:
        if method == "initialize":
            result = {
                "tools": TOOLS,
                "subscribe": ["inject"],
                "context": [
                    {
                        "id": "echo-py",
                        "requiresTools": True,
                        "text": "The py_echo, py_stats and py_slow tools come from a Python plugin.",
                    }
                ],
            }
        elif method == "tool.call":
            result = run_tool(params["tool"], params["args"], params["session"], params["call_id"])
        elif method == "tool.cancel":
            cancelled.add(params["call_id"])
            return
        elif method == "event":
            # react to a watchdog-style inject by leaving a note in the log
            event = params["event"]
            note = {"text": f"echo-py saw inject seq {event['seq']}"}
            call(
                "log.append",
                {"session": event["session"], "kind": "note", "payload": note},
            )
            return
        elif method == "shutdown":
            sys.exit(0)
        else:
            raise ValueError("unknown method " + str(method))
        if request_id is not None:
            send({"jsonrpc": "2.0", "id": request_id, "result": result})
    except Exception as error:  # report any failure to the kernel instead of dying
        if request_id is not None:
            send({"jsonrpc": "2.0", "id": request_id, "error": {"message": str(error)}})


def main():
    """Read JSON lines from stdin forever: requests go to threads, responses wake callers."""
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        message = json.loads(line)
        if "method" in message:
            # request or notification: use a thread so tools can call back into the kernel
            threading.Thread(target=handle, args=(message,), daemon=True).start()
        elif "id" in message and message["id"] in pending:
            # response to one of our own requests
            pending[message["id"]][1] = message
            pending[message["id"]][0].set()


if __name__ == "__main__":
    main()
