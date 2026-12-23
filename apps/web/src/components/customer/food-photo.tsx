import { Icon } from "@astryxdesign/core/Icon";
import { UtensilsCrossed } from "lucide-react";

/** A food photo that fills its box. Food without a photo gets a plain leaf-green plate. */
export function FoodPhoto({ src, alt, className = "", eager = false }: { src: string | null; alt: string; className?: string; eager?: boolean }) {
  return (
    <div className={`leaf relative overflow-hidden ${className}`}>
      {src ? (
        // The files are already sized WebP, so Next's image service has nothing to add.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt={alt} loading={eager ? "eager" : "lazy"} className="absolute inset-0 size-full object-cover transition-transform duration-500 ease-out group-hover:scale-[1.05] motion-reduce:transition-none motion-reduce:group-hover:scale-100" />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center"><Icon icon={UtensilsCrossed} size="lg" color="inherit" /></div>
      )}
    </div>
  );
}
