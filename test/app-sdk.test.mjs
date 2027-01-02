import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { renderPublishSummary, validateAppManifest } from "@contextbuild/factory/app-manifest";
import { createAppClient, verifyAuthGate } from "@contextbuild/factory/app-sdk";

const internal = {
  name: "Directory", slug: "directory", kind: "internal_app", themeMode: "context_design_system",
  scopes: {
    read: ["team", "work", "clients"], writeInternal: [],
    proposeApprovals: ["approvals.propose", "work.update"], publicIntake: [],
  },
};
const site = {
  name: "Contact", slug: "contact", kind: "public_website", themeMode: "company_brand",
  scopes: { read: ["library.public:about"], writeInternal: [], proposeApprovals: [], publicIntake: ["leads.create"] },
};

test("Publish card describes the exact grant in canonical order", () => {
  assert.equal(renderPublishSummary(internal),
    "Can read: Clients, Work items, Team directory. Can propose: Work updates, Approval cards. Cannot read: Personal email, private 1:1s, or restricted channels.");
  assert.equal(renderPublishSummary(site),
    "Can read: Published Library page about. Can accept: Contact requests. Cannot read: Internal company data.");
  const app = structuredClone(internal);
  app.scopes.writeInternal = ["work.open", "leads.create"];
  assert.match(renderPublishSummary(app), /Can change: Create leads, Open work items\./);
  assert.deepEqual(validateAppManifest(site), site);
});

test("strict manifest shape and allowlists for every operation and audience", () => {
  for (const invalid of [null, {}, { ...internal, slug: "../escape" }, { ...site, name: " " },
    { ...internal, themeMode: "company_brand" }, { ...site, kind: "public" }, { ...site, secret: true },
    { ...internal, scopes: { ...internal.scopes, extra: [] } }]) assert.throws(() => validateAppManifest(invalid));
  for (const [manifest, group, values] of [
    [internal, "read", ["email.personal", "mail.unshared", "messages.1:1", "hr", "legal", "api.secrets", "constructor", "*"]],
    [internal, "publicIntake", ["leads.create"]], [internal, "writeInternal", ["approvals.propose", "secrets"]],
    [site, "read", [...internal.scopes.read, "leads", "library", "library.public:*", "library.public:", "library.public:../x"]],
    [site, "writeInternal", ["work.open", "leads.create"]], [site, "proposeApprovals", ["approvals.propose"]],
  ]) {
    for (const value of values) {
      assert.throws(() => renderPublishSummary({ ...manifest, scopes: { ...manifest.scopes, [group]: [value] } }));
    }
  }
  for (const read of [true, null, "clients", ["clients", "clients"], [{}], new Array(1)]) {
    assert.throws(() => validateAppManifest({ ...internal, scopes: { ...internal.scopes, read } }));
  }
});

const key = randomBytes(32);
const config = { key, firmId: "company", appId: "directory", kind: internal.kind };
const now = () => Math.floor(Date.now() / 1000);
function signed({ user = "alice", role = "member", theme = "trinket:dark", token = "delegation",
  visitor = "", origin = "", ts = now() } = {}) {
  const method = "POST", url = "/view?x=%2F", host = "Directory.example.org";
  const message = [method, url, "directory.example.org", user, "company", "directory", role,
    String(ts), theme, token, visitor, origin].join("\n");
  return { method, url, headers: {
    host, "x-context-user-id": user, "x-context-firm-id": "company", "x-context-app-id": "directory",
    "x-context-role": role, "x-context-auth-ts": String(ts), "x-context-theme": theme,
    "x-context-delegated-token": token, "x-context-visitor-key": visitor, "x-context-public-origin": origin,
    "x-context-auth-sig": createHmac("sha256", key).update(message).digest("hex"),
  } };
}
const publicFields = { user: "", role: "public", theme: "", token: "", visitor: "opaque", origin: "https://directory.example.org" };

test("all signed fields, target, time and deployment binding are required", () => {
  const req = signed();
  assert.deepEqual(verifyAuthGate(req, config), {
    userId: "alice", firmId: "company", appId: "directory", role: "member", theme: "trinket:dark",
  });
  for (const key of Object.keys(req.headers)) {
    for (const replacement of [undefined, "changed", [req.headers[key]]]) {
      assert.throws(() => verifyAuthGate({ ...req, headers: { ...req.headers, [key]: replacement } }, config));
    }
  }
  for (const change of [{ url: "/view?x=/" }, { method: "GET" }]) assert.throws(() => verifyAuthGate({ ...req, ...change }, config));
  for (const patch of [{ key: randomBytes(32) }, { appId: "another" }, { firmId: "another" }, { kind: site.kind }]) {
    assert.throws(() => verifyAuthGate(req, { ...config, ...patch }));
  }
  for (const invalid of [{ ts: now() - 31 }, { ts: now() + 60 }, { ts: "NaN" }, { user: "" }, { role: "" },
    { role: "public" }, { theme: "light\nextra" }, publicFields]) assert.throws(() => verifyAuthGate(signed(invalid), config));
});

