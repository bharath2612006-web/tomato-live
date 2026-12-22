import { Icon } from "@astryxdesign/core/Icon";
import { Coffee, CookingPot, Pizza, Soup, UtensilsCrossed, Wheat, type LucideIcon } from "lucide-react";

/** Illustrated cuisine tile. No stock photos: only assets we may ship. */
const ART: Array<[RegExp, LucideIcon, string]> = [
  [/pizza|italian/i, Pizza, "bg-orange-subtle text-orange-vivid"],
  [/biryani|mughlai/i, CookingPot, "bg-yellow-subtle text-yellow-vivid"],
  [/south indian|dosa/i, Wheat, "bg-green-subtle text-green-vivid"],
  [/noodle|asian/i, Soup, "bg-red-subtle text-red-vivid"],
  [/caf|breakfast|coffee/i, Coffee, "bg-teal-subtle text-teal-vivid"],
];

export function CuisineArt({ cuisine, className = "" }: { cuisine?: string | null; className?: string }) {
  const [, icon, tone] = ART.find(([re]) => re.test(cuisine ?? "")) ?? [null, UtensilsCrossed, "bg-gray-subtle text-gray-vivid"];
  return (
    <div className={`flex items-center justify-center ${tone} ${className}`} aria-hidden>
      <Icon icon={icon} size="lg" color="inherit" />
    </div>
  );
}
