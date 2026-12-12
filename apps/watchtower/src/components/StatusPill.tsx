import type { ComponentProps } from 'react'
import type { HealthStatus } from '@argus/watchtower-contract'
import { Badge } from '@/components/ui/badge'

// Status roles by severity, drawn from the theme's status tokens. Each state
// gets the matching badge variant, so a word and a dot say the state as well as
// the colour does, and the pair keeps its contrast in light and dark.
const STATUS_STYLES: Record<HealthStatus, { label: string; variant: ComponentProps<typeof Badge>['variant'] }> = {
  healthy: { label: 'Healthy', variant: 'success' },
  degraded: { label: 'Degraded', variant: 'warning' },
  unreachable: { label: 'Unreachable', variant: 'unreachable' },
  down: { label: 'Down', variant: 'critical' },
}

export default function StatusPill({ status }: { status: HealthStatus }) {
  const style = STATUS_STYLES[status]
  return (
    <Badge variant={style.variant} className="h-6 gap-1.5 border-current bg-transparent px-2.5">
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {style.label}
    </Badge>
  )
}
