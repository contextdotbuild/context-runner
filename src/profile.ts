import { checkAuthority, type Authority, type Grant } from "./authority.js";
import { RunnerError } from "./protocol.js";

export type ExecutionMode = "sandbox_yolo" | "local_workspace" | "local_yolo";
export type BuildDepth = "quick_change" | "verified_build";

export const depths = {
  quick_change: {
    label: "Quick Change", checks: ["build", "typecheck", "render"], renderChecks: 1,
    verificationRounds: 0, distinctFamilies: 0, maxRepairWaves: 0,
  },
  verified_build: {
    label: "Verified Build", checks: ["EXPECTATIONS.md", "build", "tests", "cross_family_review"],
    verificationRounds: 1, distinctFamilies: 2, maxRepairWaves: 1,
  },
} as const;

export function buildDepth(value: unknown): BuildDepth {
  if (value === "quick_change" || value === "verified_build") return value;
  throw new RunnerError("Choose quick_change or verified_build.");
}

/** Provisioning is a local setup input. A task or model choice cannot grant full access. */
export function executionProfile({ provisioned, fullAccess, depth = "quick_change" }: {
  provisioned?: string; fullAccess?: boolean; depth?: BuildDepth;
} = {}) {
  const executionMode: ExecutionMode = provisioned === "sandbox" || provisioned === "cloud_computer"
    ? "sandbox_yolo" : fullAccess ? "local_yolo" : "local_workspace";
  return { executionMode, buildDepth: buildDepth(depth), fullAccess: executionMode !== "local_workspace" };
}

/** Families come from execution receipts. Never infer them from the requested model or alias. */
export type ReviewReceipt = { actualFamily: string; actualModel: string; passed: boolean };
export function verifyBuild(depth: BuildDepth, evidence: {
  authority?: Authority; currentGrant?: Grant;
  build: boolean; typecheck?: boolean; renders?: number; expectations?: boolean; tests?: boolean;
  rounds: readonly (readonly ReviewReceipt[])[]; repairWaves: number;
}) {
  const { rounds, repairWaves } = evidence;
  const policy = depths[buildDepth(depth)];
  if (evidence.build !== true || rounds.length !== policy.verificationRounds ||
      !Number.isInteger(repairWaves) || repairWaves < 0 || repairWaves > policy.maxRepairWaves) return false;
  if ("renderChecks" in policy) return evidence.typecheck === true && evidence.renders === policy.renderChecks;
  if (evidence.expectations !== true || evidence.tests !== true) return false;
  const [reviews] = rounds;
  const families = new Set<string>();
  const executions = new Map<string, string>();
  for (const { actualFamily, actualModel, passed } of reviews) {
    if (passed !== true || typeof actualFamily !== "string" || !actualFamily.trim() ||
        typeof actualModel !== "string" || !actualModel.trim()) return false;
    const family = actualFamily.trim().toLowerCase();
    const model = actualModel.trim().toLowerCase();
    try { checkAuthority(evidence.authority ?? {}, family, evidence.currentGrant); } catch { return false; }
    if (executions.has(model) && executions.get(model) !== family) return false;
    executions.set(model, family);
    families.add(family);
  }
  return reviews.length === policy.distinctFamilies && families.size === policy.distinctFamilies;
}
