import { z } from "zod";
import { RunnerError } from "./errors.js";

export const id = z
  .string()
  .min(1)
  .max(256)
  .refine((v) => v === v.trim());
export const grant = z.object({
  softwareTargetId: id,
  softwareGrantRevision: z.int().nonnegative(),
  softwareGrantUserId: id,
});
export type Grant = z.infer<typeof grant> & { revoked?: boolean };
const authority = grant
  .partial()
  .extend({
    expectedTurnId: id.optional(),
    sensitive: z.boolean().optional(),
    excludedFamilies: z.array(id).max(64).optional(),
  })
  .refine(
    (v) =>
      [v.softwareTargetId, v.softwareGrantRevision, v.softwareGrantUserId].every((x) => x === undefined) ||
      grant.safeParse(v).success,
  );
export type Authority = z.infer<typeof authority>;

export function authorityOf(value: unknown): Authority {
  const parsed = authority.safeParse(value);
  if (!parsed.success) throw new RunnerError("Invalid execution authority.");
  const a = parsed.data;
  if (a.sensitive || a.excludedFamilies)
    a.excludedFamilies = [
      ...new Set([...(a.excludedFamilies ?? []).map((v) => v.toLowerCase()), ...(a.sensitive ? ["anthropic"] : [])]),
    ];
  return a;
}

/** A new message can tighten an existing session, never erase its fences. */
export function inheritAuthority(prior: Authority, next: Authority): Authority {
  if (
    prior.softwareTargetId &&
    (prior.softwareTargetId !== next.softwareTargetId ||
      (prior.softwareGrantUserId === next.softwareGrantUserId && prior.softwareGrantRevision! > next.softwareGrantRevision!))
  ) {
    throw new RunnerError("Missing or stale software grant.");
  }
  return authorityOf({
    ...next,
    ...(prior.sensitive && { sensitive: true }),
    ...(prior.excludedFamilies && {
      excludedFamilies: [...new Set([...prior.excludedFamilies, ...(next.excludedFamilies ?? [])])],
    }),
  });
}

export function checkAuthority(policy: Authority, family: string, current?: Grant) {
  const a = authorityOf(policy);
  if (
    a.softwareTargetId &&
    (!current ||
      current.revoked ||
      current.softwareTargetId !== a.softwareTargetId ||
      current.softwareGrantRevision !== a.softwareGrantRevision ||
      current.softwareGrantUserId !== a.softwareGrantUserId)
  ) {
    throw new RunnerError("Software grant is unavailable, revoked or stale.");
  }
  if (
    !family.trim() ||
    (a.excludedFamilies?.length &&
      (family.trim().toLowerCase() === "unknown" || a.excludedFamilies.includes(family.trim().toLowerCase())))
  ) {
    throw new RunnerError("Provider family is excluded or unverified.");
  }
}
