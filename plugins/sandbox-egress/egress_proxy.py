#!/usr/bin/env python3
"""Whitelisting forward proxy (HTTP + HTTPS CONNECT), stdlib asyncio only.

The sandbox-egress plugin runs this on the host. Sandbox containers can reach nothing but this
proxy's port (nftables rules inside the container's network namespace, see firewall.js).

Usage:
  egress_proxy.py --listen 127.0.0.1 --port 3128 --whitelist allow.txt

Example:
  python3 egress_proxy.py --whitelist allow.txt -v &
  curl -x http://127.0.0.1:3128 https://pypi.org/simple/   # allowed
  curl -x http://127.0.0.1:3128 https://example.org/       # 403 Forbidden by egress policy

whitelist (one per line, '#' comments):
  pypi.org              exact host
  *.githubusercontent.com  subdomains only (not the apex)
  .github.com           github.com and any subdomain
  api.example.com:8443  host restricted to a port (default ports: 80, 443)

SIGHUP reloads the whitelist. Hosts that resolve to private, loopback or link-local addresses
(e.g. the 169.254.169.254 metadata service) are refused unless --allow-private is given.
"""

import argparse
import asyncio
import ipaddress
import logging
import signal
import socket
from urllib.parse import urlsplit

log = logging.getLogger("egress-proxy")

DEFAULT_PORTS = {80, 443}
HEADER_LIMIT = 64 * 1024
IDLE_TIMEOUT = 300
CONNECT_TIMEOUT = 10
HOP_HEADERS = {
    "connection",
    "proxy-connection",
    "keep-alive",
    "proxy-authorization",
    "proxy-authenticate",
    "te",
    "trailer",
    "upgrade",
}


class Whitelist:
    """Host allowlist read from a file: exact hosts, '.x' (apex + subdomains), '*.x' (subdomains)."""

    def __init__(self, path):
        self.path = path
        self.exact: dict[str, set[int] | None] = {}
        self.suffix: dict[str, set[int] | None] = {}
        self.wild: dict[str, set[int] | None] = {}
        self.load()

    def load(self):
        """(Re)read the file. Called at start-up and on SIGHUP."""
        exact, suffix, wild = {}, {}, {}
        with open(self.path) as f:
            for raw in f:
                line = raw.split("#", 1)[0].strip().lower()
                if not line:
                    continue
                host, _, port = line.partition(":")
                ports = {int(port)} if port else None
                if host.startswith("*."):
                    target, key = wild, host[2:]
                elif host.startswith("."):
                    target, key = suffix, host[1:]
                else:
                    target, key = exact, host
                if key in target and target[key] is not None and ports:
                    target[key] |= ports
                else:
                    target[key] = ports if key not in target else None
        self.exact, self.suffix, self.wild = exact, suffix, wild
        log.info(
            "whitelist loaded: %d exact, %d suffix, %d wildcard", len(exact), len(suffix), len(wild)
        )

    def allowed(self, host: str, port: int) -> bool:
        """True when host:port is allowlisted. Bare IPs are always refused."""
        host = host.lower().rstrip(".")
        # Refuse bare IPs: whitelist is by name, and IPs bypass it trivially.
        try:
            ipaddress.ip_address(host.strip("[]"))
            return False
        except ValueError:
            pass

        def ok(ports):
            return port in (ports if ports is not None else DEFAULT_PORTS)

        if host in self.exact and ok(self.exact[host]):
            return True
        parts = host.split(".")
        for i in range(len(parts)):
            key = ".".join(parts[i:])
            if key in self.suffix and ok(self.suffix[key]):
                return True
            if i > 0 and key in self.wild and ok(self.wild[key]):
                return True
        return False


async def pipe(reader, writer):
    """Copy bytes one way until EOF, an error or IDLE_TIMEOUT."""
    try:
        while True:
            data = await asyncio.wait_for(reader.read(65536), IDLE_TIMEOUT)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except (asyncio.TimeoutError, ConnectionError, OSError):
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def respond(writer, code, reason):
    """Send a small plain-text HTTP response and close."""
    body = f"{code} {reason}\n".encode()
    writer.write(
        f"HTTP/1.1 {code} {reason}\r\nContent-Type: text/plain\r\n"
        f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode() + body
    )
    try:
        await writer.drain()
    finally:
        writer.close()


def parse_hostport(s, default_port):
    """'host:port' or '[v6]:port' -> (host, port)."""
    if s.startswith("["):  # [v6]:port
        host, _, rest = s[1:].partition("]")
        port = rest.lstrip(":")
    else:
        host, _, port = s.rpartition(":") if s.count(":") == 1 else (s, "", "")
    return host, int(port) if port else default_port


_NAT64 = ipaddress.ip_network("64:ff9b::/96")


