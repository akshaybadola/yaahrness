"""Test fixture: report what a (confined) process plugin can see, read, write and connect to.

Example:
    probe_path {"path": "/home/alice/.ssh"}   -> {"exists": false, "read": false, "write": false}
    probe_tcp  {"host": "127.0.0.1", "port": 8787} -> {"ok": false, "error": "..."}
    probe_blob {"text": "hi", "chunked": true}     -> {"blob": "<sha256>"}
"""

import json
import os
import socket

from harness_plugin import Plugin

p = Plugin()
OBJ = {"type": "object", "properties": {}}


@p.tool("probe_path", "Can this path be seen, read, written?", OBJ)
def probe_path(args, ctx):
    """Report exists/read/write for args.path (write: try to create a file inside a folder)."""
    path = args["path"]
    out = {"exists": os.path.exists(path), "read": False, "write": False}
    try:
        if os.path.isdir(path):
            os.listdir(path)
        else:
            with open(path, "rb") as f:
                f.read(1)
        out["read"] = True
    except OSError as e:
        out["readError"] = str(e)
    if args.get("write"):
        try:
            target = os.path.join(path, ".probe-write") if os.path.isdir(path) else path
            with open(target, "w") as f:
                f.write("x")
            out["write"] = True
        except OSError as e:
            out["writeError"] = str(e)
    return json.dumps(out)


@p.tool("probe_tcp", "Open a TCP connection", OBJ)
def probe_tcp(args, ctx):
    """Try to connect to args.host:args.port within one second."""
    try:
        socket.create_connection((args["host"], int(args["port"])), timeout=1).close()
        return json.dumps({"ok": True})
    except OSError as e:
        return json.dumps({"ok": False, "error": str(e)})


@p.tool("probe_env", "HOME, pid and data dir as the plugin sees them", OBJ)
def probe_env(args, ctx):
    """Return what the plugin knows about its own environment."""
    return json.dumps({"home": os.environ.get("HOME"), "pid": os.getpid(), "dataDir": p.data_dir})


@p.tool("probe_blob", "Store bytes as a blob", OBJ)
def probe_blob(args, ctx):
    """Store args.text (or args.size bytes) with put_blob, optionally in small chunks."""
    data = args["text"].encode() if "text" in args else os.urandom(int(args["size"]))
    chunk = 7 if args.get("chunked") else None
    return json.dumps({"blob": p.put_blob(data, chunk_size=chunk), "size": len(data)})


p.run()
