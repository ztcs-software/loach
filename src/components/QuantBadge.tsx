import { MetaChip } from "@/components/ui/page";

/** A model's quantization, e.g. "Q4_K_M"; nothing when it isn't known. */
export function QuantBadge({ quant }: { quant: string | null | undefined }) {
  return (
    quant && (
      <MetaChip title="Its quantization: how compactly the model is stored. Fewer bits make it smaller and less exact.">
        <span className="font-mono">{quant}</span>
      </MetaChip>
    )
  );
}
