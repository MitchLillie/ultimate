export type CardQuestion = {
  text: string
  kind: 'choice' | 'multi' | 'confirm' | 'text' | 'scale'
  ref?: string
  options?: {
    label: string
    key?: string
    detail?: string
    recommended?: boolean
    preview?: string
  }[]
  scale?: { min: number; max: number; low?: string; high?: string }
  placeholder?: string
}

export type Choice = {
  label: string
  key?: string
  detail?: string
  recommended?: boolean
  preview?: string
  custom?: true
}

export type Draft = { chosen: number[]; text?: string; other?: boolean }

export type CardState = {
  drafts: Record<number, Draft>
  note: string
  current: number
  text: string
}

export const CARDS_KEY = 'ext.questions.cards'

export const cardKey = (message: number) => `message:${message}`

export const EMPTY_CARD: CardState = { drafts: {}, note: '', current: 0, text: '' }

export const cardOf = (cards: Record<string, CardState>, card: string) => cards[card] ?? EMPTY_CARD

const steps = (question: CardQuestion) => {
  const { min = 1, max = 5 } = question.scale ?? {}
  return Array.from({ length: Math.max(0, max - min + 1) }, (_, i) => ({ label: String(min + i) }))
}

export function choices(question: CardQuestion): Choice[] {
  if (question.kind === 'text') return []
  if (question.kind === 'scale') return steps(question)
  return [
    ...(question.kind === 'confirm'
      ? [
          { label: 'Yes', key: 'y' },
          { label: 'No', key: 'n' },
        ]
      : (question.options ?? [])),
    { label: 'Something else…', custom: true },
  ]
}

export const position = (question: CardQuestion, index: number) => question.ref ?? String(index + 1)

export function keyOf(question: CardQuestion, index: number) {
  const list = choices(question)
  const choice = list[index]
  if (!choice) return undefined
  if (choice.key) return choice.key
  if (choice.custom && !list.some((c) => c.key === 'o')) return 'o'
  return index < 9 ? String(index + 1) : undefined
}
