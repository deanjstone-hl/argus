"use client"

import * as React from "react"
import { CheckIcon, ChevronDownIcon, LayoutGridIcon, MonitorIcon, MoonIcon, SunIcon } from "lucide-react"
import { cn } from "cn"

import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { renderAnchor, type RenderLink } from "@/lib/nav-link"
import type { ModePreference } from "@/lib/theme-preference"

type SwitcherApp = {
  id: string
  name: string
  href: string
  description?: string
  icon?: React.ReactNode
}

type AppSwitcherProps = {
  /** The current app's name, shown on the trigger. */
  appName: string
  /** Every app, the current one included. */
  apps: SwitcherApp[]
  currentAppId?: string
  /** The chosen Light / Dark / System. The quick toggle appears when `onModeChange` is given. */
  mode?: ModePreference
  onModeChange?: (mode: ModePreference) => void
  /**
   * On a phone (below 640px) show an apps icon in place of the name and chevron, so the name stops
   * competing with the page title beside it. The name stays for screen readers, and from 640px the
   * trigger is as it was. AppShell sets it when it is given a `pageTitle`.
   */
  compactOnPhone?: boolean
  /** List app names only: no icon and no description. Off by default. */
  namesOnly?: boolean
  renderLink?: RenderLink
  className?: string
}

const MODE_OPTIONS = [
  { value: "light", label: "Light", icon: SunIcon },
  { value: "dark", label: "Dark", icon: MoonIcon },
  { value: "system", label: "System", icon: MonitorIcon },
] as const

// From md (768px) the switcher is a popover under the trigger; below it, a bottom
// sheet. Phone first: with no answer from matchMedia (server render, first
// client render, jsdom) it is the sheet.
const DESKTOP_QUERY = "(min-width: 768px)"

const subscribeToDesktop = (onChange: () => void) => {
  if (typeof window.matchMedia !== "function") return () => {}
  const query = window.matchMedia(DESKTOP_QUERY)
  query.addEventListener("change", onChange)
  return () => query.removeEventListener("change", onChange)
}

const isDesktop = () => typeof window.matchMedia === "function" && window.matchMedia(DESKTOP_QUERY).matches

const useIsDesktop = () => React.useSyncExternalStore(subscribeToDesktop, isDesktop, () => false)

