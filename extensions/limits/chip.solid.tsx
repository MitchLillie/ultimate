import { ExternalLink } from '@lucide/solid'
import { For, Show, createMemo } from 'solid-js'
import { Popover, PopoverContent } from '@/components/ui/popover.solid.tsx'
import { StatusPopoverTrigger } from '@/components/ui/status-trigger.solid.tsx'
import { ROOT, cn, formatAgo, formatDuration, useDocOf, useNow } from '@/sdk/solid'
import { ClaudeMark, OpenAIMark, OpenRouterMark } from './marks.solid.tsx'
import { STALE, hasReset, level, usage } from './usage.shared.ts'
import { LimitsDoc } from './refs.ts'
import type { OpenRouterReading, Reading } from './refs.ts'

const PROVIDERS = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    Mark: ClaudeMark,
    url: 'https://claude.ai/settings/usage',
  },
  {
    id: 'openai-codex',
    name: 'Codex',
    Mark: OpenAIMark,
    url: 'https://chatgpt.com/settings/usage',
  },
]
const OPENROUTER_URL = 'https://openrouter.ai/activity'

const dollars = (amount: number) =>
  amount > 0 && amount < 0.01 ? '<$0.01' : `$${amount.toFixed(2)}`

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

const linkClass =
  'group/link flex min-w-0 items-center gap-1.5 rounded-sm outline-none hover:underline focus-visible:ring-1 focus-visible:ring-ring'
const linkIconClass =
  'size-3 shrink-0 text-muted-foreground/60 transition-colors group-hover/link:text-foreground'

function Section(props: { provider: (typeof PROVIDERS)[number]; reading: Reading; now: number }) {
  const windows = () =>
    props.reading.windows.toSorted((a, b) => rank(a.name) - rank(b.name) || b.used - a.used)
  return (
    <section class="space-y-2 px-2 py-2" aria-label={`${props.provider.name} limits`}>
      <header class="flex items-center gap-1.5 text-[0.75rem] text-foreground">
        <a
          class={linkClass}
          href={props.provider.url}
          rel="noreferrer"
          target="_blank"
          title={`Open ${props.provider.name} usage`}
        >
          {props.provider.Mark({ class: 'size-3.5 shrink-0' })}
          <span class="whitespace-nowrap">{props.provider.name}</span>
          <Show when={props.reading.plan}>
            {(plan) => <span class="text-muted-foreground capitalize">{plan()}</span>}
          </Show>
          <ExternalLink aria-hidden="true" class={linkIconClass} />
        </a>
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

function OpenRouterSection(props: { reading: OpenRouterReading; now: number }) {
  const today = () => props.reading.today
  return (
    <section class="space-y-2 px-2 py-2" aria-label="OpenRouter usage">
      <header class="flex items-center gap-1.5 text-[0.75rem] text-foreground">
        <a
          class={linkClass}
          href={OPENROUTER_URL}
          rel="noreferrer"
          target="_blank"
          title="Open OpenRouter activity"
        >
          {OpenRouterMark({ class: 'size-3.5 shrink-0' })}
          <span class="whitespace-nowrap">OpenRouter</span>
          <ExternalLink aria-hidden="true" class={linkIconClass} />
        </a>
        <span class="ml-auto text-[0.6875rem] text-muted-foreground/70">
          {formatAgo(props.reading.at, props.now, { ago: true })}
        </span>
      </header>
      <Show when={today() !== undefined}>
        <div class="space-y-1 text-[0.6875rem]">
          <div class="flex items-baseline justify-between">
            <span class="text-muted-foreground">Today (UTC)</span>
            <span class="text-foreground/85 tabular-nums">{dollars(today()!)}</span>
          </div>
          <div class="text-muted-foreground/70">resets at 00:00 UTC</div>
        </div>
      </Show>
      <Show when={props.reading.error}>
        {(error) => (
          <div class="text-[0.6875rem] text-muted-foreground/70">
            {today() !== undefined ? 'Last refresh failed' : 'Usage unavailable'}: {error()}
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
  const openrouter = () => doc()?.openrouter
  const routerToday = () => openrouter()?.today
  const routerStale = () => {
    const reading = openrouter()
    return reading !== undefined && reading.at + STALE < now()
  }
  const worst = () =>
    shown()
      .map(({ used, limited }) => level(used, limited))
      .reduce<string | undefined>(
        (found, next) => (found === 'error' ? found : (next ?? found)),
        undefined,
      )
  const described = () =>
    [
      ...shown().map(
        ({ provider, used, limited, stale }) =>
          `${provider.name} ${Math.round(used)}%${limited ? ' limited' : ''}${stale ? ' (stale)' : ''}`,
      ),
      ...(routerToday() === undefined
        ? []
        : [`OpenRouter ${dollars(routerToday()!)} today${routerStale() ? ' (stale)' : ''}`]),
    ].join(', ')
  return (
    <Show when={shown().length || routerToday() !== undefined}>
      <Popover>
        <StatusPopoverTrigger aria-label={`Usage: ${described()}`} data-limits={worst() ?? 'ok'}>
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
            <Show when={routerToday() !== undefined}>
              <span
                class={cn('flex items-center gap-1', routerStale() && 'text-muted-foreground/60')}
                data-limits-provider="openrouter"
              >
                {OpenRouterMark({ class: 'size-3' })}
                <span class="tabular-nums">{dollars(routerToday()!)}</span>
              </span>
            </Show>
          </span>
        </StatusPopoverTrigger>
        <PopoverContent align="end" class="w-72 divide-y divide-border/70 p-0 font-mono" side="top">
          <For each={providers()} keyed={({ provider }) => provider.id}>
            {(listed) => (
              <Section provider={listed().provider} reading={listed().reading} now={now()} />
            )}
          </For>
          <Show when={openrouter()}>
            {(reading) => <OpenRouterSection reading={reading()} now={now()} />}
          </Show>
        </PopoverContent>
      </Popover>
    </Show>
  )
}
