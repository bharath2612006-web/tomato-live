/** Resolves theme tokens to plain colors for MapLibre, which cannot read CSS variables or light-dark(). */
export function cssColors<K extends string>(tokens: Record<K, string>): Record<K, string> {
  const probe = document.createElement("i");
  probe.hidden = true;
  document.body.append(probe);
  const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  const out = {} as Record<K, string>;
  for (const k in tokens) {
    probe.style.color = `var(${tokens[k]})`;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = getComputedStyle(probe).color;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    out[k] = `rgb(${r}, ${g}, ${b})`;
  }
  probe.remove();
  return out;
}

export const mapColors = () =>
  cssColors({
    accent: "--color-accent",
    ink: "--color-text-primary",
    surface: "--color-background-surface",
    muted: "--color-icon-disabled",
    success: "--color-success",
    warning: "--color-data-categorical-orange",
    info: "--color-info",
    batch: "--color-data-categorical-purple",
  });
export type MapColors = ReturnType<typeof mapColors>;
