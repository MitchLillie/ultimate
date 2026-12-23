import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { OpenRouterReading, Reading, Window } from './refs.ts'

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const number = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

const resetsAt = (value: unknown) => {
  const at = number(value)
  return at === undefined ? {} : { resetsAt: at * 1000 }
}

export function claudeReading(
  message: AssistantMessage,
  at: number,
  authLabel?: string,
): Reading | undefined {
  // Pi upstream: @earendil-works/pi-claude-code@0.1.0 src/stream.ts and src/provider.ts — the `claude-code.rate-limit` diagnostic carries Claude Code's rate_limit_info, whose unifiedWindows hold each window's utilization (0–1), resetsAt (s) and status; the provider's auth label reads `Claude Code <plan>`. Drop when pi-claude-code exports a typed rate-limit reading and plan.
  const details = message.diagnostics?.find((item) => item.type === 'claude-code.rate-limit')
    ?.details as Record<string, unknown> | undefined
  const unified = details?.unifiedWindows
  if (!isObject(unified)) return undefined
  const windows: Window[] = []
  for (const [name, value] of Object.entries(unified)) {
    if (!isObject(value)) continue
    const utilization = number(value.utilization)
    if (utilization === undefined) continue
    windows.push({
      name,
      used: utilization * 100,
      ...resetsAt(value.resetsAt),
      ...(value.status === 'rejected' ? { limited: true as const } : {}),
    })
  }
  const plan = authLabel?.match(/^Claude Code (\w+)$/)?.[1]
  return windows.length
    ? { at, windows, ...(plan && plan !== 'subscription' ? { plan } : {}) }
    : undefined
}

const windowName = (length: number | undefined) => {
  if (length === undefined) return 'window'
  if (length === 7 * 86400) return 'seven_day'
  if (length === 5 * 3600) return 'five_hour'
  return length % 86400 === 0 ? `${length / 86400}d` : `${Math.round(length / 3600)}h`
}

export function codexReading(body: unknown, at: number): Reading | undefined {
  const limit = isObject(body) && isObject(body.rate_limit) ? body.rate_limit : undefined
  if (!isObject(body) || !limit) return undefined
  const windows: Window[] = []
  for (const value of [limit.primary_window, limit.secondary_window]) {
    if (!isObject(value)) continue
    const used = number(value.used_percent)
    if (used === undefined) continue
    windows.push({
      name: windowName(number(value.limit_window_seconds)),
      used,
      ...resetsAt(value.reset_at),
      ...(used >= 100 ? { limited: true as const } : {}),
    })
  }
  if (!windows.length) return undefined
  return {
    at,
    windows,
    ...(typeof body.plan_type === 'string' ? { plan: body.plan_type } : {}),
  }
}

export function openrouterReading(body: unknown, at: number): OpenRouterReading | undefined {
  const data = isObject(body) && isObject(body.data) ? body.data : undefined
  const today = data ? number(data.usage_daily) : undefined
  if (today === undefined || today < 0) return undefined
  return { at, today }
}
