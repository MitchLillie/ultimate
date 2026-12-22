import type { Reading, Window } from './refs.ts'

export const STALE = 6 * 3600_000

export const hasReset = (window: Window, now: number) =>
  window.resetsAt !== undefined && window.resetsAt <= now

export const level = (used: number, limited?: boolean) =>
  limited || used >= 95 ? 'error' : used >= 80 ? 'warning' : undefined

export function usage(reading: Reading | undefined, now: number) {
  if (!reading?.windows.length) return undefined
  const open = reading.windows.filter((window) => !hasReset(window, now))
  return {
    used: Math.max(0, ...open.map((window) => window.used)),
    limited: open.some((window) => window.limited),
    stale: reading.at + STALE < now,
  }
}
