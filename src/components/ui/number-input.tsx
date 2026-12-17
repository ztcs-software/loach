import * as React from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Input, type InputProps } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/** Decimal places in `n`, so 0.1 + 0.05 lands on 0.15. */
function decimals(n: number): number {
  const i = String(n).indexOf(".");
  return i < 0 ? 0 : String(n).length - i - 1;
}

/**
 * `raw` one `step` up or down, onto the step grid as the browser's spinner
 * goes (3000 up by 1024 is 3072), kept within `min`–`max`. Empty counts as 0.
 */
export function stepValue(raw: string, dir: 1 | -1, step: number, min?: number, max?: number): string {
  const v = raw.trim() === "" ? 0 : Number(raw);
  // Rounded first, so 0.3 / 0.05 counts as on the grid rather than 5.999….
  const q = Math.round((v / step) * 1e9) / 1e9;
  const k = dir > 0 ? Math.floor(q) + 1 : Math.ceil(q) - 1;
  let next = Number((k * step).toFixed(decimals(step)));
  if (min !== undefined) next = Math.max(min, next);
  if (max !== undefined) next = Math.min(max, next);
  return String(next);
}

export type NumberInputProps = Omit<InputProps, "type" | "min" | "max" | "step"> & {
  min?: number;
  max?: number;
  step?: number;
};

/**
 * A number field with up/down buttons of its own in place of the browser's
 * spinner, a grey native box on the glass fields. The buttons and the arrow
 * keys step within `min`–`max`; with a `min` of 0 or more a minus can't be
 * typed. Text it can't read as a number ("1e", a lone "-") goes when the
 * field is left: the browser reports that as an empty value, so the field
 * looked set while what it stood for had been cleared.
 * `className` sizes the field (height, width, margins).
 */
const NumberInput = React.forwardRef<HTMLInputElement, NumberInputProps>(
  ({ className, min, max, step = 1, disabled, onKeyDown, onBlur, ...props }, ref) => {
    const inner = React.useRef<HTMLInputElement>(null);
    React.useImperativeHandle(ref, () => inner.current!);

    const nudge = (dir: 1 | -1) => {
      const el = inner.current;
      if (!el) return;
      const next = stepValue(el.value, dir, step, min, max);
      if (next === el.value) return;
      // Set through the native setter and announced as input, so the
      // field's own onChange takes it as if typed.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, next);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };

    return (
      <div className={cn("relative h-10 w-full shrink-0", className)}>
        <Input
          {...props}
          ref={inner}
          type="number"
          min={min}
          max={max}
          step={step}
          disabled={disabled}
          onBlur={(e) => {
            // Shows what it holds, which by now is nothing. (Not refused as
            // it's typed: a "-" or "." on its way to a number is this too.)
            if (e.target.validity.badInput) e.target.value = "";
            onBlur?.(e);
          }}
          onKeyDown={(e) => {
            onKeyDown?.(e);
            if (e.defaultPrevented) return;
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              nudge(e.key === "ArrowUp" ? 1 : -1);
            } else if (e.key === "-" && min !== undefined && min >= 0) {
              e.preventDefault();
            }
          }}
          className="h-full pr-8 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        />
        <div className="absolute inset-y-1 right-2 flex w-5 flex-col">
          {([1, -1] as const).map((dir) => (
            <button
              key={dir}
              type="button"
              tabIndex={-1}
              aria-label={dir > 0 ? "Increase" : "Decrease"}
              disabled={disabled}
              // Keeps focus in the field, as the native spinner does, so a
              // field that saves on blur still does.
              onMouseDown={(e) => {
                e.preventDefault();
                inner.current?.focus();
              }}
              onClick={() => nudge(dir)}
              className="grid flex-1 place-items-center rounded-md text-foreground/45 transition-colors hover:bg-foreground/10 hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
            >
              {dir > 0 ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
            </button>
          ))}
        </div>
      </div>
    );
  },
);
NumberInput.displayName = "NumberInput";

export { NumberInput };
