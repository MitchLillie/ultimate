import type { EntryRecord } from '@earendil-works/pi-durable'
import { settle } from '@ui-sdk/core/testing'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseConversationId, parseEntryId } from '../../../../lib/ids.shared.ts'
import { UI_REVISION } from '../../../../shared/protocol.ts'
import { FakeSource, fakeSubscriptions } from '../../../../test/web/fake-source.ts'
import { renderSolid } from '../../../../test/web/solid-dom-setup.ts'
import type { UiWrite } from '../../../../web/src/sdk/ui-state.ts'

const harness = vi.hoisted(() => ({
  sources: [] as FakeSource[],
  server: undefined as ReturnType<typeof fakeSubscriptions> | undefined,
  actions: [] as { path: string; args: unknown }[],
  write: vi.fn<UiWrite>(),
}))

vi.mock('../../../../web/src/sdk/client.ts', async () => {
  const { createStore } = await import('../../../../web/src/sdk/store.ts')
  const { createApi } = await import('../../../../web/src/sdk/api.ts')
  const { createReads } = await import('../../../../web/src/sdk/reads.ts')
  const { createRegistry } = await import('../../../../web/src/sdk/registry.ts')
  const { createUiState } = await import('../../../../web/src/sdk/ui-state.ts')
  const { answerReadsWith } = await import('../../../../test/web/fake-source.ts')
  const fetch = answerReadsWith(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path =
      typeof input === 'string' ? input : input instanceof Request ? input.url : input.href
    if (path.startsWith('/api/extensions/threads/actions/')) {
      const { args } = JSON.parse(init!.body as string) as { args: unknown }
      harness.actions.push({ path, args })
      return Response.json({ result: args })
    }
    return harness.server?.handle(path, init) ?? Response.json({ ok: true })
  })
  const store = createStore({
    eventSource: (url) => {
      const stream = new FakeSource(url)
      harness.sources.push(stream)
      return stream
    },
    fetch,
  })
  const api = createApi(store, { fetch })
  return {
    store,
    api,
    reads: createReads(api, store),
    registry: createRegistry(),
    uiState: createUiState(harness.write),
  }
})

import { store, uiState } from '../../../../web/src/sdk/client.ts'
import { ConversationScope, createTranscriptFrame, ExtensionName, Transcript } from '@/sdk/solid'
import { NoteEntry } from '../../entries.shared.ts'
import { NoteRow } from '../../note.solid.tsx'
import { WrapUpButton } from '../../wrap-up.solid.tsx'

const server = fakeSubscriptions(harness.sources)
harness.server = server
const source = parseConversationId(10)
const thread = parseConversationId(11)
const stream = () => harness.sources.at(-1)!

const sendConversations = (busy: boolean) =>
  stream().send('conversations', [
    { id: source, busy: false, title: 'Main' },
    {
      id: thread,
      busy,
      label: 'thread',
      title: 'Tags',
      forkOf: { conversationId: source, at: parseEntryId(5) },
    },
  ])

const sendThreadDoc = (value: Record<string, unknown>) =>
  server.of(thread)!.send('doc', { kind: 'conversations.thread', value: { source, ...value } })

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
  harness.actions.length = 0
  harness.write.mockReset().mockResolvedValue({ ok: true, rev: 1 })
  uiState.restarted()
  uiState.receive({ [UI_REVISION]: 0 })
  store.start()
  stream().open()
  sendConversations(false)
  store.show(source)
  flush()
})

afterEach(async () => {
  await uiState.flush()
  store.stop()
  vi.unstubAllGlobals()
})

function mount() {
  const view = renderSolid(() => (
    <ExtensionName value="threads">
      <WrapUpButton thread={thread} />
    </ExtensionName>
  ))
  return view
}

const press = async (element: Element | null) => {
  ;(element as HTMLButtonElement).click()
  await settle()
  flush()
}

it('starts Summarize & close at once on an idle thread', async () => {
  const view = mount()
  await settle()
  sendThreadDoc({})
  flush()
  await press(view.querySelector(`[data-thread-wrap-up="${thread}"]`))
  expect(harness.actions).toEqual([
    { path: '/api/extensions/threads/actions/wrapUp', args: { id: thread } },
  ])
  expect(document.querySelector('[role="dialog"]')).toBeNull()
})

it('asks before stopping a busy thread, then starts it', async () => {
  sendConversations(true)
  flush()
  const view = mount()
  await settle()
  sendThreadDoc({})
  flush()
  await press(view.querySelector(`[data-thread-wrap-up="${thread}"]`))
  expect(harness.actions).toEqual([])
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain('still answering')
  await press(
    [...dialog.querySelectorAll('button')].find(
      (b) => b.textContent === 'Stop, summarize & close',
    )!,
  )
  expect(harness.actions).toEqual([
    { path: '/api/extensions/threads/actions/wrapUp', args: { id: thread } },
  ])
})

it('shows progress while it runs and the failure with Retry after', async () => {
  const view = mount()
  await settle()
  sendThreadDoc({ wrapping: 7 })
  flush()
  expect(view.querySelector('[data-thread-wrapping]')).not.toBeNull()
  sendThreadDoc({ wrapFailed: 'Summary failed: provider down' })
  flush()
  expect(view.querySelector('[data-thread-wrap-failed]')?.textContent).toContain('provider down')
  await press(view.querySelector(`[aria-label="Retry summarizing thread #${thread}"]`))
  expect(harness.actions).toHaveLength(1)
})

it("renders a summarized closed note's brief in the source", async () => {
  const entry: EntryRecord = {
    id: parseEntryId(40),
    conversationId: source,
    kind: NoteEntry.kind,
    data: { thread, event: 'closed', title: 'Tags', summary: '**Decided:** blue tags.' },
    model: [{ role: 'user', content: 'Note: closed', timestamp: 1 }],
  }
  const { frame } = createTranscriptFrame(() => [entry])
  const view = renderSolid(() => (
    <ExtensionName value="threads">
      <ConversationScope value={source}>
        <Transcript value={frame}>
          <NoteRow core={null} entry={entry} />
        </Transcript>
      </ConversationScope>
    </ExtensionName>
  ))
  await settle()
  flush()
  const note = view.querySelector(`[data-thread-summary="${thread}"]`)!
  expect(note.textContent).toContain('thread summarized & closed')
  expect(note.querySelector('strong')?.textContent).toBe('Decided:')
})
