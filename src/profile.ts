import { checkAuthority, type Authority, type Grant } from "./authority.js";
import { RunnerError } from "./errors.js";
import { matchesGlob } from "node:path";

export type ExecutionMode = "sandbox_yolo" | "local_workspace" | "local_yolo";
export const tiers = ["instant", "standard", "verified", "critical"] as const;
export type Tier = typeof tiers[number];
export type BuildDepth = Tier | "quick_change" | "verified_build";
export const quick_change = {
  label: "Quick Change", checks: ["build", "typecheck", "render"], renderChecks: 1,
  verificationRounds: 0, distinctFamilies: 0, maxRepairWaves: 0,
} as const;
export const verified_build = {
  label: "Verified Build", checks: [...quick_change.checks, "EXPECTATIONS.md", "tests", "cross_family_review"],
  renderChecks: 1, verificationRounds: 1, distinctFamilies: 2, maxRepairWaves: 1,
} as const;
export const depths = {
  quick_change, verified_build,
  instant: { label: "Instant", checks: ["build", "typecheck"], renderChecks: 0, verificationRounds: 0, distinctFamilies: 0, maxRepairWaves: 0 },
  standard: { ...quick_change, label: "Standard" },
  verified: { ...verified_build, label: "Verified" },
  critical: { ...verified_build, label: "Critical", checks: [...verified_build.checks, "scoped_mutation"] },
} as const;

export function isDepth(value: unknown): value is BuildDepth {
  return typeof value === "string" && Object.hasOwn(depths, value);
}
export function buildDepth(value: unknown): BuildDepth {
  if (isDepth(value)) return value;
  throw new RunnerError("Unknown build depth.");
}

export function raise(...values: Tier[]) {
  return tiers[Math.max(...values.map(value => tiers.indexOf(value)))];
}

export type Change = { path: string; lines: number; widened?: boolean; target?: string };
export function calibrate(changes: Change[], criticalPaths: string[] = [], requested: Tier = "instant", semantic: Tier = "instant") {
  const reasons = new Set<string>();
  const critical: string[] = [];
  const targets = new Set<string>();
  let floor: Tier = "instant";
  const match = (tier: Tier, rule: string) => { floor = raise(floor, tier); reasons.add(rule); };
  let lines = 0;
  for (const { path, lines: count, widened, target } of changes) {
    lines += count;
    const unit = /^(?:apps|packages|services|targets)\/([^/]+)\//.exec(path)?.[0] ?? target;
    if (unit) targets.add(unit);
    if (criticalPaths.some(pattern => matchesGlob(path, pattern) || path.startsWith(pattern.replace(/\/$/, "") + "/"))) {
      critical.push(path);
      match("critical", "criticalPaths");
    }
    if (/(^|\/)(auth|billing|permissions|redaction|privacy|external-send)([./_-]|$)/i.test(path))
      match("critical", "access, money or data protection");
    if (widened) match("critical", "scope widening");
    if (/(^|\/)(migrations?|migrate|backfills?|self-update|updater|release|supervisor|verification)([./_-]|$)/i.test(path))
      match("critical", "migration or release");
    if (/(^|\/)(routes?|api|schema|integrations?|targets?|context-app\.json|factory\.json|package(-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.(toml|lock)|requirements\.txt|pyproject\.toml|go\.(mod|sum))([./_-]|$)/i.test(path))
      match("verified", "route, schema, dependency or target");
    if (!/\.(mdx?|txt|rst|css|scss|less|po)$/i.test(path) && !/(^|\/)(copy|locales)\/.*\.json$/i.test(path))
      match("standard", "implementation");
  }
  if (targets.size > 1) match("critical", "multiple targets");
  if (changes.length > 3) match("standard", "more than three files");
  if (lines > 5) match("standard", "more than five lines");
  if (floor === "instant") reasons.add(changes.length ? "small copy, style or documentation" : "no changes");
  const depth = raise(floor, requested, semantic);
  if (depth !== floor) reasons.add("requested escalation");
  return { depth, floor, reasons: [...reasons], critical };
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
  if (evidence.typecheck !== true || (policy.renderChecks && evidence.renders !== policy.renderChecks)) return false;
  if (!policy.verificationRounds) return true;
  if (evidence.expectations !== true || evidence.tests !== true) return false;
  const [reviews] = rounds;
  const families = new Set<string>();
  const executions = new Map<string, string>();
  for (const { actualFamily, actualModel, passed } of reviews) {
    if (passed !== true || typeof actualFamily !== "string" || !actualFamily.trim() ||
        typeof actualModel !== "string" || !actualModel.trim()) return false;
    const family = actualFamily.trim().toLowerCase();
    const model = actualModel.trim().toLowerCase();
    if (family === "unknown" || model === "unknown") return false;
    try { checkAuthority(evidence.authority ?? {}, family, evidence.currentGrant); } catch { return false; }
    if (executions.has(model) && executions.get(model) !== family) return false;
    executions.set(model, family);
    families.add(family);
  }
  return reviews.length === policy.distinctFamilies && families.size === policy.distinctFamilies;
}
