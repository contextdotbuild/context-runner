import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { appKinds, renderPublishSummary, validateAppManifest } from "./app-manifest.js";
import { scaffoldApp } from "./app-scaffold.js";
import { holdoutSchema, runBakeoff } from "./bakeoff.js";
import { runCanary } from "./canary.js";
import { initProject } from "./init.js";
import { packageVersion } from "./release.js";
import { probeToolkit } from "./toolkit.js";

function tool<T extends z.ZodObject>(name: string, description: string, schema: T,
  call: (args: z.output<T>, signal: AbortSignal) => object | Promise<object>) {
  const inputSchema = z.toJSONSchema(schema, { target: "draft-7" }) as Tool["inputSchema"];
  delete inputSchema.$schema;
  return { definition: { name, description, inputSchema },
    run: (args: unknown, signal: AbortSignal) => call(schema.parse(args), signal) };
}

const empty = z.strictObject({});
const app = {
  name: z.string().min(1).max(120), slug: z.string().max(50).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  kind: z.enum(appKinds),
};
const permissions = z.array(z.string());
const manifest = z.strictObject({
  ...app, themeMode: z.enum(["context_design_system", "company_brand"]),
  scopes: z.strictObject({ read: permissions, writeInternal: permissions,
    proposeApprovals: permissions, publicIntake: permissions }),
});

const tools = [
  tool("factory_init", "Add missing EXPECTATIONS.md and verify:task in the working directory.", empty, initProject),
  tool("factory_scaffold_app", "Create a new app in a child directory named by its slug.",
    z.strictObject(app), args => {
      const result = scaffoldApp({ ...args, directory: args.slug });
      return { created: true, kind: result.kind };
    }),
  tool("factory_verify_manifest", "Check an inline context-app.json and summarize the grant.",
    z.strictObject({ manifest }), ({ manifest }) => {
      const checked = validateAppManifest(manifest);
      return { valid: true, summary: renderPublishSummary(checked) };
    }),
  tool("factory_probe_clis", "Report installed toolkit versions on the server PATH.", empty,
    async (_, signal) => ({ installed: await probeToolkit(process.env.PATH ?? "", signal) })),
  tool("factory_canary", "Exercise claim, follow-up and cancellation on a disposable task.", empty,
    (_, signal) => runCanary({ signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]) })),
  tool("factory_bakeoff_report", "Replay 12 to 20 matched tasks with settled receipts in microdollars.",
    holdoutSchema, runBakeoff),
];

export async function serveFactory(signal: AbortSignal) {
  const server = new Server({ name: "factory", version: await packageVersion() }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.map(t => t.definition) }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, request) => {
    const selected = tools.find(t => t.definition.name === params.name);
    try {
      if (!selected) throw new Error();
      const result = await selected.run(params.arguments ?? {}, AbortSignal.any([signal, request.signal]));
      return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: { ...result } };
    } catch {
      // Never return filesystem errors, invalid inputs, command output or receipt identifiers.
      return { isError: true, content: [{ type: "text", text: "Check the tool, arguments and project state." }] };
    }
  });
  signal.addEventListener("abort", () => void server.close(), { once: true });
  await server.connect(new StdioServerTransport());
}
