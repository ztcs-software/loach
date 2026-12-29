import { Cpu } from "lucide-react";
import { LOGOS, modelMaker } from "@/lib/modelMakers";
import { cn } from "@/lib/utils";

/** A logo in the text's colour. The name is always beside it, so it's hidden
 *  from screen readers. */
export function MakerLogo({ logo, className }: { logo: keyof typeof LOGOS; className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" className={cn("shrink-0", className)}>
      <path d={LOGOS[logo]} />
    </svg>
  );
}

/** The logo of the model's maker; a plain chip for one without. */
export function ModelIcon({ name, className }: { name: string; className?: string }) {
  const logo = modelMaker(name)?.logo;
  return logo ? <MakerLogo logo={logo} className={className} /> : <Cpu aria-hidden className={cn("shrink-0", className)} />;
}

/** "by Google", to go after or under the model's name; nothing for one whose
 *  maker isn't known. */
export function MadeBy({ name, className }: { name: string; className?: string }) {
  const maker = modelMaker(name);
  return maker && <span className={cn("shrink-0 font-normal text-foreground/50", className)}>by {maker.name}</span>;
}
