# slots

Limits on concurrent things of a kind, such as running sandboxes (docs/MULTIUSER.md). A sandbox
backend asks for a slot before it starts a container and gives it back when the container stops;
with no limit set nothing changes. Behind the multi-user gateway (phase 3) the same service will
enforce the per-user limit and a cap for the whole machine.

## Interfaces

| what | details |
|---|---|
| **services** | provides `slots` (`SlotsService` in `sdk/services.ts`): `acquire(kind, holder, {label?})` → `{ok: true, lease}` or `{ok: false, busy: [{holder, label?}], limit, scope: 'user'}`; `release(lease)`; `list(kind?)` → `[{lease, kind, holder, label?, since}]`. A holder that already holds a slot of the kind gets the same lease back (label updated). Leases are kept in memory |
| **used by** | sandbox-podman (`acquire('sandbox', session, {label: chat title})` before `podman run`; released whenever the container stops) |

## Configuration

`plugins.config.slots`, shown under Settings → Config → Sandbox (Limits and timeouts):

| key | default | |
|---|---|---|
| `limits.sandbox` | none | running sandbox containers at once (applies live; containers running already keep their slots) |

```yaml
plugins:
  config:
    slots: { limits: { sandbox: 1 } }
```

On by default (it does nothing until a limit is set).
