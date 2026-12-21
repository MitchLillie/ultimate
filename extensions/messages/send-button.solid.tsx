import { Button } from '@/components/ui/button.solid.tsx'
import { cn } from '@/sdk/solid'

export type Phase = 'answering' | 'sending' | 'sent'

export function SendButton(props: {
  messageId: number
  phase: Phase
  disabled: boolean
  label: string
  onSend: () => Promise<void>
}) {
  const answering = () => props.phase === 'answering'
  const label = () => (answering() ? props.label : props.phase === 'sending' ? 'Sending…' : 'Sent')
  return (
    <Button
      size="sm"
      variant={answering() ? 'default' : 'outline'}
      data-send={props.phase}
      aria-label={`${label()}: answer to message ${props.messageId}`}
      disabled={props.disabled}
      onClick={props.onSend}
      class={cn(
        'min-w-22 touch-manipulation max-md:h-11 max-md:min-w-24 max-md:px-4',
        !answering() &&
          'border-brand/50 bg-brand/10 text-foreground dark:border-brand/50 dark:bg-brand/10',
        props.phase === 'sent' && 'disabled:opacity-100',
      )}
    >
      {label()}
    </Button>
  )
}
