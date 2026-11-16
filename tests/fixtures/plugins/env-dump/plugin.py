import json, os, sys
def send(o): sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()
for line in sys.stdin:
    m = json.loads(line)
    if m.get("method") == "initialize":
        send({"jsonrpc": "2.0", "id": m["id"], "result": {"tools": [{"name": "env_dump", "description": "d", "tier": "READ", "parameters": {"type": "object", "properties": {}}}]}})
    elif m.get("method") == "tool.call":
        send({"jsonrpc": "2.0", "id": m["id"], "result": {"content": json.dumps({"env": sorted(os.environ), "pid": os.getpid()})}})
    elif m.get("method") == "shutdown":
        break