async function bridge(t, manifest) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ headers: req.headers, path: req.url, method: req.method, args: JSON.parse(body) });
    if (req.url.endsWith("/clients/get")) return res.writeHead(403).end("private detail");
    if (req.url.endsWith("/team/list")) return res.writeHead(307, { location: "/other" }).end();
    res.end(JSON.stringify({ accepted: true, id: "receipt", items: [{ id: "visible" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const bridgeUrl = "http://127.0.0.1:" + server.address().port + "/api/app-bridge/v1/";
  const options = { ...config, manifest, manifestId: "published-1", bridgeUrl };
  return { requests, options };
}

test("authorized calls forward only signed delegation and the approved manifest, and respect server denials", async t => {
  const manifest = structuredClone(internal);
  manifest.scopes.read.push("library", "leads");
  manifest.scopes.writeInternal.push("leads.create", "work.open", "work.update");
  const { requests, options } = await bridge(t, manifest);
  const req = signed();
  req.headers.authorization = "Bearer untrusted";
  req.headers.cookie = "ignored";
  const client = createAppClient(req, options);
  assert.deepEqual((await client.clients.list({ limit: 1 })).items, [{ id: "visible" }]);
  await assert.rejects(client.clients.get("hidden"), { status: 403, message: "Context App Data Bridge returned HTTP 403" });
  await client.leads.list();
  await client.leads.get("lead");
  await client.leads.create({ name: "Sam", email: "sam@example.org" });
  await client.work.list();
  await client.work.open({ title: "Follow up" });
  await client.work.update("task", { status: "done" });
  await client.library.list();
  await client.library.read("page");
  await assert.rejects(client.team.list());
  const proposal = { title: "Send invoice", description: "Review invoice", approverId: "owner", action: "approvals.propose" };
  assert.equal((await client.approvals.propose(proposal)).id, "receipt");
  await assert.rejects(client.publicIntake.submitLead({}), /Permission/);
  assert.deepEqual(requests.map(r => r.path), ["clients/list", "clients/get", "leads/list", "leads/get", "leads/create",
    "work/list", "work/open", "work/update", "library/list", "library/read", "team/list", "approvals/propose"]
    .map(route => "/api/app-bridge/v1/" + route));
  assert.deepEqual(requests.at(-1).args, proposal);
  for (const { headers, method } of requests) {
    assert.equal(method, "POST");
    assert.equal(headers.authorization, "Bearer delegation");
    assert.equal(headers["x-context-app-id"], "directory");
    assert.equal(headers["x-context-firm-id"], "company");
    assert.equal(headers["x-context-manifest-id"], "published-1");
    assert.equal(headers.cookie, undefined);
    assert.equal(headers["x-context-role"], undefined);
  }
});

test("manifest grants cannot widen after verification or replace the user's delegation", async t => {
  const { requests, options } = await bridge(t, structuredClone(internal));
  const client = createAppClient(signed(), options);
  options.manifest.scopes.writeInternal.push("work.update");
  await assert.rejects(client.work.update("task", {}), /Permission/);
  await assert.rejects(client.library.list(), /Permission/);
  await assert.rejects(createAppClient(signed({ token: "" }), options).clients.list(), /Invalid/);
  assert.throws(() => createAppClient(signed(), { ...options, bridgeUrl: "http://company.example.org" }));
  assert.throws(() => createAppClient(signed(), { ...options, manifestId: "" }));
  const before = Date.now();
  t.mock.method(Date, "now", () => before + 31000);
  await assert.rejects(client.clients.list(), /Invalid/);
  assert.equal(requests.length, 0);
});

test("public intake needs signed visitor metadata, has no bearer and cannot access any internal route", async t => {
  const { requests, options } = await bridge(t, site);
  const client = createAppClient(signed(publicFields), options);
  const lead = { name: "Sam", email: "sam@example.org" };
  assert.deepEqual(await client.publicIntake.submitLead({ ...lead, visitorKey: "spoof", userId: "spoof" }), { accepted: true });
  for (const failure of [{ visitor: "" }, { origin: "" }]) {
    await assert.rejects(createAppClient(signed({ ...publicFields, ...failure }), options).publicIntake.submitLead(lead));
  }
  for (const fields of [{ token: "bad" }, { user: "bad" }, { role: "owner" }, { theme: "trinket" }]) {
    assert.throws(() => createAppClient(signed({ ...publicFields, ...fields }), options));
  }
  await assert.rejects(client.clients.list());
  await assert.rejects(client.library.read("about"));
  await assert.rejects(client.leads.create(lead));
  await assert.rejects(client.approvals.propose({ action: "approvals.propose" }));
  assert.equal(requests.length, 1);
  const { headers, path, args } = requests[0];
  assert.equal(path, "/api/app-bridge/v1/public/leads");
  assert.equal(headers.authorization, undefined);
  assert.equal(headers["x-context-visitor-key"], "opaque");
  assert.equal(headers["x-context-public-origin"], publicFields.origin);
  assert.deepEqual(args, lead);
});