// The Light / Dark / System switch. The switcher shows it, and the shell's More sheet does when the
// colour mode sits there.
function ColourModeToggle({
  mode,
  onModeChange,
  className,
}: {
  mode?: ModePreference
  onModeChange: (mode: ModePreference) => void
  className?: string
}) {
  return (
    <div data-slot="app-switcher-mode" className={cn("flex flex-col gap-2 border-t px-4 py-3", className)}>
      <span className="text-xs font-medium text-muted-foreground">Colour mode</span>
      <ToggleGroup
        aria-label="Colour mode"
        variant="outline"
        spacing={0}
        value={mode ? [mode] : []}
        onValueChange={(value) => {
          const next = value[0] as ModePreference | undefined
          if (next && next !== mode) onModeChange(next)
        }}
        className="w-full"
      >
        {MODE_OPTIONS.map(({ value, label, icon: Icon }) => (
          <ToggleGroupItem key={value} value={value} className="min-h-11 flex-1 gap-1.5">
            <Icon aria-hidden="true" />
            {label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </div>
  )
}

// The app name in the shell's header; tapping it opens every app and the
// colour-mode quick toggle: a popover on desktop, a bottom sheet on a phone. The
// full theme list lives in the settings page's Appearance section.
function AppSwitcher({
  appName,
  apps,
  currentAppId,
  mode,
  onModeChange,
  compactOnPhone = false,
  namesOnly = false,
  renderLink = renderAnchor,
  className,
}: AppSwitcherProps) {
  const desktop = useIsDesktop()
  const [open, setOpen] = React.useState(false)

  if (apps.length === 0) {
    return (
      <span
        data-slot="app-switcher-name"
        className={cn("min-w-0 truncate font-heading text-[min(1rem,24px)] font-semibold", compactOnPhone && "max-sm:sr-only", className)}
      >
        {appName}
      </span>
    )
  }

  const trigger = (
    <Button
      data-slot="app-switcher-trigger"
      data-compact-on-phone={compactOnPhone ? "true" : undefined}
      variant="ghost"
      className={cn(
        "max-h-[66px] min-h-[clamp(44px,2.75rem,66px)] min-w-0 shrink gap-1 px-2 font-heading text-[min(1rem,24px)] font-semibold [&_svg]:size-[min(1rem,24px)]",
        compactOnPhone && "max-sm:min-w-[clamp(44px,2.75rem,66px)] max-sm:justify-center max-sm:px-0",
        className
      )}
    />
  )
  // Compact on a phone, the visible name gives way to a screen-reader-only label that says what the button
  // does: "Switch app, now in Reader". From 640px that label is gone and the name is shown, as before.
  const triggerContent = (
    <>
      {compactOnPhone ? <span className="sr-only sm:hidden">Switch app, now in {appName}</span> : null}
      <span className={cn("min-w-0 truncate", compactOnPhone && "max-sm:hidden")}>{appName}</span>
      {compactOnPhone ? <LayoutGridIcon data-slot="app-switcher-grid-icon" aria-hidden="true" className="sm:hidden" /> : null}
      <ChevronDownIcon data-slot="app-switcher-chevron" aria-hidden="true" className={cn(compactOnPhone && "max-sm:hidden")} />
    </>
  )

  const body = (
    <>
      <ul data-slot="app-switcher-list" className="flex flex-col gap-1 px-2">
        {apps.map((app) => {
          const current = app.id === currentAppId
          return (
            <li key={app.id}>
              {renderLink({
                href: app.href,
                "aria-current": current ? "true" : undefined,
                onClick: () => setOpen(false),
                className: cn(
                  "flex min-h-11 items-center gap-3 rounded-lg px-3 py-2 outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring",
                  current && "bg-muted"
                ),
                children: (
                  <>
                    {!namesOnly && app.icon ? (
                      <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground [&_svg]:size-4">
                        {app.icon}
                      </span>
                    ) : null}
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-sm font-medium">{app.name}</span>
                      {!namesOnly && app.description ? (
                        <span className="truncate text-xs text-muted-foreground">{app.description}</span>
                      ) : null}
                    </span>
                    {current ? <CheckIcon aria-hidden="true" className="size-4 shrink-0 text-primary-text" /> : null}
                  </>
                ),
              })}
            </li>
          )
        })}
      </ul>
      {onModeChange ? <ColourModeToggle mode={mode} onModeChange={onModeChange} /> : null}
    </>
  )

  if (desktop) {
    return (
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger render={trigger}>
          {triggerContent}
        </PopoverTrigger>
        <PopoverContent align="start" sideOffset={8} className="w-80 gap-0 p-0 py-2">
          <div className="flex flex-col gap-0.5 px-4 pt-1 pb-2">
            <PopoverTitle className="font-heading text-base font-semibold">Switch app</PopoverTitle>
            <PopoverDescription className="sr-only">Open another app, or change the colour mode.</PopoverDescription>
          </div>
          {body}
        </PopoverContent>
      </Popover>
    )
  }

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger render={trigger}>
        {triggerContent}
      </SheetTrigger>
      <SheetContent side="bottom">
        <SheetHeader>
          <SheetTitle>Switch app</SheetTitle>
          <SheetDescription className="sr-only">Open another app, or change the colour mode.</SheetDescription>
        </SheetHeader>
        {body}
      </SheetContent>
    </Sheet>
  )
}

export { AppSwitcher, ColourModeToggle }
export type { AppSwitcherProps, SwitcherApp }
