import { Coffee, CookingPot, Pizza, Soup, UtensilsCrossed, Wheat, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/** Illustrative cuisine tile (no stock photos: we only ship assets we can license). */
const ART: Array<[RegExp, LucideIcon, string]> = [
  [/pizza|italian/i, Pizza, "from-[#fbe3d6] to-[#f6c9b3] text-[#a63a1c]"],
  [/biryani|mughlai/i, CookingPot, "from-[#fbecd0] to-[#f2d29a] text-[#8a5a0b]"],
  [/south indian|dosa/i, Wheat, "from-[#eef3dc] to-[#d6e4b0] text-[#4c6418]"],
  [/noodle|asian/i, Soup, "from-[#f8dede] to-[#efbcbc] text-[#9b2c2c]"],
  [/caf|breakfast|coffee/i, Coffee, "from-[#efe6dc] to-[#dccab6] text-[#6b4a2b]"],
];

export function CuisineArt({ cuisine, className, iconClass }: { cuisine?: string | null; className?: string; iconClass?: string }) {
  const [, Icon, tone] = ART.find(([re]) => re.test(cuisine ?? "")) ?? [null, UtensilsCrossed, "from-[#ececea] to-[#d9d9d6] text-[#3f3f46]"];
  return (
    <div className={cn("flex items-center justify-center bg-gradient-to-br", tone, className)} aria-hidden>
      <Icon className={cn("size-10 opacity-80", iconClass)} strokeWidth={1.4} />
    </div>
  );
}
