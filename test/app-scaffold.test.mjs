import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { scaffoldApp, validateAppManifest } from "@contextbuild/factory";
import { temporary, exec } from "./helpers.mjs";

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return "http://127.0.0.1:" + server.address().port;
}

for (const kind of ["internal_app", "public_website"]) {
  test(kind + " builds in isolation, previews without credentials and runs behind the gate", async t => {
    const directory = join(await temporary(t), "export");
    const options = { directory, kind, name: "A & B", slug: "directory" };
    const manifest = scaffoldApp(options);
    assert.throws(() => scaffoldApp(options), /EEXIST/);
    const read = file => readFile(join(directory, file), "utf8");
    assert.deepEqual(validateAppManifest(JSON.parse(await read("context-app.json"))), manifest);
    assert.match(await read("EXPECTATIONS.md"), /## Front door/);
    assert.match(await read("EXPECTATIONS.md"), /## Real setup/);
    // Use the lockfile-installed packages, with no registry or source checkout in the export.
    const modules = join(directory, "node_modules");
    await mkdir(join(modules, "@contextbuild"), { recursive: true });
    await cp(join(directory, "kit"), join(modules, "@contextbuild/factory"), { recursive: true });
    for (const dep of ["react", "react-dom", "scheduler", "csstype", "@types", "undici-types"]) {
      await cp(join("node_modules", dep), join(modules, dep), { recursive: true });
    }
    const tsc = join(process.cwd(), "node_modules/typescript/bin/tsc");
    await exec(process.execPath, [tsc, "--skipLibCheck"], { cwd: directory });
    const { createAppServer } = await import(join(directory, "dist/app.js"));
    const preview = await listen(t, createAppServer(null, ":memory:"));
    const internal = kind === "internal_app";
    for (const state of ["realistic", "empty", "error"]) {
      const html = await (await fetch(preview + "/?state=" + state + "&width=phone")).text();
      assert.match(html, /aria-label="Preview"/);
      assert.match(html, /class="phone"/);
      assert.match(html, /A &amp; B/);
      if (state === "error") assert.match(html, /role="alert"/);
      else if (state === "realistic") assert.match(html, internal ? /Alder Studio/ : /Sam Taylor/);
      else assert.doesNotMatch(html, /Alder Studio|Sam Taylor/);
    }

    const key = randomBytes(32);
    let hits = 0;
    const bridgeUrl = await listen(t, createServer((req, res) => {
      hits++;
      assert.equal(req.url, internal ? "/clients/list" : "/public/leads");
      assert.equal(req.headers.authorization, internal ? "Bearer scoped" : undefined);
      assert.equal(req.headers["x-context-manifest-id"], "version1");
      res.end(JSON.stringify(internal ? { items: [{ id: "12", name: "<Printed>" }] } : { accepted: true }));
    }));
    const live = await listen(t, createAppServer({
      key, firmId: "firm", appId: "app", manifestId: "version1", bridgeUrl,
    }, join(directory, "app.sqlite")));
    assert.equal((await fetch(live + "/healthz")).status, 200);
    assert.equal((await fetch(live + "/?state=realistic")).status, 403);
    const ts = String(Math.floor(Date.now() / 1000));
    function request(path, method, theme) {
      const values = internal ? ["user", "firm", "app", "member", ts, theme, "scoped", "", ""]
        : ["", "firm", "app", "public", ts, "", "", "visitor", "https://example.org"];
      const headers = { "content-type": "application/x-www-form-urlencoded" };
      ["user-id", "firm-id", "app-id", "role", "auth-ts", "theme", "delegated-token", "visitor-key", "public-origin"]
        .forEach((name, i) => { headers["x-context-" + name] = values[i]; });
      headers["x-context-auth-sig"] = createHmac("sha256", key)
        .update([method, path, new URL(live).host, ...values].join("\n")).digest("hex");
      return fetch(live + path, { method, headers, body: method === "POST" ? "name=Sam&email=sam%40example.org" : undefined });
    }
    const page = await request("/?state=error&width=phone&theme=lurid", "GET", "brutalist:dark");
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.doesNotMatch(html, /aria-label="Preview"|class="phone"|Alder Studio|scoped/);
    if (internal) {
      assert.match(html, /data-theme="brutalist" data-mode="dark"/);
      assert.match(html, /&lt;Printed&gt;/);
      assert.deepEqual(await (await request("/theme", "GET", "lurid:light")).json(), { theme: "lurid", mode: "light" });
    } else {
      assert.match(html, /Send request/);
      assert.match(await (await request("/", "POST")).text(), /your request was received/);
    }
    assert.equal(hits, 1);
  });
}
