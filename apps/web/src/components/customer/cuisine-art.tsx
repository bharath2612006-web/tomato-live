import { Coffee, CookingPot, Pizza, Soup, UtensilsCrossed, Wheat, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/** Illustrative cuisine tile (no stock photos: we only ship assets we can license). */
const ART: Array<[RegExp, LucideIcon, string]> = [
  [/pizza|italian/i, Pizza, "from-[#fbe3d6] to-[#f6c9b3] text-[#a63a1c] dark:from-[#3a2219] dark:to-[#2a1812] dark:text-[#f0a184]"],
  [/biryani|mughlai/i, CookingPot, "from-[#fbecd0] to-[#f2d29a] text-[#8a5a0b] dark:from-[#382a14] dark:to-[#291f0f] dark:text-[#e8bf73]"],
  [/south indian|dosa/i, Wheat, "from-[#eef3dc] to-[#d6e4b0] text-[#4c6418] dark:from-[#26301a] dark:to-[#1c2413] dark:text-[#b5cf7e]"],
  [/noodle|asian/i, Soup, "from-[#f8dede] to-[#efbcbc] text-[#9b2c2c] dark:from-[#3a1f20] dark:to-[#2a1617] dark:text-[#ec9b9b]"],
  [/caf|breakfast|coffee/i, Coffee, "from-[#efe6dc] to-[#dccab6] text-[#6b4a2b] dark:from-[#30271f] dark:to-[#231c16] dark:text-[#d4b391]"],
];

export function CuisineArt({ cuisine, className, iconClass }: { cuisine?: string | null; className?: string; iconClass?: string }) {
  const [, Icon, tone] = ART.find(([re]) => re.test(cuisine ?? "")) ?? [null, UtensilsCrossed, "from-[#ececea] to-[#d9d9d6] text-[#3f3f46] dark:from-[#2a2a2c] dark:to-[#1f1f21] dark:text-[#a1a1aa]"];
  return (
    <div className={cn("flex items-center justify-center bg-gradient-to-br", tone, className)} aria-hidden>
      <Icon className={cn("size-10 opacity-80", iconClass)} strokeWidth={1.4} />
    </div>
  );
}
