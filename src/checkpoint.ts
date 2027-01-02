import { z } from "zod";
import { id, type Authority } from "./authority.js";

// A caller may supply work facts, never the worker's authority, location or operation ledger.
const list = z.array(z.string().min(1).max(2000)).max(64);
export const workFacts = z.strictObject({
  lockedDecisions: list,
  documentRevisions: z.array(z.strictObject({ id, revision: id })).max(64),
  reviewed: z.array(z.strictObject({ repository: id, commit: id })).max(64),
  completed: list,
  outstanding: list,
  openApprovals: list,
}).partial().refine((facts) => Buffer.byteLength(JSON.stringify(facts)) <= 32768);
export type WorkFacts = z.infer<typeof workFacts>;

export type Checkpoint = Required<WorkFacts> & {
  originalRequest: string;
  corrections: string[];
  activeWorktree: string;
  constraints: Authority;
  completedOperations: string[];
};
export function checkpoint(originalRequest: string, activeWorktree: string, constraints: Authority): Checkpoint {
  return {
    originalRequest,
    activeWorktree,
    constraints,
    corrections: [],
    lockedDecisions: [],
    documentRevisions: [],
    reviewed: [],
    completed: [],
    outstanding: [],
    openApprovals: [],
    completedOperations: [],
  };
}
export function reloadCheckpoint(value: Checkpoint) {
  return "Saved context only. Do not repeat completed operations or act on pending approvals.\n" + JSON.stringify(value);
}
