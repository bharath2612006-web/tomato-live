import { cn } from "@/lib/utils";

/** Tomato Live mark: a tomato whose core is a live location ping. */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true" className={cn("size-8", className)}>
      <path d="M16 6.2c-1.6-2.4-4.2-3-5.6-2.6 1 .9 1.9 2.2 2.3 3.4" fill="none" stroke="#15803d" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M16 6.4c1.2-1.9 3.4-2.6 5.2-2.1-1.1 1.2-2.6 2.1-4.3 2.4" fill="#15803d" />
      <circle cx="16" cy="18" r="11.5" fill="var(--brand)" />
      <circle cx="16" cy="18" r="6" fill="none" stroke="#fff" strokeOpacity=".45" strokeWidth="1.4" />
      <circle cx="16" cy="18" r="2.6" fill="#fff" />
    </svg>
  );
}

export function Logo({ showName = false, className }: { showName?: boolean; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2", className)}>
      <LogoMark className="size-7" />
      {showName && (
        <span className="text-[15px] font-semibold tracking-tight">
          Tomato<span className="text-brand"> Live</span>
        </span>
      )}
    </span>
  );
}
