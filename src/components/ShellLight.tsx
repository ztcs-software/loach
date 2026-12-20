import { useEffect, useRef, type RefObject } from "react";

/** The light's radius in px; `.shell-light` is twice this square. */
const RADIUS = 220;

/**
 * Fluent-style reveal light on the background layer: a soft glow that
 * follows the mouse over the title bar, sidebar and Parameters panel.
 *
 * It paints above the chat card's `.shell-dim` but below the shell's own
 * contents (the sidebar is z-10, the right slot comes after it), with the
 * chat card cut out of it, so the card is never lit. It's put away while
 * the pointer is over a card, off the shell or out of the window.
 */
export function ShellLight({ cardRef }: { cardRef: RefObject<HTMLElement | null> }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    const card = cardRef.current;
    if (!el || !card) return;
    let last: PointerEvent | null = null;
    let frame = 0;

    const paint = () => {
      frame = 0;
      if (!last) return;
      const x = last.clientX - RADIUS;
      const y = last.clientY - RADIUS;
      el.style.transform = `translate(${x}px, ${y}px)`;
      // The card's box, in the light's own coordinates.
      const r = card.getBoundingClientRect();
      el.style.setProperty("--hole", `${r.left - x}px ${r.top - y}px / ${r.width}px ${r.height}px`);
      const target = last.target as Element;
      const onShell =
        !!target.closest?.("[data-shell], [data-titlebar]") && !target.closest(".surface-card");
      el.style.opacity = onShell ? "1" : "0";
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(paint);
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      last = e;
      schedule();
    };
    // No related target: the pointer left the window.
    const onOut = (e: PointerEvent) => {
      if (e.relatedTarget) return;
      last = null;
      el.style.opacity = "0";
    };
    // The card moves without the pointer (the sidebar or a panel toggled).
    const resize = new ResizeObserver(() => last && schedule());
    resize.observe(card);

    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("pointerout", onOut);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerout", onOut);
      resize.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [cardRef]);

  return <div ref={ref} aria-hidden className="shell-light" />;
}
