import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { validateAppManifest } from "@contextbuild/factory/app-manifest";
import { createAppClient, type BridgeConfig, type Client } from "@contextbuild/factory/app-sdk";
import { createAppUI, parseContextTheme, renderContextThemeCss, themeSyncScript } from "@contextbuild/factory/app-ui";

const manifest = validateAppManifest(JSON.parse(readFileSync(new URL("../context-app.json", import.meta.url), "utf8")));
const internal = manifest.kind === "internal_app";
const { Page, Masthead, Card, Button, Table, Badge, Input, Empty, ErrorBanner } =
  createAppUI<ReactNode>(createElement);
const css = renderContextThemeCss() + (internal ? "" : readFileSync(new URL("../brand.css", import.meta.url), "utf8")) + `
form { display:grid; gap:18px; }
nav { display:flex; flex-wrap:wrap; align-items:center; justify-content:center; gap:6px; padding:12px; background:var(--bg-raised); }
nav a { padding:8px; text-decoration:none; color:var(--fg-quiet); border-radius:6px; }
nav a[aria-current] { color:var(--fg-strong); background:var(--bg-fill); font-weight:600; }
.phone { max-width:390px; }
`;

function Switcher({ query }: { query: URLSearchParams }) {
  const choice = (key: string, value: string, label: string, initial: string) => {
    const next = new URLSearchParams(query);
    next.set(key, value);
    next.delete("cursor");
    return <a key={value} href={"?" + next} aria-current={(query.get(key) ?? initial) === value || undefined}>{label}</a>;
  };
  return <nav aria-label="Preview">
    <strong>Preview</strong>
    {["realistic", "empty", "error"].map(state => choice("state", state, state, "realistic"))}
    {choice("width", "desktop", "Desktop", "desktop")}
    {choice("width", "phone", "Phone (390px)", "desktop")}
  </nav>;
}

function Directory({ items, cursor }: { items: Client[]; cursor?: string | null }) {
  if (!items.length) return <Empty>No clients here yet. Add a client in Context to see them here.</Empty>;
  return <>
    <Table><thead><tr><th>Client name</th></tr></thead>
      <tbody>{items.map(client => <tr key={client.id}><td>{client.name}</td></tr>)}</tbody>
    </Table>
    {cursor && <a href={"?cursor=" + encodeURIComponent(cursor)}>Next page</a>}
  </>;
}

async function lead(req: IncomingMessage) {
  if (req.headers["content-type"] !== "application/x-www-form-urlencoded") throw new Error("Expected form");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw new Error("Form too large");
    chunks.push(chunk);
  }
  const form = new URLSearchParams(Buffer.concat(chunks).toString());
  const name = form.get("name")?.trim();
  const email = form.get("email")?.trim();
  if (!name || !email || name.length > 120 || email.length > 254 || !email.includes("@")) throw new Error("Invalid form");
  return { name, email };
}

const examples = ["Alder Studio", "Cedar & Finch", "North Street Books"].map((name, id) => ({ id: String(id), name }));

export function createAppServer(config: Omit<BridgeConfig, "manifest"> | null, database: string) {
  const preview = config === null;
  const db = new DatabaseSync(database);
  db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.prepare("INSERT OR IGNORE INTO settings VALUES ('heading', ?)").run(internal ? "Clients" : "Get in touch");
  const heading = db.prepare("SELECT value FROM settings WHERE key='heading'").get()!.value as string;

  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    const { pathname, searchParams: query } = new URL("http://localhost" + req.url);
    if (pathname === "/healthz") return void res.end("ok");
    const post = req.method === "POST";
    if (!(req.method === "GET" || (post && !internal && pathname === "/"))) return void res.writeHead(405).end();
    let context;
    try {
      context = config ? createAppClient(req, { ...config, manifest }) : null;
    } catch {
      return void res.writeHead(403).end("Access denied");
    }
    const appearance = parseContextTheme(internal ? context?.identity.theme ?? query.get("theme") ?? "" : "");
    if (pathname === "/theme" && internal) return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(appearance));
    if (pathname === "/sync.js" && internal) return void res.writeHead(200, { "Content-Type": "text/javascript" }).end(themeSyncScript);
    if (pathname !== "/") return void res.writeHead(404).end();

    const state = preview ? query.get("state") : null;
    let content: ReactNode;
    try {
      if (state === "error") throw new Error("Preview error");
      if (internal) {
        const page = context ? await context.clients.list({ cursor: query.get("cursor") ?? undefined })
          : { items: state === "empty" ? [] : examples };
        if (!Array.isArray(page.items) || !page.items.every(item => typeof item?.id === "string" && typeof item.name === "string")) {
          throw new Error("Invalid clients response");
        }
        content = <Directory {...page}/>;
      } else if (post) {
        const input = await lead(req);
        if (context && (await context.publicIntake.submitLead(input)).accepted !== true) throw new Error("Request declined");
        content = <Empty>{preview ? "Preview only. Nothing was sent." : "Thanks, your request was received."} <a href="/">Back</a></Empty>;
      } else {
        const sample = preview && state !== "empty";
        content = <form method="post">
          <label>Name<Input name="name" required maxLength={120} defaultValue={sample ? "Sam Taylor" : ""}/></label>
          <label>Email<Input name="email" type="email" required maxLength={254} defaultValue={sample ? "sam@example.org" : ""}/></label>
          <Button type="submit">{preview ? "Preview submission" : "Send request"}</Button>
        </form>;
      }
    } catch {
      res.statusCode = preview ? 200 : 502;
      content = <ErrorBanner>{internal ? "Couldn’t load clients." : "Couldn’t send your request."} <a href="/">Try again</a></ErrorBanner>;
    }

    const html = renderToStaticMarkup(<html lang="en" data-theme={appearance.theme} data-mode={appearance.mode}>
      <head>
        <meta charSet="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
        <title>{manifest.name}</title><style>{css}</style>
        {internal && !preview && <script defer src="/sync.js"/>}
      </head>
      <body>
        {preview && <Switcher query={query}/>}
        <div className={preview && query.get("width") === "phone" ? "phone" : undefined} style={{margin:"auto"}}>
          <Page><Card>
            <Masthead><h1>{heading}</h1><Badge>{manifest.name}</Badge></Masthead>
            {content}
          </Card></Page>
        </div>
      </body>
    </html>);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end("<!doctype html>" + html);
  });
  server.on("close", () => db.close());
  return server;
}
