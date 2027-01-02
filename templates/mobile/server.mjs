import { createAppClient } from "@contextbuild/factory/app-sdk";
import manifest from "./context-app.json" with { type: "json" };

// Mount behind the team's sign-in gate. The phone never receives bridge credentials.
export async function directory(req, res, config) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  if (req.method !== "GET" || req.url !== "/clients") return res.writeHead(404).end();
  try {
    const client = createAppClient(req, { ...config, manifest });
    const { items } = await client.clients.list();
    res.end(items.map(item => item.name).join("\n") || "No clients yet.");
  } catch {
    res.writeHead(403).end("Could not open your directory.");
  }
}
