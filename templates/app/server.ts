import { readFileSync } from "node:fs";
import { createAppServer } from "./app.js";

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error("Missing " + name);
  return value;
}
const preview = process.argv.includes("--preview");
const config = preview ? null : {
  key: readFileSync("/run/context/identity"), appId: required("CONTEXT_APP_ID"),
  firmId: required("CONTEXT_FIRM_ID"), manifestId: required("CONTEXT_MANIFEST_ID"),
  bridgeUrl: required("CONTEXT_APP_BRIDGE_URL"),
};
createAppServer(config, preview ? ":memory:" : "/data/app.sqlite")
  .listen(Number(process.env.PORT ?? 8080), preview ? "127.0.0.1" : "0.0.0.0");
