import { defineTheme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral";

/**
 * Tomato Live: tomato, leaf green and turmeric on enamel white. See DESIGN.md.
 * After an edit run `pnpm --filter @tomato/web theme` to rebuild the committed CSS and JS.
 */
const sans = { family: "Anek Latin Variable", fallbacks: "'Helvetica Neue', Arial, sans-serif" };

export const tomatoTheme = defineTheme({
  name: "tomato",
  extends: neutralTheme,
  typography: { scale: { base: 15, ratio: 1.22 }, body: sans, heading: { ...sans, weight: "700" } },
  radius: { base: 5, multiplier: 1 },
  motion: { tempo: 0.9, character: "expressive" },
  tokens: {
    "--color-accent": ["#d42c1c", "#e2402f"],
    "--color-on-accent": ["#ffffff", "#ffffff"],
    "--color-accent-muted": ["#d42c1c14", "#ff6b5729"],
    "--color-text-accent": ["#b52113", "#ff9c8d"],
    "--color-icon-accent": ["#d42c1c", "#ff7c6a"],
    "--color-text-primary": ["#10231b", "#eef4ef"],
    "--color-text-secondary": ["#52635a", "#a3b5aa"],
    "--color-background-body": ["#eaefeb", "#08140f"],
    "--color-background-surface": ["#ffffff", "#10211a"],
    "--color-background-card": ["#ffffff", "#10211a"],
    "--color-background-popover": ["#ffffff", "#183026"],
    "--color-background-muted": ["#f0f4f1", "#1a3228"],
    "--color-border": ["#d5ded8", "#234034"],
    "--color-border-emphasized": ["#b3c2b9", "#38594a"],
    "--shadow-low": "0 1px 0 light-dark(#10231b14, #00000059), 0 3px 8px -3px light-dark(#10231b29, #00000080)",
    "--shadow-med": "0 1px 0 light-dark(#10231b14, #00000059), 0 10px 22px -8px light-dark(#10231b47, #000000a6)",
    "--shadow-high": "0 2px 0 light-dark(#10231b14, #00000059), 0 26px 48px -16px light-dark(#10231b66, #000000cc)",
  },
  localTokens: {
    "--tl-leaf": ["#113b2b", "#0b2a1f"],
    "--tl-leaf-raised": ["#1c4d3a", "#163c2d"],
    "--tl-turmeric": ["#f2b01e", "#f5bd3d"],
    "--tl-available": ["#35b36b", "#3fc47a"],
    "--tl-route": ["#1f6b4d", "#7fd6ab"],
    // Orders over time. Checked for color blindness next to each other, on both surfaces.
    "--tl-chart-done": ["#1f8f5f", "#2fa06d"],
    "--tl-chart-riding": ["#d42c1c", "#e2402f"],
    "--tl-chart-waiting": ["#e0a100", "#c98a12"],
    "--tl-steel": ["#c3cdc7", "#2c4438"],
  },
  // Red stays red on the leaf-green frame.
  onDark: {
    tokens: {
      "--color-accent": "#e2402f",
      "--color-on-accent": "#ffffff",
      "--color-text-accent": "#ff9c8d",
      "--color-icon-accent": "#ff7c6a",
    },
  },
  components: {
    heading: { base: { fontStretch: "84%", letterSpacing: "-0.01em" } },
    button: { base: { fontWeight: "650" } },
    // The frame around every app is leaf green in both modes; the shells wrap it in the dark media theme.
    "app-shell": { base: { backgroundColor: "var(--color-background-body)" } },
    "app-shell-header": { base: { backgroundColor: "var(--tl-leaf)", borderBlockEndColor: "transparent" } },
    "app-shell-sidenav": { base: { backgroundColor: "var(--tl-leaf)" } },
    "top-nav": { base: { backgroundColor: "transparent" } },
    "side-nav": { base: { backgroundColor: "transparent" } },
  },
});
