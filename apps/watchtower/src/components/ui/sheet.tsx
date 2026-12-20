"use client"

import {
  Dialog as SheetRoot,
  DialogBackdrop,
  DialogClose,
  DialogContent as SheetPopup,
  DialogDescription as SheetDescriptionPart,
  DialogTitle as SheetTitlePart,
  DialogTrigger as SheetTriggerPart,
} from "@ui-sdk/react/dialog"
import { XIcon } from "lucide-react"
import * as React from "react"

import { cn } from "cn"
import { Button } from "@/components/ui/button"

function Sheet({ ...props }: React.ComponentProps<typeof SheetRoot>) {
  return <SheetRoot {...props} />
}

function SheetTrigger({ ...props }: React.ComponentProps<typeof SheetTriggerPart>) {
  return <SheetTriggerPart {...props} />
}

function SheetClose({ ...props }: React.ComponentProps<typeof DialogClose>) {
  return <DialogClose {...props} />
}

// A sheet is the SDK's dialog laid out against an edge. It renders in the browser's top layer, so
// there is nothing to portal to; the SDK's own bottom-sheet presentation is not used. The content
// keeps the SDK's `dialog-content` slot: the SDK finds a dialog's own content, for focus and
// nesting, by that slot, so a renamed slot (the old `sheet-content`) lets focus leave the sheet.
function SheetOverlay({ className, ...props }: React.ComponentProps<typeof DialogBackdrop>) {
  return (
    <DialogBackdrop
      render={<div data-slot="sheet-overlay" />}
      className={cn(
        "fixed inset-0 z-50 bg-black/10 transition-opacity duration-150 motion-reduce:transition-none data-ending-style:opacity-0 data-starting-style:opacity-0 supports-backdrop-filter:backdrop-blur-xs",
        className
      )}
      {...props}
    />
  )
}

// A sheet is a floating card: it sits inside the screen edges by the same inset as the app
// shell's floating top bar (0.5rem, plus the safe area), with rounded corners on every side
// and a soft shadow, and no border on the edge it slides from. The close button sits in the
// card's top-right corner. A bottom or top card stops short of the on-screen keyboard's
// dynamic viewport, so a long one scrolls instead of running under it.

function SheetContent({
  className,
  children,
  side = "right",
  showCloseButton = true,
  ...props
}: Omit<React.ComponentProps<typeof SheetPopup>, "children"> & {
  children?: React.ReactNode
  side?: "top" | "right" | "bottom" | "left"
  showCloseButton?: boolean
}) {
  return (
    <>
      <SheetOverlay />
      <SheetPopup
        data-side={side}
        className={cn(
          "fixed z-50 flex flex-col gap-4 overflow-y-auto overscroll-contain rounded-xl bg-popover bg-clip-padding text-sm text-popover-foreground shadow-lg ring-1 ring-foreground/10 dark:ring-foreground/20 contrast-more:ring-2 contrast-more:ring-foreground transition duration-200 ease-in-out motion-reduce:transition-none data-ending-style:opacity-0 data-starting-style:opacity-0 motion-reduce:data-ending-style:translate-none! motion-reduce:data-starting-style:translate-none!",
          "data-[side=bottom]:right-[calc(var(--safe-r)+0.5rem)] data-[side=bottom]:bottom-[calc(var(--safe-b)+0.5rem)] data-[side=bottom]:left-[calc(var(--safe-l)+0.5rem)] data-[side=bottom]:max-h-[calc(100dvh-var(--safe-t)-var(--safe-b)-1rem)] data-[side=bottom]:data-ending-style:translate-y-[2.5rem] data-[side=bottom]:data-starting-style:translate-y-[2.5rem]",
          "data-[side=left]:top-[calc(var(--safe-t)+0.5rem)] data-[side=left]:bottom-[calc(var(--safe-b)+0.5rem)] data-[side=left]:left-[calc(var(--safe-l)+0.5rem)] data-[side=left]:w-3/4 data-[side=left]:sm:max-w-sm data-[side=left]:data-ending-style:translate-x-[-2.5rem] data-[side=left]:data-starting-style:translate-x-[-2.5rem]",
          "data-[side=right]:top-[calc(var(--safe-t)+0.5rem)] data-[side=right]:bottom-[calc(var(--safe-b)+0.5rem)] data-[side=right]:right-[calc(var(--safe-r)+0.5rem)] data-[side=right]:w-3/4 data-[side=right]:sm:max-w-sm data-[side=right]:data-ending-style:translate-x-[2.5rem] data-[side=right]:data-starting-style:translate-x-[2.5rem]",
          "data-[side=top]:top-[calc(var(--safe-t)+0.5rem)] data-[side=top]:right-[calc(var(--safe-r)+0.5rem)] data-[side=top]:left-[calc(var(--safe-l)+0.5rem)] data-[side=top]:max-h-[calc(100dvh-var(--safe-t)-var(--safe-b)-1rem)] data-[side=top]:data-ending-style:translate-y-[-2.5rem] data-[side=top]:data-starting-style:translate-y-[-2.5rem]",
          className
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogClose
            render={
              <Button
                data-slot="sheet-close"
                variant="ghost"
                className="absolute top-3 right-3"
                size="icon-sm"
              />
            }
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogClose>
        )}
      </SheetPopup>
    </>
  )
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("flex flex-col gap-0.5 p-4", className)}
      {...props}
    />
  )
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("mt-auto flex flex-col gap-2 p-4", className)}
      {...props}
    />
  )
}

function SheetTitle({ className, ...props }: React.ComponentProps<typeof SheetTitlePart>) {
  return (
    <SheetTitlePart
      render={<h2 data-slot="sheet-title" />}
      className={cn(
        "cn-font-heading text-base font-medium text-foreground",
        className
      )}
      {...props}
    />
  )
}

function SheetDescription({
  className,
  ...props
}: React.ComponentProps<typeof SheetDescriptionPart>) {
  return (
    <SheetDescriptionPart
      render={<p data-slot="sheet-description" />}
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Sheet,
  SheetTrigger,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetFooter,
  SheetTitle,
  SheetDescription,
}
