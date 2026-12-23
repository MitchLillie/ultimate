import { format } from 'node:util'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import {
  createRegistry,
  Harness,
  MemoryStorage,
  ROOT_CONVERSATION_ID,
} from '@earendil-works/pi-durable'
import type { Extension } from '@earendil-works/pi-durable'
import { afterEach, expect, it, vi } from 'vitest'
import { until } from '../../../test/helpers.ts'
import { claudeReading, codexReading, openrouterReading } from '../readings.ts'
import limits, { apply, applyOpenRouter, docs, fetchCodex, fetchOpenRouter } from '../server.ts'
import { STALE, level, usage } from '../usage.shared.ts'
import type { LimitsState } from '../refs.ts'

const now = Date.parse('2026-11-29T12:00:00Z')
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close()
})

const rateLimit = {
  type: 'claude-code.rate-limit',
  timestamp: now,
  details: {
    status: 'allowed',
    unifiedWindows: {
      seven_day: { utilization: 0.49, resetsAt: 1796310000, status: 'allowed' },
      five_hour: { utilization: 1, resetsAt: 1795960000, status: 'rejected' },
    },
  },
}

it('keeps the windows and plan of a Claude Code rate-limit diagnostic', () => {
  const message = { diagnostics: [rateLimit] } as unknown as AssistantMessage
  expect(claudeReading(message, now, 'Claude Code max')).toEqual({
    at: now,
    plan: 'max',
    windows: [
      { name: 'seven_day', used: 49, resetsAt: 1796310000_000 },
      { name: 'five_hour', used: 100, resetsAt: 1795960000_000, limited: true },
    ],
  })
  expect(claudeReading({ diagnostics: [] } as unknown as AssistantMessage, now)).toBeUndefined()
})

it('reads the Codex usage response and refuses one without windows', () => {
  const body = {
    plan_type: 'pro',
    rate_limit: {
      primary_window: {
        used_percent: 65,
        limit_window_seconds: 604800,
        reset_at: 1796194809,
      },
      secondary_window: {
        used_percent: 12,
        limit_window_seconds: 18000,
        reset_at: 1795960000,
      },
    },
  }
  expect(codexReading(body, now)).toEqual({
    at: now,
    plan: 'pro',
    windows: [
      { name: 'seven_day', used: 65, resetsAt: 1796194809_000 },
      { name: 'five_hour', used: 12, resetsAt: 1795960000_000 },
    ],
  })
  expect(codexReading({}, now)).toBeUndefined()
  expect(codexReading({ error: 'unavailable' }, now)).toBeUndefined()
})

it('keeps the last Codex windows when a refresh fails, and never stores provider text', async () => {
  const doc: LimitsState = { readings: {} }
  const good = codexReading(
    {
      rate_limit: {
        primary_window: { used_percent: 65, limit_window_seconds: 604800 },
      },
    },
    now,
  )!
  apply(doc, 'openai-codex', good, now)
  const token = 'header.eyJ4IjoxfQ.secret-token'
  const logged: string[] = []
  const log = vi
    .spyOn(console, 'error')
    .mockImplementation((...args) => void logged.push(format(...args)))
  const quotes = (async () => {
    throw new TypeError(`Invalid header value "Bearer ${token}"`)
  }) as typeof fetch
  apply(doc, 'openai-codex', await fetchCodex(async () => token, now + 1, quotes), now + 1)
  expect(doc.readings['openai-codex']).toEqual({
    ...good,
    error: 'request failed',
  })
  const refusedLogin = async () => {
    throw new Error(`token response missing field: {"access":"${token}"}`)
  }
  apply(doc, 'openai-codex', await fetchCodex(refusedLogin, now + 2, quotes), now + 2)
  expect(doc.readings['openai-codex']).toEqual({
    ...good,
    error: 'login unavailable',
  })
  const empty = async () => Response.json({})
  apply(doc, 'openai-codex', await fetchCodex(async () => token, now + 3, empty), now + 3)
  expect(doc.readings['openai-codex']).toEqual({
    ...good,
    error: 'unexpected response',
  })
  log.mockRestore()
  expect(JSON.stringify(doc)).not.toContain('secret')
  expect(logged.join('\n')).not.toContain('secret')
})

