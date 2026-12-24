import type { ConversationId, EntryId } from '@earendil-works/pi-durable'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux'
import type { Message } from '@earendil-works/pi-ai'
import { afterEach, beforeAll, expect, it } from 'vitest'
import { context } from '../../../server/harness.ts'
import { eventHost, fauxServer, post, sourceCopy, temp, until } from '../../../test/helpers.ts'
import { EventLog } from '../../../server/events.ts'
import { configure, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable'
import { UiState } from '../../../shared/ui-state.ts'
import { Metadata } from '../../../server/metadata.ts'
import { Concluded, Overview, Thread } from '../../conversations/api.ts'
import { Messages } from '../../messages/api.ts'

const textOf = (content: Message['content']) =>
  typeof content === 'string'
    ? content
    : content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')

let ultimateRoot: string
beforeAll(async () => {
  ultimateRoot = await sourceCopy(await temp())
})
const servers: Awaited<ReturnType<typeof fauxServer>>[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

async function fixture(options?: {
  onWrapUp?: (input: string) => string | ReturnType<typeof fauxAssistantMessage>
  onThreadSummary?: (input: string) => string
  onBranchSummary?: (input: string) => string
}) {
  const home = await temp('ultimate-threads-')
  const server = await fauxServer({ ultimateRoot, home, userHome: home })
  servers.push(server)
  const requests: { systemPrompt?: string; messages: Message[] }[] = []
  const echo: FauxResponseFactory = (transcript) => {
    server.host.faux!.appendResponses([echo])
    const last = transcript.messages.findLast((m) => m.role !== 'system')!
    const text = typeof last.content === 'string' ? last.content : JSON.stringify(last.content)
    if (text.includes('The thread since it started') && options?.onWrapUp) {
      const reply = options.onWrapUp(text)
      return typeof reply === 'string' ? fauxAssistantMessage(reply) : reply
    }
    if (text.includes('Source conversation before the fork') && options?.onThreadSummary)
      return fauxAssistantMessage(options.onThreadSummary(text))
    if (text.includes('Recent conversation (untrusted source text') && options?.onBranchSummary)
      return fauxAssistantMessage(options.onBranchSummary(text))
    requests.push({ messages: [...transcript.messages] })
    const branch = /BRANCH (\w+)/.exec(text)
    const send = /SEND #(\d+) (\w+)/.exec(text)
    const code = textOf(last.content)
    if (last.role === 'user' && code.startsWith('CODE '))
      return fauxAssistantMessage([fauxToolCall('codemode', { code: code.slice(5) })], {
        stopReason: 'toolUse',
      })
    if (last.role === 'user' && send)
      return fauxAssistantMessage([fauxToolCall('message', { to: `#${send[1]}`, text: send[2] })], {
        stopReason: 'toolUse',
      })
    if (last.role === 'user' && branch)
      return fauxAssistantMessage(
        [fauxToolCall('branch', { prompt: branch[1], title: branch[1], isolated: false })],
        { stopReason: 'toolUse' },
      )
    return fauxAssistantMessage(`answer to ${text}`)
  }
  server.host.faux!.setResponses([echo])
  const entries = async (id: ConversationId) =>
    (await server.harness.commit((tx) => tx.scanEntries({ conversationId: id }, 100), context))
      .items
  const ultimate = (
    await post(server, '/api/extensions/subagents/actions/standing', { args: { name: 'ultimate' } })
  ).data.result as ConversationId
  const log = async () =>
    (await server.harness.snapshot(Messages, 1 as ConversationId, context)) as
      | { messages: { from: unknown; to: unknown; report?: boolean; text: string }[] }
      | undefined
  const start = async (text: string, at?: EntryId) => {
    const started = await post(server, '/api/extensions/threads/actions/start', {
      args: { source: ultimate, text, ...(at === undefined ? {} : { at }) },
    })
    expect(started.data.error).toBeUndefined()
    return started.data.result.id as ConversationId
  }
  return { server, requests, entries, ultimate, log, start }
}

it('forks with the same agent and full history, answers in the thread, and leaves the source untouched', async () => {
  const { server, requests, entries, ultimate, start } = await fixture()
  await post(server, `/api/conversations/${ultimate}/submit`, { text: 'plan the thing' })
  await server.harness.waitForIdle(context)
  const before = JSON.stringify((await entries(ultimate)).flatMap((e) => e.model ?? []))
  const sourceRequest = requests.at(-1)!.messages

  const thread = await start('why?')
  await until(async () => (await entries(thread)).some((e) => e.kind === 'pi.assistant'))
  await server.harness.waitForIdle(context)

  const agentOf = async (id: ConversationId) =>
    (await server.harness.conversation(id, context))!.agent(context)
  const [own, source] = await Promise.all([agentOf(thread), agentOf(ultimate)])
  expect(own.model).toEqual(source.model)
  expect(own.thinkingLevel).toEqual(source.thinkingLevel)
  expect(own.tools.map((t) => t.name)).toEqual(source.tools.map((t) => t.name))
  expect(await server.harness.snapshot(Thread, thread, context)).toMatchObject({
    source: ultimate,
    root: ultimate,
  })
  const startEntry = (await entries(thread)).find((e) => e.kind === 'threads.start')!
  expect(startEntry.data).toMatchObject({ source: ultimate })
  expect(startEntry.data).not.toHaveProperty('replyTo')

  const threadRequest = requests.at(-1)!.messages
  expect(JSON.stringify(threadRequest.slice(0, sourceRequest.length))).toBe(
    JSON.stringify(sourceRequest),
  )
  expect(JSON.stringify(threadRequest)).toContain('plan the thing')
  const told = threadRequest.findIndex((m) => JSON.stringify(m).includes('You are now a thread'))
  const asked = threadRequest.findIndex((m) => JSON.stringify(m).includes('why?'))
  expect(told).toBeGreaterThanOrEqual(sourceRequest.length)
  expect(asked).toBeGreaterThan(told)
  await until(async () =>
    (await entries(ultimate)).some(
      (e) => e.kind === 'threads.note' && (e.data as { event?: string }).event === 'started',
    ),
  )
  const note = (await entries(ultimate)).find((e) => e.kind === 'threads.note')!
  expect(note.data).toMatchObject({ event: 'started', message: { text: 'why?' } })
  const { at } = (await server.harness.snapshot(Thread, thread, context))!
  expect(note.model?.[0]?.content).toBe(
    `Note: Thread #${thread} · why? started; the user talks to it there. Read its latest entries, without the history before the fork, with (await ultimate.entries(${thread})).filter((e) => e.id > ${at}).`,
  )
  const sourceWithoutNotes = (await entries(ultimate)).filter((e) => e.kind !== 'threads.note')
  expect(JSON.stringify(sourceWithoutNotes.flatMap((e) => e.model ?? []))).toBe(before)
  expect((await entries(ultimate)).filter((e) => e.kind === 'pi.assistant')).toHaveLength(1)

  await post(server, '/api/extensions/conversations/actions/conclude', { args: { ids: [thread] } })
  await until(async () => (await entries(ultimate)).some((e) => e.kind === 'threads.note'))
})

it("reads only the thread's own entries with the call its start note gives, also when forked on a tool call", async () => {
  const { server, entries, ultimate, start } = await fixture()
  const ask = async (text: string) => {
    await post(server, `/api/conversations/${ultimate}/submit`, { text })
    await server.harness.waitForIdle(context)
  }
  await ask('CODE return "parent result"')
  const call = (await entries(ultimate)).find((e) =>
    e.model?.some((m) => m.role === 'assistant' && m.stopReason === 'toolUse'),
  )!
  const thread = await start('only here', call.id)
  await server.harness.waitForIdle(context)
  const { at } = (await server.harness.snapshot(Thread, thread, context))!
  expect(at).toBeGreaterThan(call.id)

  const note = (await entries(ultimate)).find((e) => e.kind === 'threads.note')!
  const read = /with (.*)\.$/.exec(textOf(note.model![0].content))![1]
  await ask(`CODE return (${read}).map((e) => e.id)`)
  const result = (await entries(ultimate)).find((e) => e.kind === 'pi.tool-result')!
  const ids = JSON.parse(/\[[\d,\s]*\]/.exec(textOf(result.model![0].content))![0])

  const own = (await entries(thread)).filter((e) => e.conversationId === thread)
  expect(own.map((e) => e.kind)).toEqual(
    expect.arrayContaining(['threads.start', 'pi.user', 'pi.assistant']),
  )
  expect(ids).toEqual(own.map((e) => e.id))
})

it("routes a thread's branch report to the thread, then to the source once the thread is closed", async () => {
  const { server, entries, ultimate, log, start } = await fixture()
  await post(server, `/api/conversations/${ultimate}/submit`, { text: 'hello' })
  await server.harness.waitForIdle(context)
  const agent = await (await server.harness.conversation(ultimate, context))!.agent(context)
  const tool = agent.deferred.find((candidate) => candidate.name === 'branch')
  if (tool)
    await server.harness.commit(
      (tx) => configure(tx, ultimate, { modelTools: { add: [tool] } }),
      context,
    )
  const thread = await start('BRANCH Explore')
  const reports = async () => (await log())?.messages.filter((m) => m.report) ?? []
  await until(async () => (await reports()).length === 1)
  const [first] = await reports()
  const branch = first.from as ConversationId
  expect(first.to).toBe(thread)
  await until(async () =>
    (await entries(ultimate)).some(
      (e) => e.kind === 'threads.note' && (e.data as { event?: string }).event === 'branched',
    ),
  )

  await post(server, '/api/extensions/conversations/actions/conclude', { args: { ids: [thread] } })
  await post(server, `/api/conversations/${ultimate}/submit`, { text: `SEND #${branch} later` })
  await until(async () => (await reports()).length === 2)
  await server.harness.waitForIdle(context)
  const [, second] = await reports()
  expect(second).toMatchObject({ from: branch, to: ultimate })
  expect(await reports()).toHaveLength(2)

  // A branch's message to its closed thread reaches the source as a note and leaves the thread closed.
  await post(server, `/api/conversations/${branch}/submit`, { text: `SEND #${thread} update` })
  await until(async () =>
    (await log())!.messages.some((m) => m.from === branch && m.text === 'update'),
  )
  await server.harness.waitForIdle(context)
  expect((await log())!.messages.find((m) => m.text === 'update')).toMatchObject({ to: ultimate })
  const delivered = (await entries(thread)).filter(
    (e) => e.kind === 'board.message' && (e.data as { text?: string }).text === 'update',
  )
  expect(delivered).toEqual([])
  const placed = (await entries(ultimate)).find(
    (e) => e.kind === 'board.message' && (e.data as { text?: string }).text === 'update',
  )
  expect((placed?.data as { delivery?: string } | undefined)?.delivery).toBe('note')
})

it('tells the source nothing when a thread closes its own finished branch together with itself', async () => {
  const { server, ultimate, log, start } = await fixture()
  await post(server, `/api/conversations/${ultimate}/submit`, { text: 'hello' })
  await server.harness.waitForIdle(context)
  const agent = await (await server.harness.conversation(ultimate, context))!.agent(context)
  const tool = agent.deferred.find((candidate) => candidate.name === 'branch')
  if (tool)
    await server.harness.commit(
      (tx) => configure(tx, ultimate, { modelTools: { add: [tool] } }),
      context,
    )
  const thread = await start('BRANCH Explore')
  const reports = async () => (await log())?.messages.filter((m) => m.report) ?? []
  await until(async () => (await reports()).length === 1)
  const branch = (await reports())[0].from as ConversationId
  await server.harness.waitForIdle(context)

  await server.extensions.invoke(
    'conversations',
    'conclude',
    { ids: [branch, thread] },
    new AbortController().signal,
    thread,
    'agent',
  )
  const [concluded] = await eventHost(() => server.harness, 'test').eventLog.recent({
    events: [Concluded],
  })
  expect(concluded.data).toEqual({
    conversations: [thread, branch].toSorted((a, b) => a - b),
    by: thread,
  })
  await until(
    async () =>
      ((await server.harness.snapshot(EventLog, ROOT_CONVERSATION_ID, context))?.cursors[
        'messages/concluded-by-another'
      ] ?? 0) >= concluded.id,
  )
  await server.harness.waitForIdle(context)
  expect(await reports()).toEqual([expect.objectContaining({ from: branch, to: thread })])
})

it('records replyTo (and omits note message) when forked from a specific entry', async () => {
  const { server, entries, ultimate, start } = await fixture()
  await post(server, `/api/conversations/${ultimate}/submit`, { text: 'first turn' })
  await server.harness.waitForIdle(context)
  const answer = (await entries(ultimate)).findLast((e) => e.kind === 'pi.assistant')!

  const thread = await start('follow up on this', answer.id)
  await until(async () => (await entries(thread)).some((e) => e.kind === 'pi.assistant'))
  await server.harness.waitForIdle(context)

  const startEntry = (await entries(thread)).find((e) => e.kind === 'threads.start')!
  expect(startEntry.data).toMatchObject({
    source: ultimate,
    at: answer.id,
    replyTo: answer.id,
  })
  const note = (await entries(ultimate)).find((e) => e.kind === 'threads.note')!
  expect(note.data).toMatchObject({ thread, event: 'started', title: 'follow up on this' })
  expect(note.data).not.toHaveProperty('message')
})

it('extracts summary and feature in threads.summary, persists feature to OverviewDoc, seeds child branches, and falls back to plain text', async () => {
  const summaryInputs: string[] = []
  const branchSummaryInputs: string[] = []
  let mode: 'json' | 'plain' = 'json'
  const { server, ultimate, log, start } = await fixture({
    onThreadSummary: (input) => {
      summaryInputs.push(input)
      return mode === 'json'
        ? '```json\n{"summary":"We discussed thread card colors.","feature":"  Thread   Cards  Extra Words  "}\n```'
        : 'Plain summary without JSON.'
    },
    onBranchSummary: (input) => {
      branchSummaryInputs.push(input)
      return JSON.stringify({
        activity: 'Explored thread cards.',
        title: 'Explore thread cards',
        summary: 'Exploring thread cards.',
        feature: 'Thread Cards Extra',
      })
    },
  })
  await post(server, `/api/conversations/${ultimate}/submit`, {
    text: 'we should make thread cards easier to tell apart',
  })
  await server.harness.waitForIdle(context)
  const agent = await (await server.harness.conversation(ultimate, context))!.agent(context)
  const tool = agent.deferred.find((candidate) => candidate.name === 'branch')
  if (tool)
    await server.harness.commit(
      (tx) => configure(tx, ultimate, { modelTools: { add: [tool] } }),
      context,
    )

  const thread = await start('add tag bubbles and hue borders to thread cards')
  await until(async () => {
    const overview = await server.harness.snapshot(Overview, ROOT_CONVERSATION_ID, context)
    return overview?.conversations[thread]?.feature === 'Thread Cards Extra'
  })
  await server.harness.waitForIdle(context)
  expect(summaryInputs[0]).toMatch(
    /^The thread: its opening message.*\n.*add tag bubbles and hue borders to thread cards\n\nBackground, not the thread:/,
  )
  expect(summaryInputs[0]).toContain('we should make thread cards easier to tell apart')
  expect(await server.harness.snapshot(Thread, thread, context)).toMatchObject({
    summary: 'We discussed thread card colors.',
  })

  await post(server, `/api/conversations/${thread}/submit`, { text: 'BRANCH ColorWork' })
  await until(async () => ((await log())?.messages.filter((m) => m.report) ?? []).length === 1)
  const branch = (await log())!.messages.find((m) => m.report)!.from as ConversationId
  await until(async () => {
    const overview = await server.harness.snapshot(Overview, ROOT_CONVERSATION_ID, context)
    return overview?.conversations[branch]?.feature === 'Thread Cards Extra'
  })
  await server.harness.waitForIdle(context)
  expect(
    branchSummaryInputs.some((input) => input.includes('Previous feature: Thread Cards Extra')),
  ).toBe(true)

  mode = 'plain'
  const plainThread = await start('plain fallback check')
  await until(
    async () =>
      (await server.harness.snapshot(Thread, plainThread, context))?.summary ===
      'Plain summary without JSON.',
  )
  await server.harness.waitForIdle(context)
  const overview = await server.harness.snapshot(Overview, ROOT_CONVERSATION_ID, context)
  expect(overview?.conversations[plainThread]?.feature).toBeUndefined()
})

it('rejects starting a thread from non-agent conversations', async () => {
  const { server, entries, ultimate, start } = await fixture()
  await post(server, `/api/conversations/${ultimate}/submit`, { text: 'hello' })
  await server.harness.waitForIdle(context)
  const thread = await start('existing thread')
  await until(async () => (await entries(thread)).some((e) => e.kind === 'pi.assistant'))
  await server.harness.waitForIdle(context)

  const created = await server.harness.commit(async (tx) => {
    const make = async (label?: string) => {
      const conv = await tx.createConversation({ ownership: { kind: 'ownerless' } })
      if (label !== undefined) (await tx.doc(Metadata, conv.id)).label = label
      return conv.id
    }
    return {
      coordinator: await make('coordinator'),
      lander: await make('lander'),
      worker: await make('worker'),
      unlabeled: await make(),
    }
  }, context)

  const cases = [
    { id: created.coordinator, label: 'coordinator' },
    { id: created.lander, label: 'lander' },
    { id: created.worker, label: 'worker' },
    { id: thread, label: 'thread' },
    { id: created.unlabeled, label: 'none' },
  ]
  for (const candidate of cases) {
    const res = await post(server, '/api/extensions/threads/actions/start', {
      args: { source: candidate.id, text: 'try to thread' },
    })
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(res.data.error).toContain('Only @ultimate and standing agents can start threads')
    expect(res.data.error).toContain(candidate.label)
  }
})

it("starts a thread after the source compacted: the first request begins with the source's last request", async () => {
  const { server, requests, ultimate, start } = await fixture()
  for (const text of ['plan the thing', 'and more']) {
    await post(server, `/api/conversations/${ultimate}/submit`, { text })
    await server.harness.waitForIdle(context)
  }
  const conversation = (await server.harness.conversation(ultimate, context))!
  await server.harness.waitForTask(await conversation.compact(undefined, context), context)
  await post(server, `/api/conversations/${ultimate}/submit`, { text: 'after compaction' })
  await server.harness.waitForIdle(context)
  const sourceRequest = requests.at(-1)!.messages

  const thread = await start('why?')
  await until(async () => requests.at(-1)!.messages.length > sourceRequest.length)
  await server.harness.waitForIdle(context)
  const threadRequest = requests.at(-1)!.messages
  expect(threadRequest.slice(0, sourceRequest.length)).toEqual(sourceRequest)
  const own = `You are conversation #${thread}.`
  expect(threadRequest.slice(sourceRequest.length).some((m) => m.content === own)).toBe(true)
})

it('a thread that compacted its own history is told its own number again', async () => {
  const { server, requests, ultimate, start } = await fixture()
  await post(server, `/api/conversations/${ultimate}/submit`, { text: 'plan the thing' })
  await server.harness.waitForIdle(context)
  const thread = await start('why?')
  const own = `You are conversation #${thread}.`
  await until(async () => requests.some((r) => r.messages.some((m) => m.content === own)))
  await server.harness.waitForIdle(context)
  await server.harness.commit(async (tx) => {
    for (let n = 0; n < 8; n++)
      await tx.appendEntry(thread, {
        kind: 'pi.user',
        model: [{ role: 'user', content: `Part ${n} ${'word '.repeat(4000)}`, timestamp: n }],
      })
  }, context)
  const conversation = (await server.harness.conversation(thread, context))!
  await server.harness.waitForTask(await conversation.compact(undefined, context), context)
  await post(server, `/api/conversations/${thread}/submit`, { text: 'after compaction' })
  await server.harness.waitForIdle(context)
  expect(requests.at(-1)!.messages.some((m) => m.content === own)).toBe(true)
})

it('Summarize & close writes one quiet summarized closed note in the source and concludes the thread; a reopened thread summarizes only what is new', async () => {
  const inputs: string[] = []
  const { server, entries, ultimate, start } = await fixture({
    onWrapUp: (input) => {
      inputs.push(input)
      return inputs.length === 1
        ? 'Decided: tag bubbles. Key was sk-abcdefghijklmnopqrstuvwxyz123456.'
        : 'Then: hue borders.'
    },
  })
  await post(server, `/api/conversations/${ultimate}/submit`, { text: 'main before fork' })
  await server.harness.waitForIdle(context)
  const thread = await start('talk about tags OPENAI_KEY=sk-live-supersecretvalue1234567890')
  await until(async () => (await entries(thread)).some((e) => e.kind === 'pi.assistant'))
  await server.harness.waitForIdle(context)
  const mainAnswers = async () =>
    (await entries(ultimate)).filter((e) => e.kind === 'pi.assistant').length
  const answersBefore = await mainAnswers()

  const wrap = () =>
    post(server, '/api/extensions/threads/actions/wrapUp', { args: { id: thread } })
  const first = await wrap()
  expect(first.data.error).toBeUndefined()
  const closedNotes = async () =>
    (await entries(ultimate)).filter(
      (e) => e.kind === 'threads.note' && (e.data as { event?: string }).event === 'closed',
    )
  await until(async () => (await closedNotes()).length === 1)
  await server.harness.waitForIdle(context)

  expect(inputs[0]).toContain('talk about tags')
  expect(inputs[0]).not.toContain('main before fork')
  expect(inputs[0]).not.toContain('supersecretvalue')
  const [note] = await closedNotes()
  expect(note.data).toMatchObject({ thread, event: 'closed' })
  const summary = (note.data as { summary?: string }).summary!
  expect(summary).toContain('Decided: tag bubbles.')
  expect(summary).not.toContain('abcdefghijklmnop')
  expect(textOf(note.model![0].content)).toContain(summary)
  const concluded = await eventHost(() => server.harness, 'test').eventLog.recent({
    events: [Concluded],
  })
  expect(concluded.some((event) => event.data.conversations.includes(thread))).toBe(true)
  expect(await mainAnswers()).toBe(answersBefore)
  expect(await server.harness.snapshot(Thread, thread, context)).not.toHaveProperty('wrapping')
  expect((await wrap()).data.error).toMatch(/already closed/)

  await post(server, `/api/conversations/${thread}/submit`, { text: 'and hue borders?' })
  await server.harness.waitForIdle(context)
  expect((await wrap()).data.error).toBeUndefined()
  await until(async () => (await closedNotes()).length === 2)
  await server.harness.waitForIdle(context)
  expect(inputs[1]).toContain('and hue borders?')
  expect(inputs[1]).not.toContain('talk about tags')
  expect(await closedNotes()).toHaveLength(2)
})

it('Summarize & close stops a busy thread first, and on a failed summary writes nothing and keeps the thread open', async () => {
  let fail = true
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  const { server, entries, ultimate, start } = await fixture({
    onWrapUp: () =>
      fail
        ? fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'provider down' })
        : 'Brief.',
  })
  await post(server, `/api/conversations/${ultimate}/submit`, { text: 'hello' })
  await server.harness.waitForIdle(context)
  const thread = await start('first')
  await until(async () => (await entries(thread)).some((e) => e.kind === 'pi.assistant'))
  await server.harness.waitForIdle(context)
  const closed = async () =>
    (await entries(ultimate)).some(
      (e) => e.kind === 'threads.note' && (e.data as { event?: string }).event === 'closed',
    )

  await post(server, '/api/extensions/threads/actions/wrapUp', { args: { id: thread } })
  await until(
    async () => (await server.harness.snapshot(Thread, thread, context))?.wrapFailed !== undefined,
  )
  expect((await server.harness.snapshot(Thread, thread, context))?.wrapFailed).toMatch(
    /Summary failed/,
  )
  expect(await closed()).toBe(false)
  const ui = await server.harness.snapshot(UiState, ROOT_CONVERSATION_ID, context)
  expect((ui?.['ext.conversations.concluded'] as number[] | undefined) ?? []).not.toContain(thread)

  fail = false
  server.host.faux!.appendResponses([
    async () => {
      await held
      return fauxAssistantMessage('slow answer')
    },
  ])
  const sent = post(server, `/api/conversations/${thread}/submit`, { text: 'keep going' })
  await until(async () =>
    (await entries(thread)).some((e) => textOf(e.model?.[0]?.content ?? '') === 'keep going'),
  )
  await post(server, '/api/extensions/threads/actions/wrapUp', { args: { id: thread } })
  release()
  await sent
  await until(closed)
  await server.harness.waitForIdle(context)
  expect(await server.harness.snapshot(Thread, thread, context)).not.toHaveProperty('wrapFailed')
})
