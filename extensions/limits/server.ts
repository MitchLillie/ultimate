import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import {
  defineDoc,
  defineExtension,
  GenerationTask,
  hook,
  ROOT_CONVERSATION_ID,
} from '@earendil-works/pi-durable'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { ExtensionHost } from '../../server/extensions.ts'
import { inProcess } from '../../lib/errors.shared.ts'
import { every } from '../../lib/timers.shared.ts'
import { checkpointEvery } from '../../shared/checkpoint.ts'
import { claudeReading, codexReading } from './readings.ts'
import { LimitsDoc } from './refs.ts'
import type { LimitsState, Reading } from './refs.ts'

const State = defineDoc<LimitsState>({
  kind: LimitsDoc.kind,
  checkpointWhen: checkpointEvery(100),
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ readings: {} }),
})
export const docs = [State]

export const CODEX = 'openai-codex'
const CLAUDE = 'claude-code'
const CODEX_EVERY = 10 * 60_000
const CODEX_LIMITED_EVERY = 60_000
const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'

type Host = Pick<ExtensionHost, 'harness' | 'modelRuntime' | 'onOpen'>

const codexDue = (state: LimitsState | undefined, now: number, interval = CODEX_EVERY) =>
  (state?.codexAskedAt ?? 0) + interval <= now

const usageLimitError = (message: AssistantMessage) =>
  message.stopReason === 'error' && /usage.?limit/i.test(message.errorMessage ?? '')

const accountOf = (token: string) => {
  const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as {
    'https://api.openai.com/auth'?: { chatgpt_account_id?: string }
  }
  return claims['https://api.openai.com/auth']?.chatgpt_account_id
}

export async function fetchCodex(
  login: () => Promise<string | undefined>,
  now: number,
  request: typeof fetch = fetch,
): Promise<Reading | string> {
  let token: string | undefined
  try {
    token = await login()
  } catch (error) {
    console.error('limits: Codex login unavailable:', (error as Error).name)
    return 'login unavailable'
  }
  try {
    if (!token) return 'not logged in'
    const account = accountOf(token)
    const response = await request(USAGE_URL, {
      headers: {
        authorization: `Bearer ${token}`,
        ...(account ? { 'chatgpt-account-id': account } : {}),
        originator: 'pi',
      },
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) return `HTTP ${response.status}`
    return codexReading(await response.json(), now) ?? 'unexpected response'
  } catch (error) {
    console.error('limits: Codex usage request failed:', (error as Error).name)
    return 'request failed'
  }
}

export function apply(doc: LimitsState, provider: string, result: Reading | string, now: number) {
  const before = doc.readings[provider]
  const reading =
    typeof result !== 'string'
      ? result
      : before?.windows.length
        ? { ...before, error: result }
        : { at: now, windows: [], error: result }
  doc.readings = { ...doc.readings, [provider]: reading }
}

const codexLoggedIn = (host: Host) =>
  host.modelRuntime.getProviderAuthStatus(CODEX).configured && host.modelRuntime.isUsingOAuth(CODEX)

const claudePlanLabel = (host: Host) => {
  const status = host.modelRuntime.getProviderAuthStatus(CLAUDE)
  return 'label' in status ? status.label : undefined
}

export default function limits(host: Host) {
  const commit = <T>(work: (doc: LimitsState) => T) =>
    host.harness().commit(async (tx) => work(await tx.doc(State, ROOT_CONVERSATION_ID)), context)
  const refreshCodex = async (interval = CODEX_EVERY) => {
    if (!codexLoggedIn(host)) return
    const now = Date.now()
    const claimed = await commit((doc) => {
      if (!codexDue(doc, now, interval)) return false
      doc.codexAskedAt = now
      return true
    })
    if (!claimed) return
    const result = await fetchCodex(
      async () => (await host.modelRuntime.getAuth(CODEX))?.auth.apiKey,
      now,
    )
    await commit((doc) => apply(doc, CODEX, result, now))
  }
  const record = (why: string, work: Promise<void>) =>
    inProcess(
      why,
      work.catch((error: unknown) => console.error('limits: recording a reading failed:', error)),
    )
  const askCodex = (interval = CODEX_EVERY) =>
    record(
      'a usage reading is advisory: the next Codex answer or tick asks again',
      refreshCodex(interval),
    )
  host.onOpen(async (opened) => {
    askCodex()
    opened.defer(every(CODEX_EVERY, () => askCodex(), { unref: true }))
  })
  return defineExtension({
    name: 'limits',
    hooks: [
      hook(GenerationTask, {
        afterResponse(message) {
          if (message.provider === CODEX)
            askCodex(usageLimitError(message) ? CODEX_LIMITED_EVERY : CODEX_EVERY)
          if (message.provider !== CLAUDE) return
          const now = Date.now()
          const reading = claudeReading(message, now, claudePlanLabel(host))
          if (reading)
            record(
              'a usage reading is advisory: the next Claude Code answer carries a new one',
              commit((doc) => apply(doc, CLAUDE, reading, now)),
            )
        },
      }),
    ],
  })
}
