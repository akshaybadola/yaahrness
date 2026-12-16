# slots

Limits on concurrent things of a kind, such as running sandboxes (docs/MANAGED_MODE.md). A sandbox
backend asks for a slot before it starts a container and gives it back when the container stops;
with no limit set nothing changes. Behind the multi-user gateway the same service forwards every
call to the gateway, which enforces the user's limit and a cap for the whole machine.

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
| `gateway.socket`, `gateway.token` | none | hand-edit, written by the gateway's generated config: forward `acquire`/`release`/`list` as `POST /slots/<op>` (JSON, header `x-slot-token`) to the gateway's internal unix socket; the gateway answers with the same shapes, `scope: 'machine'` (no holders named) when the machine is full. No answer within 5 s: the call fails, so no sandbox starts |

```yaml
plugins:
  config:
    slots: { limits: { sandbox: 1 } }
```

On by default (it does nothing until a limit is set).