it("reads OpenRouter's spend for the current UTC day and refuses a response without it", () => {
  expect(openrouterReading({ data: { usage_daily: 0.52, usage: 10.97 } }, now)).toEqual({
    at: now,
    today: 0.52,
  })
  expect(openrouterReading({ data: {} }, now)).toBeUndefined()
  expect(openrouterReading({}, now)).toBeUndefined()
  expect(openrouterReading({ data: { usage_daily: '0.52' } }, now)).toBeUndefined()
  expect(openrouterReading({ data: { usage_daily: -1 } }, now)).toBeUndefined()
})

it('asks OpenRouter for the key usage with the login, keeps the last spend on a failure, and never stores the key', async () => {
  const doc: LimitsState = { readings: {} }
  const token = 'sk-or-v1-secret-key'
  const seen: { url: string | URL | Request; authorization: string | null }[] = []
  const ok = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url, authorization: new Headers(init?.headers).get('authorization') })
    return Response.json({ data: { usage_daily: 0.52 } })
  }) as typeof fetch
  const good = await fetchOpenRouter(async () => token, now, ok)
  expect(good).toEqual({ at: now, today: 0.52 })
  expect(seen).toEqual([
    { url: 'https://openrouter.ai/api/v1/key', authorization: `Bearer ${token}` },
  ])
  applyOpenRouter(doc, good, now)
  const logged: string[] = []
  const log = vi
    .spyOn(console, 'error')
    .mockImplementation((...args) => void logged.push(format(...args)))
  const refused = async () => new Response('', { status: 401 })
  applyOpenRouter(doc, await fetchOpenRouter(async () => token, now + 1, refused), now + 1)
  expect(doc.openrouter).toEqual({ at: now, today: 0.52, error: 'HTTP 401' })
  const quotes = (async () => {
    throw new TypeError(`Invalid header value "Bearer ${token}"`)
  }) as typeof fetch
  applyOpenRouter(doc, await fetchOpenRouter(async () => token, now + 2, quotes), now + 2)
  expect(doc.openrouter).toEqual({ at: now, today: 0.52, error: 'request failed' })
  expect(await fetchOpenRouter(async () => undefined, now + 3, refused)).toBe('not logged in')
  const empty = async () => Response.json({ data: {} })
  expect(await fetchOpenRouter(async () => token, now + 4, empty)).toBe('unexpected response')
  log.mockRestore()
  expect(JSON.stringify(doc)).not.toContain('secret')
  expect(logged.join('\n')).not.toContain('secret')
})

async function launch(
  storage = new MemoryStorage(),
  codex = false,
  seed?: LimitsState,
  openrouter = false,
) {
  const models = createModels()
  const faux = fauxProvider({ provider: 'claude-code' })
  models.setProvider(faux.provider)
  const codexFaux = fauxProvider({ provider: 'openai-codex' })
  models.setProvider(codexFaux.provider)
  storage.close = async () => {}
  const registry = createRegistry()
  let harness!: Harness
  const openers: (() => Promise<void>)[] = []
  const opened = new AsyncDisposableStack()
  cleanups.push(() => opened.disposeAsync())
  const host = {
    harness: () => harness,
    onOpen: (opener: (opened: AsyncDisposableStack) => Promise<void>) =>
      void openers.push(() => opener(opened)),
    modelRuntime: {
      getProviderAuthStatus: (provider: string) => ({
        configured: provider === 'openrouter' ? openrouter : codex,
      }),
      isUsingOAuth: () => codex,
      getAuth: async (provider: string) => ({
        auth: {
          apiKey: provider === 'openrouter' ? 'router-sentinel' : 'header.eyJ4IjoxfQ.signature',
        },
      }),
    },
  } as unknown as Parameters<typeof limits>[0]
  const extension = limits(host) as Extension
  registry.install(extension)
  harness = await Harness.open(storage, { models, registry }, context)
  cleanups.push(() => harness.close(context))
  await harness.root(context, {
    agent: { model: { provider: 'claude-code', modelId: 'faux-1' } },
  })
  if (seed)
    await harness.commit(
      async (tx) => Object.assign(await tx.doc(docs[0], ROOT_CONVERSATION_ID), seed),
      context,
    )
  for (const opener of openers) await opener()
  return { harness, faux, codexFaux, storage }
}

