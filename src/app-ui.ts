import { contextThemes, themeTokens } from "./app-theme.js";
export { contextThemes };

export function parseContextTheme(value = "") {
  const [name, mode] = value === "light" || value === "dark" ? ["original", value] : value.split(":");
  return {
    theme: contextThemes.find(theme => theme === name) ?? "original",
    mode: mode === "light" || mode === "dark" ? mode : "system",
  } as const;
}

export function renderContextThemeCss(): string {
  return themeTokens + `
html { background-color:var(--canvas-base); background-image:var(--canvas-grid); }
body { margin:0; font:14px/1.4 var(--font-system-ui); color:var(--fg-text); }
* { box-sizing:border-box; }
.ctx-page { max-width:960px; margin:auto; padding:clamp(16px,4vw,40px); overflow-wrap:anywhere; }
.ctx-masthead { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px; margin-bottom:20px; }
.ctx-masthead h1 { font:var(--display-weight,650) 26px/1.2 var(--font-display,var(--font-system-ui)); letter-spacing:var(--display-tracking,-.02em); font-variation-settings:var(--display-variation,normal); color:var(--fg-strong); margin:0; }
.ctx-card { padding:clamp(18px,3vw,32px); background:var(--bg-raised); border-radius:var(--card-radius); box-shadow:var(--card-shadow); outline:1px solid var(--card-edge); }
.ctx-button,.ctx-input { font:inherit; padding:10px 14px; min-height:44px; border-radius:min(10px,var(--card-radius)); }
.ctx-button { display:inline-flex; align-items:center; justify-content:center; background:var(--fg-strong); color:var(--fg-inverse); border:0; font-weight:600; text-decoration:none; cursor:pointer; }
.ctx-button:hover { background:color-mix(in srgb,var(--fg-strong) 82%,var(--bg-raised)); }
.ctx-button:disabled { opacity:.55; cursor:default; }
.ctx-input { display:block; width:100%; margin-top:6px; border:1px solid var(--border-strong); background:var(--bg-raised); color:var(--fg-strong); font-size:16px; }
:focus-visible { outline:2px solid var(--accent-blue); outline-offset:2px; }
.ctx-table { width:100%; border-collapse:collapse; table-layout:fixed; }
.ctx-table :is(th,td) { text-align:left; padding:13px 6px; border-top:1px solid var(--hairline); }
.ctx-table th { color:var(--fg-quiet); font-size:13px; font-weight:500; }
.ctx-table tbody tr:hover { background:var(--bg-hover); }
.ctx-badge { font-weight:550; padding:4px 10px; border-radius:min(20px,var(--card-radius)); color:var(--fg-quiet); background:var(--bg-fill); }
.ctx-banner { padding:18px; background:var(--bg-fill); border-radius:min(12px,var(--card-radius)); }
.ctx-banner[role=alert] { color:var(--danger-ink); }
.ctx-banner a { color:var(--accent-deep); }
`;
}

// Bind once to React.createElement (or a compatible HTML renderer). The kit
// has no runtime import of React and never builds markup from unescaped text.
export function createAppUI<Node>(element: (tag: string, props: Record<string, unknown>, children: Node) => Node) {
  function primitive(tag: string, className: string, defaults = {}) {
    return ({ children, ...props }: { children?: Node } & Record<string, unknown>) =>
      element(tag, { ...defaults, ...props, className }, children as Node);
  }
  return {
    Page: primitive("main", "ctx-page"),
    Masthead: primitive("header", "ctx-masthead"),
    Card: primitive("section", "ctx-card"),
    Button: primitive("button", "ctx-button", { type: "button" }),
    Table: primitive("table", "ctx-table"),
    Badge: primitive("span", "ctx-badge"),
    Input: primitive("input", "ctx-input"),
    Empty: primitive("div", "ctx-banner", { role: "status" }),
    Loading: primitive("div", "ctx-banner", { role: "status", "aria-busy": true }),
    ErrorBanner: primitive("div", "ctx-banner", { role: "alert" }),
  };
}

// Serve this as a same-origin script. The endpoint returns only parseContextTheme's
// two public fields. System mode follows the browser without polling.
export const themeSyncScript = `
async function sync() {
  if (document.hidden) return;
  try {
    const response = await fetch("/theme", {cache:"no-store", redirect:"error"});
    if (!response.ok) return;
    const {theme, mode} = await response.json();
    Object.assign(document.documentElement.dataset, {theme, mode});
  } catch { /* Keep the last verified appearance while offline. */ }
}
document.addEventListener("visibilitychange", sync);
window.addEventListener("focus", sync);
setInterval(sync, 30000);
`;
