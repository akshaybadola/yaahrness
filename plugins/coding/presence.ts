/**
 * Whether the run being prepared answers the user or something else.
 *
 * Example:
 *   presence([{ kind: 'user', actor: 'user' }, { kind: 'inject', actor: 'watchdog' }])   // 'unattended'
 */

/** An event as presence() reads it. */
interface Ev {
  kind: string
  actor?: string
}

/**
 * 'attended' when the newest event that can start a run is a message of the user (an inject
 * logged as the user counts), 'unattended' when it is an inject by anything else (a schedule, a
 * task, another plugin). A chat without either counts as attended.
 *
 * Example: presence([{ kind: 'inject', actor: 'watchdog' }])   // 'unattended'
 */
export function presence(events: readonly Ev[]): 'attended' | 'unattended' {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i] as Ev
    if (e.kind === 'user') {
      return 'attended'
    }
    if (e.kind === 'inject') {
      return e.actor === 'user' ? 'attended' : 'unattended'
    }
  }
  return 'attended'
}
