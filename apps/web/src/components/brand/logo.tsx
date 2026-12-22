/** Tomato Live mark: a tomato whose core is a live location ping. */
export function LogoMark({ size = 28 }: { size?: number }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true" width={size} height={size}>
      <path d="M16 6.2c-1.6-2.4-4.2-3-5.6-2.6 1 .9 1.9 2.2 2.3 3.4" fill="none" stroke="var(--color-success)" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M16 6.4c1.2-1.9 3.4-2.6 5.2-2.1-1.1 1.2-2.6 2.1-4.3 2.4" fill="var(--color-success)" />
      <circle cx="16" cy="18" r="11.5" fill="var(--color-accent)" />
      <circle cx="16" cy="18" r="6" fill="none" stroke="var(--color-on-accent)" strokeOpacity=".45" strokeWidth="1.4" />
      <circle cx="16" cy="18" r="2.6" fill="var(--color-on-accent)" />
    </svg>
  );
}
