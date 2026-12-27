import { scrubText } from '../../lib/scrub.shared.ts'
import type { NarrateRequest } from './refs.ts'

export { scrubText }

export const proseOf = (text: string) =>
  scrubText(text.replace(/\*\*|`|^#{1,6}\s+/gm, ''))
    .replace(/\n\s*\n+/g, '\n')
    .trim()

const clean = (text: string) => scrubText(text).replace(/\s+/g, ' ').trim()
const cap = (text: string | undefined, limit: number) =>
  text === undefined ? undefined : clean(text).slice(0, limit) || undefined

export function sanitizeNarratorRequest(input: NarrateRequest): NarrateRequest {
  return {
    runKey: cap(input.runKey, 120) ?? '',
    phase: cap(input.phase, 32) ?? '',
    prompt: cap(input.prompt, 300),
    steps: input.steps.slice(-5).map(({ kind, name, summary, status, result }) => ({
      kind,
      name: cap(name, 40),
      summary: clean(summary).slice(0, 140),
      status,
      result: cap(result, 100),
    })),
    thinking:
      input.thinking === undefined ? undefined : clean(input.thinking).slice(-400) || undefined,
    previousLine: cap(input.previousLine, 100),
  }
}
