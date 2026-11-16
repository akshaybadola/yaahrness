#!/usr/bin/env python3
"""Example out-of-process plugin. Protocol: docs/PLUGIN_PROTOCOL.md (JSON lines over stdio, stdlib only)."""
import json, sys, threading, time

out_lock = threading.Lock()
pending = {}            # request id -> [Event, response]
cancelled = set()       # call_ids the kernel asked us to cancel
_next = [1]

def send(obj):
    with out_lock:
        sys.stdout.write(json.dumps(obj) + "\n"); sys.stdout.flush()

def call(method, params=None, timeout=15):
    """Plugin -> kernel request (e.g. log.append, log.read)."""
    rid = _next[0]; _next[0] += 1
    ev = threading.Event(); pending[rid] = [ev, None]
    send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params or {}})
    if not ev.wait(timeout): raise TimeoutError(method)
    resp = pending.pop(rid)[1]
    if "error" in resp: raise RuntimeError(resp["error"]["message"])
    return resp.get("result")

TOOLS = [
    {"name": "py_echo", "tier": "READ", "description": "Echo text back (example plugin written in Python).",
     "parameters": {"type": "object", "required": ["text"], "properties": {"text": {"type": "string"}}}},
    {"name": "py_stats", "tier": "READ", "description": "Count the events of each kind in this session's log.",
     "parameters": {"type": "object", "properties": {}}},
    {"name": "py_slow", "tier": "ACT", "description": "Count to N slowly, streaming progress; stops when cancelled.",
     "parameters": {"type": "object", "properties": {"n": {"type": "integer"}}}},
]

def run_tool(name, args, session, call_id):
    if name == "py_echo":
        return {"content": args["text"]}
    if name == "py_stats":
        counts = {}
        for e in call("log.readAll", {"session": session}):
            counts[e["kind"]] = counts.get(e["kind"], 0) + 1
        return {"content": json.dumps(counts, sort_keys=True), "data": counts}
    if name == "py_slow":
        for i in range(int(args.get("n", 5))):
            if call_id in cancelled:
                return {"content": "cancelled", "aborted": True}
            send({"jsonrpc": "2.0", "method": "tool.progress", "params": {"session": session, "call_id": call_id, "stream": "stdout", "text": f"{i + 1}\n"}})
            time.sleep(0.2)
        return {"content": "counted"}
    raise ValueError("unknown tool " + name)

def handle(msg):
    m, p, rid = msg.get("method"), msg.get("params") or {}, msg.get("id")
    try:
        if m == "initialize":
            result = {"tools": TOOLS, "subscribe": ["inject"], "context": [{"id": "echo-py", "requiresTools": True, "text": "The py_echo, py_stats and py_slow tools come from a Python plugin."}]}
        elif m == "tool.call":
            result = run_tool(p["tool"], p["args"], p["session"], p["call_id"])
        elif m == "tool.cancel":
            cancelled.add(p["call_id"]); return
        elif m == "event":
            e = p["event"]  # react to a watchdog-style inject by leaving a note in the log
            call("log.append", {"session": e["session"], "kind": "note", "payload": {"text": f"echo-py saw inject seq {e['seq']}"}})
            return
        elif m == "shutdown":
            sys.exit(0)
        else:
            raise ValueError("unknown method " + str(m))
        if rid is not None: send({"jsonrpc": "2.0", "id": rid, "result": result})
    except Exception as ex:
        if rid is not None: send({"jsonrpc": "2.0", "id": rid, "error": {"message": str(ex)}})

for line in sys.stdin:
    line = line.strip()
    if not line: continue
    msg = json.loads(line)
    if "method" in msg:   # kernel -> plugin request/notification: handle in a thread so tools can call back into the kernel
        threading.Thread(target=handle, args=(msg,), daemon=True).start()
    elif "id" in msg and msg["id"] in pending:   # response to one of our requests
        pending[msg["id"]][1] = msg; pending[msg["id"]][0].set()
