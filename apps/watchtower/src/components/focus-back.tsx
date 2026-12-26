"use client"

import * as React from "react"
import { ChevronLeftIcon } from "lucide-react"
import { cn } from "cn"

import { renderAnchor, type RenderLink } from "@/lib/nav-link"

type FocusBackLink = {
  /** Where the control goes. Renders a link. */
  href: string
  onBack?: never
}

type FocusBackAction = {
  /** What the control does. Renders a button, for a back that is not a route. */
  onBack: () => void
  href?: never
}

type FocusBackProps = (FocusBackLink | FocusBackAction) & {
  /** The control's accessible name. Defaults to "Back". */
  label?: string
  /** Renders the link through the app's router. Defaults to a plain anchor. Link only. */
  renderLink?: RenderLink
  /** Receives the floating wrapper, for a consumer that measures it. */
  ref?: React.Ref<HTMLDivElement>
  /** The wrapper's data-slot. Defaults to "focus-back"; `app-shell` passes its own, so its consumers' selectors hold. */
  dataSlot?: string
}

const glassControl =
  "surface-glass border border-border/60 shadow-lg flex min-h-[clamp(44px,2.75rem,66px)] min-w-[clamp(44px,2.75rem,66px)] items-center justify-center rounded-full text-foreground outline-none transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring [&_svg]:size-5 [&_svg]:shrink-0"

/**
 * A floating round back control for a page with no top bar: a detail page, an article, a scanner. It
 * stays fixed in the top-left corner while the page scrolls, clear of the safe area. Show it only on a
 * page that has no header; a page with a top bar keeps its back button in the bar. Focus mode
 * (`chrome="none"`) on `AppShell` draws this same control for its `back`.
 */
function FocusBack({ href, onBack, label = "Back", renderLink = renderAnchor, ref, dataSlot = "focus-back" }: FocusBackProps) {
  return (
    <div
      ref={ref}
      data-slot={dataSlot}
      className="fixed top-[max(1rem,calc(var(--safe-t)+max(0.75rem,12px)))] left-[max(1rem,var(--safe-l))] z-50"
    >
      {href !== undefined ? (
        renderLink({
          href,
          "aria-label": label,
          className: cn(glassControl),
          children: <ChevronLeftIcon aria-hidden="true" />,
        })
      ) : (
        <button type="button" aria-label={label} onClick={onBack} className={cn(glassControl)}>
          <ChevronLeftIcon aria-hidden="true" />
        </button>
      )}
    </div>
  )
}

export { FocusBack, type FocusBackProps }
