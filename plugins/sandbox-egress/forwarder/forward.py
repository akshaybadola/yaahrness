#!/usr/bin/env python3
"""TCP -> unix socket bridge that runs INSIDE the sandbox container.

The sandbox has no network at all (--network=none). The only way out is a unix socket that the
kernel bind-mounts into the container (/run/egress/egress.sock) and that is served by the egress
proxy for exactly this session. Programs inside the sandbox expect a TCP proxy, so this script
listens on 127.0.0.1:3128 and copies bytes to that socket. HTTP_PROXY=http://127.0.0.1:3128.

Usage (started by the sandbox plugin with `podman exec -d`):
    python3 forward.py --listen 127.0.0.1:3128 --socket /run/egress/egress.sock
    python3 forward.py --listen 127.0.0.1:3128 --check      # exit 0 when the listener answers

Standard library only.
"""

import argparse
import socket
import sys
import threading


def parse_address(text):
    """Split "host:port" into a (host, port) tuple.

    Example: parse_address("127.0.0.1:3128") -> ("127.0.0.1", 3128)
    """
    host, _, port = text.rpartition(":")
    return host, int(port)


def pump(source, destination):
    """Copy bytes from one socket to the other until EOF, then half-close the destination."""
    try:
        while True:
            data = source.recv(65536)
            if not data:
                break
            destination.sendall(data)
    except OSError:
        pass
    finally:
        try:
            destination.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def handle(client, socket_path):
    """Bridge one accepted TCP connection to a fresh connection on the unix socket."""
    upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        upstream.connect(socket_path)
    except OSError:
        client.close()
        upstream.close()
        return
    reverse = threading.Thread(target=pump, args=(upstream, client), daemon=True)
    reverse.start()
    pump(client, upstream)
    reverse.join(timeout=5)
    client.close()
    upstream.close()


def serve(listen, socket_path):
    """Listen on a TCP address and bridge every connection (one thread each). Never returns."""
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind(listen)
    server.listen(64)
    while True:
        client, _ = server.accept()
        threading.Thread(target=handle, args=(client, socket_path), daemon=True).start()


def check(listen):
    """Return 0 if something accepts connections on the listen address, else 1."""
    try:
        socket.create_connection(listen, timeout=1).close()
        return 0
    except OSError:
        return 1


def main():
    """Command line entry point."""
    parser = argparse.ArgumentParser(description="TCP to unix socket bridge")
    parser.add_argument("--listen", default="127.0.0.1:3128")
    parser.add_argument("--socket", default="/run/egress/egress.sock")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    listen = parse_address(args.listen)
    if args.check:
        sys.exit(check(listen))
    serve(listen, args.socket)


if __name__ == "__main__":
    main()
