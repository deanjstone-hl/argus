import { cn } from "cn"

// A solid strip over the iPhone status bar area for pages with no app shell (login,
// focus and other bare pages). iOS drops its own top blur only when a solid element
// over 10px tall sits there, so the 12px floor keeps it above that at every text size.
export const statusStripClass =
  "pointer-events-none fixed inset-x-0 top-0 z-40 h-[calc(env(safe-area-inset-top)+max(0.75rem,12px))] bg-background"

type StatusStripProps = {
  className?: string
}

export const StatusStrip = ({ className }: StatusStripProps) => (
  <div data-slot="status-strip" aria-hidden="true" className={cn(statusStripClass, className)} />
)
