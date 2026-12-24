import type { ConversationId } from '@earendil-works/pi-durable'
import { ListChecks, RotateCw } from '@lucide/solid'
import { createSignal, Show } from 'solid-js'
import { Shimmer } from '@/components/ai/shimmer.solid.tsx'
import { Button } from '@/components/ui/button.solid.tsx'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog.solid.tsx'
import {
  api,
  errorMessage,
  notify,
  useConversationSummary,
  useDocOf,
  writerNow,
  writingAs,
} from '@/sdk/solid'
import { ConcludeAction, ThreadDoc } from '../conversations/refs.ts'
import { useConcluded } from '../conversations/ui.solid.tsx'
import { WrapUpAction } from './refs.ts'

export function useWrapUp(id: () => ConversationId) {
  const doc = useDocOf(id, ThreadDoc)
  const summary = useConversationSummary(id)
  const concluded = useConcluded()
  const [confirming, setConfirming] = createSignal(false)
  const closed = () => concluded().includes(id())
  const running = () => doc()?.wrapping !== undefined
  const failed = () => (running() || closed() ? undefined : doc()?.wrapFailed)
  const start = async (who: string | undefined = writerNow()) => {
    try {
      await writingAs(who, () => api.action(WrapUpAction, { id: id() }))
    } catch (failure) {
      notify({ level: 'error', message: errorMessage(failure) })
    }
  }
  const request = async () => {
    if (summary()?.busy) setConfirming(true)
    else await start()
  }
  return { closed, running, failed, confirming, setConfirming, request, start }
}

export type WrapUp = ReturnType<typeof useWrapUp>

export function WrapUpButton(props: { thread: ConversationId }) {
  const wrap = useWrapUp(() => props.thread)
  return (
    <Show when={!wrap.closed()}>
      <Show
        when={!wrap.running()}
        fallback={
          <span class="shrink-0 font-mono text-[0.6875rem]" data-thread-wrapping>
            <Shimmer>summarizing…</Shimmer>
          </span>
        }
      >
        <Show
          when={wrap.failed()}
          fallback={
            <Button
              aria-label={`Summarize and close thread #${props.thread}`}
              class="h-7 shrink-0 gap-1.5 px-2 font-mono text-[0.6875rem] font-normal text-muted-foreground"
              data-thread-wrap-up={props.thread}
              onClick={() => wrap.request()}
              size={null}
              title="Summarize this thread into its source, quietly, then close it"
              variant="ghost"
            >
              <ListChecks class="size-3.5" />
              <span class="@[30rem]:hidden">Wrap up</span>
              <span class="hidden @[30rem]:inline">Summarize & close</span>
            </Button>
          }
        >
          {(why) => (
            <span class="flex min-w-0 items-center gap-1" data-thread-wrap-failed>
              <span class="min-w-0 truncate font-mono text-[0.6875rem] text-error" title={why()}>
                {why()}
              </span>
              <Button
                aria-label={`Retry summarizing thread #${props.thread}`}
                class="h-7 shrink-0 gap-1 px-1.5 font-mono text-[0.6875rem] font-normal"
                onClick={() => wrap.start()}
                size={null}
                variant="ghost"
              >
                <RotateCw class="size-3" />
                Retry
              </Button>
              <Button
                aria-label={`Close thread #${props.thread} without a summary`}
                class="h-7 shrink-0 px-1.5 font-mono text-[0.6875rem] font-normal text-muted-foreground"
                onClick={() => api.action(ConcludeAction, { ids: [props.thread] })}
                size={null}
                variant="ghost"
              >
                Close
              </Button>
            </span>
          )}
        </Show>
      </Show>
      <WrapUpDialog thread={props.thread} wrap={wrap} />
    </Show>
  )
}

export function WrapUpDialog(props: { thread: ConversationId; wrap: WrapUp }) {
  return (
    <Dialog
      open={props.wrap.confirming()}
      onOpenChange={(open) => {
        if (!open) props.wrap.setConfirming(false)
      }}
    >
      <DialogContent class="gap-0 overflow-hidden p-0 sm:max-w-md" showCloseButton={false}>
        <div class="px-5 pt-5 pb-4">
          <DialogTitle class="text-[0.875rem] font-medium">
            Summarize & close #{props.thread}?
          </DialogTitle>
          <DialogDescription class="mt-2 text-[0.8125rem] leading-relaxed">
            The thread is still answering. This stops the answer, writes a summary of the thread
            into its source and closes it.
          </DialogDescription>
        </div>
        <div class="flex justify-end gap-2 border-t border-border/70 bg-sidebar px-5 py-3">
          <Button onClick={() => props.wrap.setConfirming(false)} size="sm" variant="ghost">
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={(_event, { source }) => {
              props.wrap.setConfirming(false)
              return props.wrap.start(source)
            }}
          >
            Stop, summarize & close
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
