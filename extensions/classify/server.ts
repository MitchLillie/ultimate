import { createHash } from 'node:crypto'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  defineDoc,
  defineExtension,
  hook,
  ROOT_CONVERSATION_ID,
  section,
  ToolTask,
} from '@earendil-works/pi-durable'
import { typesafeProvider } from '@earendil-works/pi-ai/providers/typesafe'
import type { ExtensionHost } from '../../server/extensions.ts'
import { readSecret } from '../../lib/secrets.ts'
import { ClassifyApi } from './api.ts'
import type { ClassifyAnswer, ClassifyService } from './api.ts'
import { checkpointEvery } from '../../shared/checkpoint.ts'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const directModelId = 'jev-1.14.0'
const inputCost = 0.042
const openRouter = {
  provider: 'openrouter',
  name: 'OpenRouter',
  ids: ['typesafe/jev-1.16', 'typesafe/jev-1.14'],
}
const typeSafe = { provider: 'typesafe', name: 'TypeSafe', ids: [directModelId] }

function jevProvider(model: unknown) {
  if (!record(model)) return undefined
  if (model.provider === typeSafe.provider) return typeSafe
  if (
    model.provider === openRouter.provider &&
    typeof model.id === 'string' &&
    /^~?typesafe\/jev-/.test(model.id)
  )
    return openRouter
  return undefined
}

const classifyToolName = 'pi.codemode.models.classify'

type Pause = { keyId: string; status: number; until: number }
const PauseDoc = defineDoc<{ pause?: Pause }>({
  kind: 'classify.pause',
  scope: 'conversation',
  version: 1,
  history: 'latest',
  fork: 'initial',
  initial: () => ({}),
  checkpointWhen: checkpointEvery(100),
})
const keyId = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 16)

const NUMBER = /^\d+(\.\d+)?$/
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/
const validRetryHeader: Record<string, (value: string) => boolean> = {
  'retry-after': (value) => NUMBER.test(value) || HTTP_DATE.test(value),
  'retry-after-ms': (value) => NUMBER.test(value),
  'x-should-retry': (value) => value === 'true' || value === 'false',
}
export const retryHeaders = (headers: Headers) =>
  Object.fromEntries(
    Object.entries(validRetryHeader).flatMap(([name, valid]) => {
      const value = headers.get(name)?.trim()
      return value !== undefined && valid(value) ? [[name, value]] : []
    }),
  )

export const cooldownMs = 15 * 60_000
const rejected: Record<number, string> = {
  401: 'API key rejected',
  402: 'out of credits',
  403: 'API key not allowed',
}

function installDirectProvider(host: ExtensionHost) {
  // Pi upstream: @earendil-works/pi-coding-agent@1.10.0 src/core/model-runtime.ts — native provider registration replaces Pi's remote catalog overlay. Drop when Pi exposes that overlay to native registrations.
  const builtIn = typesafeProvider()
  const auth = builtIn.auth.apiKey
  const models = builtIn.getAllModels?.() ?? []
  const latest = models.find((model) => model.type === 'classifier' && model.id === 'jev-latest')
  if (!auth || !builtIn.classify || !latest)
    throw new Error('Pi’s built-in TypeSafe provider changed')
  const pinned = {
    ...latest,
    id: directModelId,
    name: 'Jev 1.14.0',
    cost: { ...latest.cost, input: inputCost },
  }
  const provider: typeof builtIn = {
    ...builtIn,
    getAllModels: () => [...models, pinned],
    auth: {
      apiKey: {
        ...auth,
        async resolve(input) {
          const resolved = await auth.resolve(input)
          if (resolved) return resolved
          const key = await readSecret(host.userHome, 'TYPESAFE_API_KEY')
          if (key) return { auth: { apiKey: key }, source: 'Ultimate Secrets' }
          return undefined
        },
      },
    },
  }
  host.modelRuntime.registerNativeProvider(provider)
  host.onClose(async () => {
    if (host.modelRuntime.getRegisteredNativeProvider(provider.id) === provider)
      host.modelRuntime.unregisterProvider(provider.id)
  })
}