it('refreshes OpenRouter spend every 10 minutes while the host runs, without an answer', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now })
  let spend = 0.52
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ data: { usage_daily: spend } }),
  )
  vi.stubGlobal('fetch', fetch)
  try {
    const { harness } = await launch(undefined, false, undefined, true)
    const read = () => harness.snapshot(docs[0], ROOT_CONVERSATION_ID, context)
    await until(async () => (await read())?.openrouter?.today === 0.52)
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    expect(fetch).toHaveBeenCalledTimes(1)
    spend = 0.73
    await vi.advanceTimersByTimeAsync(60_000)
    await until(async () => (await read())?.openrouter?.today === 0.73)
    expect(fetch).toHaveBeenCalledTimes(2)
  } finally {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})

it('a failed OpenRouter request is not repeated by a reopen within 10 minutes, and no key hides it', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('', { status: 503 }))
  vi.stubGlobal('fetch', fetch)
  try {
    const hourAgo = Date.now() - 3600_000
    const old = { at: hourAgo, today: 0.52 }
    const first = await launch(undefined, false, { readings: {}, openrouter: old }, true)
    const read = (harness: Harness) => harness.snapshot(docs[0], ROOT_CONVERSATION_ID, context)
    await until(async () => !!(await read(first.harness))?.openrouter?.error)
    expect((await read(first.harness))!.openrouter).toEqual({
      at: hourAgo,
      today: 0.52,
      error: 'HTTP 503',
    })
    await first.harness.close(context)
    const second = await launch(first.storage, false, undefined, true)
    await until(async () => (await read(second.harness))?.openrouterAskedAt !== undefined)
    expect(fetch).toHaveBeenCalledTimes(1)
    await second.harness.close(context)
    const third = await launch(new MemoryStorage(), false, undefined, false)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect((await read(third.harness))?.openrouter).toBeUndefined()
    expect(fetch).toHaveBeenCalledTimes(1)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('a failed Codex request is not repeated by a reopen within 10 minutes', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('', { status: 503 }))
  vi.stubGlobal('fetch', fetch)
  try {
    const hourAgo = Date.now() - 3600_000
    const old = { at: hourAgo, windows: [{ name: 'seven_day', used: 65 }] }
    const first = await launch(undefined, true, {
      readings: { 'openai-codex': old },
    })
    const read = (harness: Harness) => harness.snapshot(docs[0], ROOT_CONVERSATION_ID, context)
    await until(async () => !!(await read(first.harness))?.readings['openai-codex'].error)
    expect((await read(first.harness))!.readings['openai-codex'].at).toBe(hourAgo)
    expect((await read(first.harness))!.readings['openai-codex'].error).toBe('HTTP 503')
    await first.harness.close(context)
    const second = await launch(first.storage, true)
    await until(async () => (await read(second.harness))?.codexAskedAt !== undefined)
    expect(fetch).toHaveBeenCalledTimes(1)
  } finally {
    vi.unstubAllGlobals()
  }
})

