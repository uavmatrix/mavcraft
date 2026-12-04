/** Colours come from CSS variables in src/styles.css (the UAVmatrix theme). */
// Lets opacity modifiers like `bg-bad/10` work with CSS-variable colours.
const c = (name) => `color-mix(in oklch, var(--${name}) calc(<alpha-value> * 100%), transparent)`;

/** @type {import('tailwindcss').Config} */
export default {
  darkMode: "class",
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        bg: c("bg"),
        panel: c("panel"),
        raised: c("raised"),
        line: c("line"),
        fg: c("fg"),
        muted: c("muted"),
        dim: c("dim"),
        primary: { DEFAULT: c("primary"), fg: c("primary-fg"), soft: c("primary-soft") },
        ok: c("ok"),
        warn: c("warn"),
        bad: c("bad"),
        route: c("route"),
      },
      fontFamily: {
        sans: ["Inter", "system-ui", "-apple-system", "Segoe UI", "sans-serif"],
        mono: ["JetBrains Mono", "ui-monospace", "SFMono-Regular", "Menlo", "Consolas", "monospace"],
      },
      fontSize: { xs: ["11px", "15px"], sm: ["12px", "16px"], base: ["13px", "18px"] },
    },
  },
  plugins: [],
};
