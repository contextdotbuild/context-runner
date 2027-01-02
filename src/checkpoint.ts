import type { Authority } from "./authority.js";

export type Checkpoint = {
  originalRequest: string;
  corrections: string[];
  lockedDecisions: string[];
  documentRevisions: { id: string; revision: string }[];
  reviewed: { repository: string; commit: string }[];
  activeWorktree: string;
  completed: string[];
  outstanding: string[];
  openApprovals: string[];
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