it("a Claude Code answer in any conversation updates conversation 1's reading", async () => {
  const { harness, faux } = await launch()
  const child = await harness.createConversation(
    {
      ownership: { kind: 'ownerless' },
      agent: { model: { provider: 'claude-code', modelId: 'faux-1' } },
    },
    context,
  )
  faux.setResponses([{ ...fauxAssistantMessage('ok'), diagnostics: [rateLimit] }])
  const run = await child.submit({ type: 'input', content: 'hi' }, context)
  expect((await run.wait(context)).status).toBe('done')
  const read = () => harness.snapshot(docs[0], ROOT_CONVERSATION_ID, context)
  await until(async () => !!(await read())?.readings['claude-code'])
  expect((await read())!.readings['claude-code'].windows.map((window) => window.used)).toEqual([
    49, 100,
  ])
  expect(await harness.snapshot(docs[0], child.id, context)).toBeUndefined()
})

it('gives each subscription its own highest open window, leaving out windows past their reset', () => {
  const claude = {
    at: now,
    windows: [
      { name: 'seven_day', used: 49, resetsAt: now + 3600_000 },
      {
        name: 'five_hour',
        used: 100,
        resetsAt: now - 1,
        limited: true as const,
      },
    ],
  }
  expect(usage(claude, now)).toEqual({
    used: 49,
    limited: false,
    stale: false,
  })
  const codex = {
    at: now - STALE - 1,
    windows: [
      { name: 'seven_day', used: 81 },
      { name: 'five_hour', used: 100, limited: true as const },
    ],
  }
  expect(usage(codex, now)).toEqual({ used: 100, limited: true, stale: true })
  expect(level(49, false)).toBeUndefined()
  expect(level(81, false)).toBe('warning')
  expect(level(12, true)).toBe('error')
  expect(usage({ at: now, windows: [], error: 'not logged in' }, now)).toBeUndefined()
  expect(usage(undefined, now)).toBeUndefined()
})

it('refreshes Codex every 10 minutes while the host runs, without an answer', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now })
  const body = {
    rate_limit: {
      primary_window: { used_percent: 20, limit_window_seconds: 604800 },
    },
  }
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(body))
  vi.stubGlobal('fetch', fetch)
  try {
    const { harness } = await launch(undefined, true)
    const read = () => harness.snapshot(docs[0], ROOT_CONVERSATION_ID, context)
    await until(async () => (await read())?.readings['openai-codex']?.at === now)
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    expect(fetch).toHaveBeenCalledTimes(1)
    body.rate_limit.primary_window.used_percent = 30
    await vi.advanceTimersByTimeAsync(60_000)
    await until(async () => (await read())?.readings['openai-codex']?.windows[0].used === 30)
    expect(fetch).toHaveBeenCalledTimes(2)
  } finally {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})

it('a Codex usage-limit error asks for a new reading within 10 minutes, once', async () => {
  const body = {
    rate_limit: {
      primary_window: { used_percent: 100, limit_window_seconds: 18000 },
    },
  }
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(body))
  vi.stubGlobal('fetch', fetch)
  try {
    const askedAt = Date.now() - 2 * 60_000
    const stale = { at: askedAt, windows: [{ name: 'five_hour', used: 47 }] }
    const { harness, codexFaux } = await launch(undefined, true, {
      readings: { 'openai-codex': stale },
      codexAskedAt: askedAt,
    })
    const child = await harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: { model: { provider: 'openai-codex', modelId: 'faux-1' } },
      },
      context,
    )
    const read = () => harness.snapshot(docs[0], ROOT_CONVERSATION_ID, context)
    const answer = async (message: AssistantMessage) => {
      codexFaux.setResponses([message])
      await (await child.submit({ type: 'input', content: 'hi' }, context)).wait(context)
    }
    await answer(fauxAssistantMessage('ok'))
    expect(fetch).not.toHaveBeenCalled()
    const limited = fauxAssistantMessage('', {
      stopReason: 'error',
      errorMessage: 'Codex error: The usage limit has been reached',
    })
    await answer(limited)
    await until(async () => (await read())?.readings['openai-codex'].windows[0].used === 100)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect((await read())!.codexAskedAt).toBeGreaterThan(askedAt)
    await answer(limited)
    await answer(fauxAssistantMessage('ok'))
    expect(fetch).toHaveBeenCalledTimes(1)
  } finally {
    vi.unstubAllGlobals()
  }
})
