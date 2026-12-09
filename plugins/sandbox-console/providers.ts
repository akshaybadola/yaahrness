/**
 * Console providers: how a console reaches a sandbox. Two accepted methods (docs/SANDBOX_CONTRACT.md):
 *
 *   pty    the `sandbox` service has `pty(session, {argv, cols, rows})` and reports
 *          `capabilities().console === 'pty'`: an interactive terminal (xterm.js in the page).
 *   exec   one request, one reply. Service-backed: `sandbox.exec` + the cwd/env wrapper
 *          (wrapper.js). Tool-backed: configured tools, e.g. the trainer's
 *          `trainer_sandbox_exec` over VM workspaces (no service, no wrapper: the tool keeps cwd).
 *
 * Example (tool-backed, harness.config.yaml, as JSON):
 *   "sandbox-console": { "provider": "tools", "tools": { "exec": "trainer_sandbox_exec",
 *     "list": "trainer_sandbox_list", "open": "trainer_sandbox_open", "close": "trainer_sandbox_close",
 *     "clean": "trainer_sandbox_clean", "target": "workspace", "extras": ["vm", "gpu", "timeout"] } }
 */

const TOOL_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const ARG_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
/** A target id: a session id or a workspace id (no paths, no spaces). */
export const TARGET_RE = /^[A-Za-z0-9][\w.:-]{0,127}$/

import type { SandboxService } from '../../sdk/services.ts'

/** The `tools` block of a tool-backed console (validated by toolsConfig). */
export interface ToolsConfig {
  exec: string
  list: string
  open: string
  close: string
  clean: string
  /** argument naming the workspace in exec/close */
  target: string
  /** argument carrying the command */
  cmdArg: string
  /** argument naming the workspace in clean */
  cleanArg: string
  /** extra arguments the page offers (vm, gpu, timeout); copied when set */
  extras: string[]
  /** arguments of open besides the extras */
  openArgs: string[]
}

export type ToolAction = 'exec' | 'list' | 'open' | 'close' | 'clean'
export type Method = 'pty' | 'exec' | 'tools'

/** Defaults of the `tools` block. */
export const TOOLS_DEFAULTS: ToolsConfig = {
  exec: '',
  list: '',
  open: '',
  close: '',
  clean: '',
  target: 'workspace', // argument naming the workspace in exec/close
  cmdArg: 'cmd', // argument carrying the command
  cleanArg: 'sandbox_id', // argument naming the workspace in clean
  extras: [], // extra arguments the page offers (vm, gpu, timeout); copied when set
  openArgs: ['ref', 'label'], // arguments of open besides the extras
}

/**
 * Validate and complete a `tools` block.
 */
export function toolsConfig(t: Partial<ToolsConfig> = {}): ToolsConfig {
  const c: ToolsConfig = { ...TOOLS_DEFAULTS, ...t }
  if (!TOOL_RE.test(c.exec || '')) {
    throw new Error('sandbox-console: provider "tools" needs tools.exec (a tool name)')
  }
  for (const key of ['list', 'open', 'close', 'clean'] as const) {
    if (c[key] && !TOOL_RE.test(c[key])) {
      throw new Error(`sandbox-console: tools.${key} is not a tool name`)
    }
  }
  for (const key of ['target', 'cmdArg', 'cleanArg'] as const) {
    if (!ARG_RE.test(c[key] || '')) {
      throw new Error(`sandbox-console: tools.${key} is not an argument name`)
    }
  }
  for (const key of ['extras', 'openArgs'] as const) {
    const list: unknown = c[key]
    if (!Array.isArray(list) || !list.every((a) => typeof a === 'string' && ARG_RE.test(a))) {
      throw new Error(`sandbox-console: tools.${key} must be a list of argument names`)
    }
  }
  return c
}

/** Tool names a tool-backed console dispatches (its policy allows only these, only in its session). */
export const toolNames = (t: ToolsConfig): string[] =>
  [t.exec, t.list, t.open, t.close, t.clean].filter(Boolean)

/**
 * Plain extra arguments from the page: only names in `allowed`, only short primitives.
 */
export function pickExtras(extras: unknown, allowed: string[]): Record<string, unknown> {
  // no prototype: an allowed name "__proto__" must stay a plain key
  const out: Record<string, unknown> = Object.create(null)
  const from = (extras && typeof extras === 'object' ? extras : {}) as Record<string, unknown>
  for (const name of allowed) {
    const v = Object.hasOwn(from, name) ? from[name] : undefined
    if (v === undefined || v === null || v === '') {
      continue
    }
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
      out[name] = v
    } else if (typeof v === 'string' && v.length <= 200) {
      out[name] = v
    } else {
      throw new Error(`invalid ${name}`)
    }
  }
  return out
}

/**
 * The tool call of one tool-backed action.
 */
export function toolCall(
  action: ToolAction,
  body: { target?: unknown; cmd?: unknown; extras?: unknown; args?: unknown },
  t: ToolsConfig,
): { tool: string; args: Record<string, unknown> } {
  const tool = t[action]
  if (!tool) {
    throw new Error(`this console has no ${action} tool`)
  }
  const extras = pickExtras(body.extras, t.extras)
  /** The request's target, checked; throws when it is missing or malformed. */
  const needTarget = () => {
    if (typeof body.target !== 'string' || !TARGET_RE.test(body.target)) {
      throw new Error(`${t.target} required`)
    }
    return body.target
  }
  if (action === 'exec') {
    if (typeof body.cmd !== 'string' || !body.cmd.trim()) {
      throw new Error('empty command')
    }
    return { tool, args: { ...extras, [t.target]: needTarget(), [t.cmdArg]: body.cmd } }
  }
  if (action === 'close') {
    return { tool, args: { ...pickVm(extras, t), [t.target]: needTarget() } }
  }
  if (action === 'clean') {
    return { tool, args: { ...pickVm(extras, t), [t.cleanArg]: needTarget() } }
  }
  if (action === 'open') {
    const own = pickExtras(body.args, t.openArgs)
    return { tool, args: { ...pickVm(extras, t), ...own } }
  }
  return { tool, args: pickVm(extras, t) }
}

/** Only the machine-selecting extra (`vm`) for calls other than exec. */
function pickVm(extras: Record<string, unknown>, t: ToolsConfig): Record<string, unknown> {
  return t.extras.includes('vm') && extras['vm'] !== undefined ? { vm: extras['vm'] } : {}
}

/**
 * Which method a console uses.
 */
export async function chooseMethod(
  cfg: { provider: string },
  sandbox: SandboxService | null,
): Promise<Method> {
  if (cfg.provider === 'tools') {
    return 'tools'
  }
  if (!sandbox) {
    throw new Error(
      'sandbox-console: no "sandbox" service (enable sandbox-podman, or set provider "tools")',
    )
  }
  const caps: { console?: string } = (await sandbox.capabilities?.()) || {}
  const pty = caps.console === 'pty' && typeof sandbox.pty === 'function'
  if (cfg.provider === 'pty' && !pty) {
    throw new Error(
      `sandbox-console: provider "pty" but the sandbox reports console "${caps.console || 'exec'}"` +
        ' (sandbox-podman: run npm run pty:install for node-pty)',
    )
  }
  if (cfg.provider === 'exec') {
    return 'exec'
  }
  return pty ? 'pty' : 'exec'
}
