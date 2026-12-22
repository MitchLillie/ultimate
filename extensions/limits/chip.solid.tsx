import { For, Show, createMemo } from 'solid-js'
import { Popover, PopoverContent } from '@/components/ui/popover.solid.tsx'
import { StatusPopoverTrigger } from '@/components/ui/status-trigger.solid.tsx'
import { ROOT, cn, formatAgo, formatDuration, useDocOf, useNow } from '@/sdk/solid'
import { ClaudeMark, OpenAIMark } from './marks.solid.tsx'
import { hasReset, level, usage } from './usage.shared.ts'
import { LimitsDoc } from './refs.ts'
import type { Reading } from './refs.ts'

const PROVIDERS = [
  { id: 'claude-code', name: 'Claude Code', Mark: ClaudeMark },
  { id: 'openai-codex', name: 'Codex', Mark: OpenAIMark },
]

const LABELS: Record<string, string> = {
  seven_day: 'Weekly',
  five_hour: '5 hours',
  seven_day_opus: 'Weekly · Opus',
  seven_day_sonnet: 'Weekly · Sonnet',
}
const label = (name: string) => LABELS[name] ?? name.replaceAll('_', ' ')
const rank = (name: string) => (name.startsWith('seven_day') ? 0 : 1)

const tone = (used: number, limited?: boolean) =>
  ({ error: 'text-error', warning: 'text-warning', none: undefined })[
    level(used, limited) ?? 'none'
  ]

const resetLine = (at: number, now: number) =>
  `resets ${new Date(at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })} · in ${formatDuration(at - now).replace(/ \d+[ms]$/, '')}`

function Bar(props: { used: number; limited?: boolean }) {
  return (
    <span class="relative h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <span
        class={cn(
          'absolute inset-y-0 left-0 rounded-full bg-current opacity-70',
          !level(props.used, props.limited) && 'text-foreground/60',
        )}
        style={{ width: `${Math.min(100, Math.max(0, props.used))}%` }}
      />
    </span>
  )
}

function Section(props: { provider: (typeof PROVIDERS)[number]; reading: Reading; now: number }) {
  const windows = () =>
    props.reading.windows.toSorted((a, b) => rank(a.name) - rank(b.name) || b.used - a.used)
  return (
    <section class="space-y-2 px-2 py-2" aria-label={`${props.provider.name} limits`}>
      <header class="flex items-center gap-1.5 text-[0.75rem] text-foreground">
        {props.provider.Mark({ class: 'size-3.5' })}
        <span>{props.provider.name}</span>
        <Show when={props.reading.plan}>
          {(plan) => <span class="text-muted-foreground capitalize">{plan()}</span>}
        </Show>
        <span class="ml-auto text-[0.6875rem] text-muted-foreground/70">
          {formatAgo(props.reading.at, props.now, { ago: true })}
        </span>
      </header>
      <For each={windows()} keyed={(window) => window.name}>
        {(window) => {
          const reset = () => hasReset(window(), props.now)
          return (
            <div class="space-y-1 text-[0.6875rem]">
              <div class="flex items-baseline justify-between">
                <span class="text-muted-foreground">{label(window().name)}</span>
                <span
                  class={cn(
                    'tabular-nums',
                    reset() ? 'text-muted-foreground' : tone(window().used, window().limited),
                  )}
                >
                  {reset() ? 'reset' : `${Math.round(window().used)}%`}
                </span>
              </div>
              <span class={cn('flex', !reset() && tone(window().used, window().limited))}>
                <Bar used={reset() ? 0 : window().used} limited={window().limited} />
              </span>
              <Show when={!reset() && window().resetsAt}>
                {(at) => <div class="text-muted-foreground/70">{resetLine(at(), props.now)}</div>}
              </Show>
            </div>
          )
        }}
      </For>
      <Show when={props.reading.error}>
        {(error) => (
          <div class="text-[0.6875rem] text-muted-foreground/70">
            {props.reading.windows.length ? 'Last refresh failed' : 'Limits unavailable'}: {error()}
          </div>
        )}
      </Show>
    </section>
  )
}

export function Chip() {
  const doc = useDocOf(() => ROOT, LimitsDoc)
  const now = useNow(60_000)
  const providers = createMemo(() =>
    PROVIDERS.flatMap((provider) => {
      const reading = doc()?.readings[provider.id]
      return reading ? [{ provider, reading }] : []
    }),
  )
  const shown = () =>
    PROVIDERS.flatMap((provider) => {
      const used = usage(doc()?.readings[provider.id], now())
      return used ? [{ provider, ...used }] : []
    })
  const worst = () =>
    shown()
      .map(({ used, limited }) => level(used, limited))
      .reduce<string | undefined>(
        (found, next) => (found === 'error' ? found : (next ?? found)),
        undefined,
      )
  const described = () =>
    shown()
      .map(
        ({ provider, used, limited, stale }) =>
          `${provider.name} ${Math.round(used)}%${limited ? ' limited' : ''}${stale ? ' (stale)' : ''}`,
      )
      .join(', ')
  return (
    <Show when={shown().length}>
      <Popover>
        <StatusPopoverTrigger
          aria-label={`Subscription usage limits: ${described()}`}
          data-limits={worst() ?? 'ok'}
        >
          <span class="flex items-center gap-2">
            <For each={shown()} keyed={({ provider }) => provider.id}>
              {(item) => (
                <span
                  class={cn(
                    'flex items-center gap-1',
                    item().stale ? 'text-muted-foreground/60' : tone(item().used, item().limited),
                  )}
                  data-limits-provider={item().provider.id}
                >
                  {item().provider.Mark({ class: 'size-3' })}
                  <span class="tabular-nums">{Math.round(item().used)}%</span>
                </span>
              )}
            </For>
          </span>
        </StatusPopoverTrigger>
        <PopoverContent align="end" class="w-72 divide-y divide-border/70 p-0 font-mono" side="top">
          <For each={providers()} keyed={({ provider }) => provider.id}>
            {(listed) => (
              <Section provider={listed().provider} reading={listed().reading} now={now()} />
            )}
          </For>
        </PopoverContent>
      </Popover>
    </Show>
  )
}
