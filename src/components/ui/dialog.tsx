import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

const Dialog = DialogPrimitive.Root;
const DialogPortal = DialogPrimitive.Portal;

const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      "fixed inset-0 z-50 bg-black/55 backdrop-blur-md data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
      className,
    )}
    {...props}
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

/** For a dialog's `onPointerDownOutside`: a press on the title bar isn't a
 *  dismissal. The bar sits above the overlay, and on Windows and Linux it is
 *  the only way to move or minimise the window — a drag there closed the
 *  dialog instead. Nor is one on a notification, above the overlay too:
 *  dismissing it took the dialog along, and what was typed in it. */
export function keepOpenOnTitleBar(e: { target: EventTarget | null; preventDefault: () => void }) {
  if (e.target instanceof Element && e.target.closest("[data-titlebar], [data-toasts]")) e.preventDefault();
}

/** For a dialog's `onOpenChange`, when it closes: a field that saves on being
 *  left never was when Escape or a press outside took it away, and what was
 *  typed in it was lost. */
export function leaveField() {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

/** Notes what has the keyboard as a dialog opens, for `DialogFrame` to give
 *  it back. Rendered inside the content, so it looks before a field in there
 *  takes the focus. */
function NoteFocus({ cameFrom }: { cameFrom: React.RefObject<Element | null> }) {
  React.useState(() => {
    let el = document.activeElement;
    // A menu's item is gone by the time the dialog closes; the button that
    // opened the menu isn't.
    for (let menu; (menu = el?.closest("[role=menu]")); )
      el = document.getElementById(menu.getAttribute("aria-labelledby") ?? "");
    cameFrom.current = el;
  });
  return null;
}

/** Radix's bare content, for a dialog with a look of its own (the full-screen
 *  previews). Radix gives the keyboard back only to a `DialogTrigger`, and no
 *  dialog here has one: it was left on the page, outside a dialog still open
 *  underneath. */
const DialogFrame = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>
>(({ children, ...props }, ref) => {
  const cameFrom = React.useRef<Element | null>(null);
  return (
    <DialogPrimitive.Content
      ref={ref}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        // Unless something else has taken it by now.
        if (document.activeElement === document.body && cameFrom.current instanceof HTMLElement) {
          cameFrom.current.focus({ preventScroll: true });
        }
      }}
      {...props}
    >
      <NoteFocus cameFrom={cameFrom} />
      {children}
    </DialogPrimitive.Content>
  );
});
DialogFrame.displayName = "DialogFrame";

const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    /** Suppress the built-in close button. For dialogs that block dismissal
     *  (e.g. mid-install), where a visible-but-inert X is a lie. */
    hideClose?: boolean;
  }
>(({ className, children, hideClose, onPointerDownOutside, ...props }, ref) => (
  <DialogPortal>
    <DialogOverlay />
    <DialogFrame
      ref={ref}
      className={cn(
        "glass-panel glass-dialog fixed left-1/2 top-1/2 z-50 grid w-full max-w-lg -translate-x-1/2 -translate-y-1/2 gap-4 rounded-3xl p-6 text-foreground",
        className,
      )}
      onPointerDownOutside={(e) => {
        keepOpenOnTitleBar(e);
        onPointerDownOutside?.(e);
      }}
      {...props}
    >
      {children}
      {/* `hideClose` is for dialogs that refuse dismissal outright — leaving
          a clickable X that silently does nothing is worse than no X. */}
      {!hideClose && (
        <DialogPrimitive.Close
          className="absolute right-4 top-4 rounded-full p-1.5 text-foreground/60 transition-colors hover:bg-foreground/10 hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none"
        >
          <X className="h-4 w-4" />
          <span className="sr-only">Close</span>
        </DialogPrimitive.Close>
      )}
    </DialogFrame>
  </DialogPortal>
));
DialogContent.displayName = DialogPrimitive.Content.displayName;

const DialogHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("flex flex-col space-y-1.5 text-left", className)} {...props} />
);
const DialogFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("flex flex-row justify-end gap-2", className)} {...props} />
);

const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn("text-lg font-semibold leading-none tracking-tight", className)}
    {...props}
  />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("text-sm text-foreground/55", className)}
    {...props}
  />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export {
  Dialog,
  DialogContent,
  DialogFrame,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
};