export default function classify(host: ExtensionHost) {
  let billingOrAuthPause: Pause | undefined
  host.onOpen(async () => {
    billingOrAuthPause ??= (
      await host.harness().snapshot(PauseDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
    )?.pause
  })
  const pausedError = (name: string, key: string | undefined) =>
    billingOrAuthPause &&
    key !== undefined &&
    billingOrAuthPause.keyId === keyId(key) &&
    Date.now() < billingOrAuthPause.until
      ? `${name} ${billingOrAuthPause.status}: ${rejected[billingOrAuthPause.status]}`
      : undefined
  const pause = async (name: string, key: string, status: number) => {
    const reason = rejected[status]
    if (!reason || pausedError(name, key)) return
    const paused = { keyId: keyId(key), status, until: Date.now() + cooldownMs }
    billingOrAuthPause = paused
    await host.harness().commit(async (tx) => {
      ;(await tx.doc(PauseDoc, ROOT_CONVERSATION_ID)).pause = paused
    }, BACKGROUND_CONTEXT)
    host.notice(`${name}: ${reason}; classification paused for ${cooldownMs / 60_000} minutes`)
  }

  installDirectProvider(host)

  const resolve = async (signal?: AbortSignal) => {
    for (const { provider, name, ids } of [openRouter, typeSafe]) {
      const model = ids
        .map((id) => host.modelRuntime.getModelOfType('classifier', provider, id))
        .find((entry) => entry !== undefined)
      if (!model) continue
      const key = (await host.modelRuntime.getAuth(model, { signal }))?.auth.apiKey
      if (key) return { model, key, name }
    }
    return undefined
  }
  const service: ClassifyService = {
    async paused(signal) {
      if (!billingOrAuthPause) return false
      const route = await resolve(signal)
      return !!route && pausedError(route.name, route.key) !== undefined
    },
    async ask(request, signal) {
      const route = await resolve(signal)
      if (!route) {
        throw new Error(
          'Sign in to OpenRouter for Jev or add TYPESAFE_API_KEY in the Secrets panel (⌘K → Secrets).',
        )
      }
      const { model, key, name } = route
      const blocked = pausedError(name, key)
      if (blocked) throw new Error(blocked)
      const response = await fetch(`${model.baseUrl.replace(/\/+$/, '')}/systemone`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: model.id,
          state: request.state,
          questions: request.questions,
        }),
        signal,
      })
      if (!response.ok) {
        await pause(name, key, response.status)
        const reason =
          model.provider === 'openrouter'
            ? (rejected[response.status] ?? 'request failed')
            : (await response.text()).slice(0, 1000)
        throw new Error(`${name} ${response.status}: ${reason}`)
      }
      const body: unknown = await response.json()
      if (
        !record(body) ||
        typeof body.model !== 'string' ||
        !record(body.answers) ||
        !record(body.usage) ||
        typeof body.usage.input_tokens !== 'number'
      ) {
        throw new Error(
          `Malformed ${name} response: expected model, answers and usage.input_tokens`,
        )
      }
      for (const [id, question] of Object.entries(request.questions)) {
        const answer = body.answers[id]
        if (!record(answer) || answer.type !== question.type) {
          throw new Error(`Malformed ${name} response: expected ${question.type} answer for ${id}`)
        }
      }
      return {
        model: body.model,
        answers: body.answers as Record<string, ClassifyAnswer>,
        usage: { inputTokens: body.usage.input_tokens },
      }
    },
  }
  host.implement(ClassifyApi, service)

  const guardedFetch =
    (name: string, requestFetch: typeof fetch): typeof fetch =>
    async (input, init) => {
      const key = new Headers(init?.headers).get('Authorization')?.replace(/^Bearer /, '')
      const blocked = pausedError(name, key)
      if (blocked) throw new Error(blocked)
      const response = await requestFetch(input, init)
      if (response.ok) return response
      const reason = rejected[response.status]
      if (reason && key) await pause(name, key, response.status)
      return Response.json(
        { error: `${name} ${response.status}: ${reason ?? 'request failed'}` },
        { status: response.status, headers: retryHeaders(response.headers) },
      )
    }

  return defineExtension({
    name: 'classify',
    sections: [
      section('classify', async ({ agent }) => {
        if (!agent.tools.some((tool) => tool.name === 'codemode')) return undefined
        const route = await resolve()
        if (!route)
          return "Jev isn't set up: sign in to OpenRouter or add `TYPESAFE_API_KEY` in [Secrets](#open-secrets.panel)."
        return `For many small judgments, call \`models.classify({provider: '${route.model.provider}', id: '${route.model.id}'}, {state, questions})\` per item and branch on the answers. Run up to 4 at once and 1000 per script; for more than 60 s, set \`// @options: {"timeout_ms": 600000}\` on the first line.`
      }),
    ],
    wraps: [
      {
        kind: 'tool',
        tool: classifyToolName,
        wrap: (tool) => ({
          ...tool,
          execute(args, api, context) {
            const models: typeof api.models = {
              ...api.models,
              classify(model, input, options) {
                const route = jevProvider(model)
                if (!route) return api.models.classify(model, input, options)
                return api.models.classify(model, input, {
                  ...options,
                  fetch: guardedFetch(route.name, options?.fetch ?? globalThis.fetch),
                })
              },
            }
            return tool.execute(args, { ...api, models }, context)
          },
        }),
      },
    ],
    hooks: [
      hook(ToolTask, {
        async beforeTool(call, api, context) {
          if (call.name !== classifyToolName || !billingOrAuthPause) return undefined
          const route = jevProvider(call.arguments.model)
          if (!route) return undefined
          const key = (await api.models.getAuth(route.provider, { signal: context.abortSignal }))
            ?.auth.apiKey
          const block = pausedError(route.name, key)
          return block ? { block } : undefined
        },
      }),
    ],
  })
}
