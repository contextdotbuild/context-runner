import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { contextThemes, parseContextTheme, renderContextThemeCss, themeSyncScript } from "@contextbuild/factory/app-ui";
import { themeSource } from "../scripts/sync-app-theme.mjs";

test("the checked-in theme sheet matches the Back Office source and includes both modes for every palette", () => {
  const snapshot = readFileSync(new URL("../src/app-theme.ts", import.meta.url), "utf8");
  const repo = process.env.CONTEXT_THEME_SOURCE ?? "/home/bo/Code/backoffice";
  if (existsSync(repo)) {
    const pinned = snapshot.match(/Back Office ([a-f0-9]{40})/)[1];
    assert.equal(snapshot, themeSource(repo, pinned));
  }
  // Standalone CI has no Back Office checkout. Pin the complete source extraction there.
  assert.equal(createHash("sha256").update(snapshot).digest("hex"), "0d0325bf59ce09ac3a3a8d32ea0e4761a08ef7ad6e65f0aa7037ca7b5c61b49d");
  const css = renderContextThemeCss();
  assert.deepEqual(contextThemes, ["original", "brutalist", "trinket", "lurid"]);
  for (const name of contextThemes) {
    const block = css.split('[data-theme="' + name + '"] {')[1].split("}")[0];
    for (const role of ["canvas-base", "bg-raised", "fg-strong", "accent-blue"]) {
      assert.match(block, new RegExp("--" + role + ": light-dark\\(#[a-f0-9]{6}, #[a-f0-9]{6}\\);"));
    }
    assert.match(block, /--card-radius: \d+px;/);
    assert.match(block, /--card-shadow: [^;]+;/);
    for (const mode of ["light", "dark", "system"]) {
      assert.deepEqual(parseContextTheme(name + ":" + mode), { theme: name, mode });
      if (mode !== "system") assert.ok(css.includes(':root[data-mode="' + mode + '"] {\n  color-scheme: ' + mode));
    }
  }
  assert.deepEqual(parseContextTheme("dark"), { theme: "original", mode: "dark" });
  assert.match(css, /--font-system-ui:/);
  assert.doesNotMatch(css, /@import|url\(|@apply/);
  assert.deepEqual(parseContextTheme('"><script>'), { theme: "original", mode: "system" });
});

test("live sync updates on focus and polls only while visible, preserving the last theme on failure", async () => {
  const events = {}, dataset = {};
  let ok = true, calls = 0;
  const document = { documentElement: { dataset }, addEventListener(name, fn) { events[name] = fn; } };
  runInNewContext(themeSyncScript, {
    document, window: document, setInterval(fn) { events.tick = fn; },
    async fetch(url) {
      calls++;
      assert.equal(url, "/theme");
      return { ok, json: () => ({ theme: ok ? "trinket" : "lurid", mode: "dark" }) };
    },
  });
  await events.focus();
  assert.deepEqual(dataset, { theme: "trinket", mode: "dark" });
  ok = false;
  await events.tick();
  assert.equal(dataset.theme, "trinket");
  document.hidden = true;
  await events.visibilitychange();
  assert.equal(calls, 2);
});
