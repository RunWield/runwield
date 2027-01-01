/** Browser-owned colors, separate from layout, typography, and TUI settings. */
const DARK_COLORS = {
    "--rw-page-bg": "#0b1020",
    "--rw-surface": "#11182c",
    "--rw-surface-raised": "#161f38",
    "--rw-surface-muted": "#0e1426",
    "--rw-surface-strong": "#1c2744",
    "--rw-text": "#e2e8f0",
    "--rw-text-strong": "#f8fafc",
    "--rw-text-muted": "#cbd5e1",
    "--rw-text-dim": "#94a3b8",
    "--rw-accent": "#60a5fa",
    "--rw-accent-strong": "#93c5fd",
    "--rw-accent-text": "#bfdbfe",
    "--rw-on-accent": "#0b1020",
    "--rw-on-accent-strong": "#0b1020",
    "--rw-on-success": "#0b1020",
    "--rw-on-warning": "#0b1020",
    "--rw-on-error": "#0b1020",
    "--rw-on-brand": "#0b1020",
    "--rw-border": "#25324e",
    "--rw-border-strong": "#33456b",
    "--rw-success": "#22c55e",
    "--rw-error": "#f87171",
    "--rw-warning": "#f59e0b",
    "--rw-code": "#85cbbf",
    "--rw-code-bg": "#080d1a",
    "--rw-brand": "#85cbbf",
};

export type BrowserThemeColors = Record<keyof typeof DARK_COLORS, string>;

export interface BrowserTheme {
    name: string;
    colorScheme: "dark" | "light";
    colors: BrowserThemeColors;
}

/** A future theme replaces these color roles without changing component CSS. */
export const DARK_BROWSER_THEME: BrowserTheme = {
    name: "runwield-dark",
    colorScheme: "dark",
    colors: DARK_COLORS,
};
