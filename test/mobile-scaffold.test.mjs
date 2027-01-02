import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { checkMobileReleaseReadiness, scaffoldApp, validateAppManifest } from "@contextbuild/factory";
import { temporary } from "./helpers.mjs";

const project = { name: "Contacts", slug: "1-client-list", kind: "mobile_app" };
test("mobile exports repeatably, with separate native and server dependencies", async t => {
  const root = await temporary(t);
  const directory = join(root, "one");
  const second = join(root, "two");
  const manifest = scaffoldApp({ ...project, directory });
  scaffoldApp({ ...project, directory: second });
  assert.throws(() => scaffoldApp({ ...project, directory }), /EEXIST/);
  const read = file => readFile(join(directory, file), "utf8");
  for (const file of ["App.tsx", "app.json", "package.json", "exact.json", "context-app.json", "server.mjs"]) {
    assert.equal(await read(file), await readFile(join(second, file), "utf8"));
  }
  assert.deepEqual(validateAppManifest(JSON.parse(await read("context-app.json"))), manifest);
  assert.deepEqual(manifest.scopes, { read: ["clients"], writeInternal: [], proposeApprovals: [], publicIntake: [] });
  assert.throws(() => validateAppManifest({ ...manifest, scopes: { ...manifest.scopes, publicIntake: ["leads.create"] } }));
  const { expo } = JSON.parse(await read("app.json"));
  const exact = JSON.parse(await read(expo.extra.exactManifest));
  assert.equal(exact.app.id, expo.ios.bundleIdentifier);
  assert.equal(exact.app.id.replaceAll("-", "_"), expo.android.package);
  assert.deepEqual(exact.deploy.store, { ios: "A", android: "A" });
  assert.equal(new URL(exact.deploy.channels.prod).protocol, "https:");
  assert.deepEqual(exact.deploy.signing.keys, {});
  const pkg = JSON.parse(await read("package.json"));
  assert.equal(pkg.dependencies["@contextbuild/factory"], "file:kit");
  for (const dep of ["react", "react-native", "expo"]) assert.match(pkg.dependencies[dep], /^\d+\.\d+\.\d+$/);
  assert.match(await read("App.tsx"), /Sign in with Context/);
  assert.doesNotMatch(await read("App.tsx"), /app-sdk|process.env|delegated-token/);
  assert.match(await read("server.mjs"), /@contextbuild\/factory\/app-sdk/);

  await mkdir(join(directory, "node_modules/@contextbuild"), { recursive: true });
  await symlink(join(directory, "kit"), join(directory, "node_modules/@contextbuild/factory"));
  const { directory: handler } = await import(join(directory, "server.mjs"));
  const key = randomBytes(32);
  let hits = 0;
  async function listen(server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    return "http://127.0.0.1:" + server.address().port;
  }
  const bridgeUrl = await listen(createServer((req, res) => {
    hits++;
    assert.equal(req.url, "/clients/list");
    assert.equal(req.headers.authorization, "Bearer scoped");
    res.end(JSON.stringify({ items: [{ name: "Example Company" }] }));
  }));
  const origin = await listen(createServer((req, res) => handler(req, res,
    { key, firmId: "team", appId: "directory", manifestId: "one", bridgeUrl })));
  const url = origin + "/clients";
  assert.equal((await fetch(url)).status, 403);
  const values = ["person", "team", "directory", "member", String(Math.floor(Date.now() / 1000)), "", "scoped", "", ""];
  const headers = {};
  ["user-id", "firm-id", "app-id", "role", "auth-ts", "theme", "delegated-token", "visitor-key", "public-origin"]
    .forEach((name, i) => headers["x-context-" + name] = values[i]);
  headers["x-context-auth-sig"] = createHmac("sha256", key)
    .update(["GET", "/clients", new URL(url).host, ...values].join("\n")).digest("hex");
  assert.equal(await (await fetch(url, { headers })).text(), "Example Company");
  assert.equal(hits, 1);
});

const release = {
  customerId: "company", privacyPolicyUrl: "https://company.example/privacy",
  ios: { bundleId: "com.company.my-app", runner: "isolated_cloud_macos",
    account: { cli: "asc", ownerCustomerId: "company", active: true } },
  android: { packageId: "com.company.my_app", runner: "linux_android",
    account: { cli: "play", ownerCustomerId: "company", active: true } },
};
test("both customer-owned store accounts are required for the five-step handoff", () => {
  assert.equal(checkMobileReleaseReadiness(release).handoff.length, 5);
  for (const target of ["ios", "android"]) {
    const config = release[target];
    for (const account of [undefined, { ...config.account, active: false },
      { ...config.account, ownerCustomerId: "other" }, release[target === "ios" ? "android" : "ios"].account]) {
      const result = checkMobileReleaseReadiness({ ...release, [target]: { ...config, account } });
      assert.equal(result.ready, false);
      assert.deepEqual(result.handoff, []);
      assert.deepEqual(result.issues, [target === "ios" ? "apple_developer_account" : "google_play_account"]);
    }
  }
});

test("refuse mismatched runners, invalid identifiers and unsafe policy URLs", () => {
  const swapped = checkMobileReleaseReadiness({ ...release,
    ios: { ...release.ios, runner: release.android.runner }, android: { ...release.android, runner: release.ios.runner } });
  assert.deepEqual(swapped.issues, ["ios_runner", "android_runner"]);
  for (const value of ["bad", ".invalid", "a..b", "123.team", "app.name.", "app. name"]) {
    assert.deepEqual(checkMobileReleaseReadiness({ ...release, ios: { ...release.ios, bundleId: value },
      android: { ...release.android, packageId: value } }).issues, ["ios_bundle_id", "android_package_id"]);
  }
  for (const privacyPolicyUrl of ["", "http://example.com", "https://localhost", "https://user@example.com", "bad"]) {
    assert.deepEqual(checkMobileReleaseReadiness({ ...release, privacyPolicyUrl }).issues, ["privacy_policy_url"]);
  }
});
