"""JSON-lines protocol helper for harness process plugins (protocol 1, see docs/PLUGIN_PROTOCOL.md).

Tool calls run on worker threads so a tool can call back into the kernel (log.append, llm.complete)
while the kernel waits for the tool's result.

Example:
    def init(params):
        return {"tools": [...], "userEvents": ["discovery.decision"]}

    def tool(name, args, ctx):
        ctx.progress("working")
        ctx.kernel.call("log.append", {"session": ctx.session, "kind": "discovery.x", "payload": {}})
        return {"content": "done"}

    Plugin(init, tool).serve()
"""

import json
import sys
import threading


class KernelError(Exception):
    """An error answer from the kernel to one of our requests.

    Example: raise KernelError("no such session")
    """


class Cancelled(Exception):
    """Raised by ToolContext.check() after the kernel sent tool.cancel for the call.

    Example: ctx.check()  # raises Cancelled when the user pressed stop
    """


class Kernel:
    """Requests from the plugin to the kernel.

    Example: Kernel(write).call("log.readAll", {"session": "abc"})
    """

    def __init__(self, write):
        """Use `write(message)` to send lines; answers arrive through `resolve`."""
        self._write = write
        self._lock = threading.Lock()
        self._next = 1_000_000
        self._pending = {}

    def call(self, method, params, timeout=600):
        """Send a request and block until the kernel answers. Raises KernelError on an error answer.

        Example: kernel.call("llm.complete", {"session": s, "messages": msgs})
        """
        with self._lock:
            self._next += 1
            rid = self._next
        box = {"done": threading.Event()}
        self._pending[rid] = box
        self._write({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        if not box["done"].wait(timeout):
            self._pending.pop(rid, None)
            raise KernelError(f"{method}: no answer after {timeout}s")
        if "error" in box:
            raise KernelError(box["error"].get("message", "kernel error"))
        return box.get("result")

    def notify(self, method, params):
        """Send a notification (no answer).

        Example: kernel.notify("log", {"message": "hello"})
        """
        self._write({"jsonrpc": "2.0", "method": method, "params": params})

    def resolve(self, message):
        """Deliver an answer line; returns False when it was not ours.

        Example: kernel.resolve({"id": 1000001, "result": {}})
        """
        box = self._pending.pop(message.get("id"), None)
        if box is None:
            return False
        for key in ("result", "error"):
            if key in message:
                box[key] = message[key]
        box["done"].set()
        return True


class ToolContext:
    """What a tool implementation gets besides its arguments.

    Example: ctx.progress("3/10 judged"); ctx.check()
    """

    def __init__(self, kernel, session, call_id):
        """Bind the context to one tool call."""
        self.kernel = kernel
        self.session = session
        self.call_id = call_id
        self.cancelled = threading.Event()

    def progress(self, text):
        """Show a live line in the tool card (not logged).

        Example: ctx.progress("fetching citations")
        """
        self.kernel.notify(
            "tool.progress",
            {"session": self.session, "call_id": self.call_id, "stream": "stdout", "text": text},
        )

    def check(self):
        """Raise Cancelled when the user stopped this call.

        Example: for p in papers: ctx.check(); judge(p)
        """
        if self.cancelled.is_set():
            raise Cancelled()


class Plugin:
    """The stdin/stdout loop: initialize, tool.call (threaded), tool.cancel, event, shutdown.

    Example: Plugin(init=lambda p: {"tools": []}, tool=lambda n, a, c: "ok").serve()
    """

    def __init__(self, init, tool, on_event=None):
        """`init(params) -> dict`, `tool(name, args, ctx) -> str | dict`, `on_event(event)`."""
        self._init = init
        self._tool = tool
        self._on_event = on_event
        self._out = threading.Lock()
        self.kernel = Kernel(self._send)
        self._calls = {}

    def _send(self, message):
        """Write one JSON line (thread-safe)."""
        with self._out:
            sys.stdout.write(json.dumps(message) + "\n")
            sys.stdout.flush()

    def _run_tool(self, message):
        """Run one tool call on a worker thread and send its result."""
        params = message.get("params", {})
        ctx = ToolContext(self.kernel, params.get("session"), params.get("call_id"))
        self._calls[ctx.call_id] = ctx
        try:
            result = self._tool(params.get("tool"), params.get("args") or {}, ctx)
            if isinstance(result, str):
                result = {"content": result}
        except Cancelled:
            result = {"content": "Cancelled.", "aborted": True}
        except Exception as e:  # a tool bug becomes an error result, not a dead plugin
            result = {"content": f"{type(e).__name__}: {e}", "isError": True}
        finally:
            self._calls.pop(ctx.call_id, None)
        self._send({"jsonrpc": "2.0", "id": message["id"], "result": result})

    def serve(self):
        """Process lines until shutdown or end of input."""
        for line in sys.stdin:
            if not line.strip():
                continue
            message = json.loads(line)
            method = message.get("method")
            if method is None:
                self.kernel.resolve(message)
            elif method == "initialize":
                self._send(
                    {"jsonrpc": "2.0", "id": message["id"], "result": self._init(message["params"])}
                )
            elif method == "tool.call":
                threading.Thread(target=self._run_tool, args=(message,), daemon=True).start()
            elif method == "tool.cancel":
                ctx = self._calls.get(message["params"].get("call_id"))
                if ctx:
                    ctx.cancelled.set()
            elif method == "event" and self._on_event:
                self._on_event(message["params"]["event"])
            elif method == "shutdown":
                return
