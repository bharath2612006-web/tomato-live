import { defineTheme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral";

/**
 * Tomato Live: Astryx Neutral with a tomato accent on warm paper.
 * After an edit run `pnpm --filter @tomato/web theme` to rebuild the committed CSS and JS.
 */
export const tomatoTheme = defineTheme({
  name: "tomato",
  extends: neutralTheme,
  tokens: {
    "--color-accent": ["#cf2e26", "#d63d36"],
    "--color-on-accent": ["#ffffff", "#ffffff"],
    "--color-accent-muted": ["#cf2e2614", "#ff6b5f29"],
    "--color-text-accent": ["#b8261f", "#ff9a90"],
    "--color-icon-accent": ["#cf2e26", "#ff8075"],
    "--color-background-body": ["#f7f5f2", "#121110"],
    "--color-background-surface": ["#ffffff", "#1b1a19"],
    "--color-background-card": ["#ffffff", "#1b1a19"],
    "--color-background-popover": ["#ffffff", "#242221"],
    "--color-background-muted": ["#f3f0ec", "#262422"],
  },
});