def is_public(addr):
    """Global address, also after unwrapping IPv6 forms that carry an IPv4 address
    (mapped, NAT64 64:ff9b::/96, 6to4, IPv4-compatible ::a.b.c.d): each must be global."""
    ip = ipaddress.ip_address(addr.split("%", 1)[0])
    if ip.version == 6:
        inner = ip.ipv4_mapped or ip.sixtofour
        if inner is None and ip in _NAT64:
            inner = ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)
        if inner is None and int(ip) >> 32 == 0 and int(ip) > 1:
            inner = ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)
        if inner is not None and not inner.is_global:
            return False
    return ip.is_global


async def resolve(host, port, allow_private):
    """Resolve host; drop non-global addresses unless allow_private. Returns a list of IPs."""
    infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    addrs = list(dict.fromkeys(info[4][0] for info in infos))
    if allow_private:
        return addrs
    return [a for a in addrs if is_public(a)]


async def open_any(addrs, port):
    """Connect to the first reachable address (resolved and validated already)."""
    error = OSError("no address")
    for addr in addrs:
        try:
            return await asyncio.wait_for(asyncio.open_connection(addr, port), CONNECT_TIMEOUT)
        except (OSError, asyncio.TimeoutError) as e:
            error = e
    raise error


class Proxy:
    """Connection handler: parse the request line, check the whitelist, tunnel or forward."""

    def __init__(self, wl: Whitelist, allow_private=False):
        self.wl = wl
        self.allow_private = allow_private

    async def handle(self, creader, cwriter):
        """Serve one client connection (one request; CONNECT becomes a tunnel)."""
        peer = cwriter.get_extra_info("peername")
        try:
            head = await asyncio.wait_for(creader.readuntil(b"\r\n\r\n"), CONNECT_TIMEOUT)
        except (
            asyncio.IncompleteReadError,
            asyncio.LimitOverrunError,
            asyncio.TimeoutError,
            ConnectionError,
        ):
            cwriter.close()
            return

        try:
            lines = head.decode("latin-1").split("\r\n")
            method, target, version = lines[0].split(" ", 2)
            headers = [l.split(":", 1) for l in lines[1:] if l]
        except ValueError:
            return await respond(cwriter, 400, "Bad Request")

        if method.upper() == "CONNECT":
            try:
                host, port = parse_hostport(target, 443)
            except ValueError:
                return await respond(cwriter, 400, "Bad Request")
        else:
            u = urlsplit(target)
            if u.scheme != "http" or not u.hostname:
                return await respond(cwriter, 400, "Absolute http:// URI required")
            host, port = u.hostname, u.port or 80

        if not self.wl.allowed(host, port):
            log.warning("DENY %s %s %s:%d", peer, method, host, port)
            return await respond(cwriter, 403, "Forbidden by egress policy")

        try:
            addrs = await resolve(host, port, self.allow_private)
        except OSError as e:
            log.info("FAIL %s %s:%d (%s)", method, host, port, e)
            return await respond(cwriter, 502, "Bad Gateway")
        if not addrs:
            log.warning("DENY %s %s %s:%d (private address)", peer, method, host, port)
            return await respond(cwriter, 403, "Forbidden: resolves to a private address")

        try:
            ureader, uwriter = await open_any(addrs, port)
        except (OSError, asyncio.TimeoutError) as e:
            log.info("FAIL %s %s:%d (%s)", method, host, port, e)
            return await respond(cwriter, 502, "Bad Gateway")

        log.info("ALLOW %s %s %s:%d", peer, method, host, port)

        if method.upper() == "CONNECT":
            cwriter.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            await cwriter.drain()
        else:
            # Rewrite absolute-form to origin-form, strip hop-by-hop headers,
            # force one request per connection (prevents host smuggling on
            # a reused keep-alive connection).
            path = u.path or "/"
            if u.query:
                path += "?" + u.query
            out = [f"{method} {path} {version}"]
            for k, v in headers:
                if k.strip().lower() not in HOP_HEADERS:
                    out.append(f"{k}:{v}")
            out.append("Connection: close")
            uwriter.write(("\r\n".join(out) + "\r\n\r\n").encode("latin-1"))
            await uwriter.drain()

        await asyncio.gather(pipe(creader, uwriter), pipe(ureader, cwriter))


async def main():
    """Parse arguments, load the whitelist and serve forever."""
    ap = argparse.ArgumentParser()
    ap.add_argument("--listen", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=3128)
    ap.add_argument("--whitelist", required=True)
    ap.add_argument("--allow-private", action="store_true", help="TESTS ONLY")
    ap.add_argument("-v", "--verbose", action="store_true")
    a = ap.parse_args()

    logging.basicConfig(
        level=logging.DEBUG if a.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
    )
    wl = Whitelist(a.whitelist)
    proxy = Proxy(wl, allow_private=a.allow_private)

    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGHUP, wl.load)

    server = await asyncio.start_server(proxy.handle, a.listen, a.port, limit=HEADER_LIMIT)
    log.info("listening on %s:%d", a.listen, a.port)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
