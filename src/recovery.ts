import { join } from "node:path";
import { readBundle } from "./instructions.js";
import { Journal } from "./journal.js";
import { privateDirectory } from "./secrets.js";
import type { Paths } from "./state.js";
import { RunnerError } from "./protocol.js";

/** Offline recovery has no transport, task dispatcher, subprocess or budget authority. */
export async function recover(paths: Paths, file: string) {
  if (!(await privateDirectory(paths.root, false))) throw new RunnerError("No trusted recovery configuration.");
  const journal = new Journal(paths.journal);
  try {
    const bundle = await readBundle(file, join(paths.root, "secrets", "recovery-trust.json"), journal);
    return { offline: true, customerWork: false, spending: false, manifest: bundle.manifest, instructions: bundle.content };
  } finally {
    journal.close();
  }
}
