// These are exact wire identifiers. Unknown permissions are never inferred from prose.
const reads = { clients: "Clients", leads: "Leads", work: "Work items", library: "Library", team: "Team directory" };
const writes = { "leads.create": "Create leads", "work.open": "Open work items", "work.update": "Update work items" };
const proposals = { "work.update": "Work updates", "approvals.propose": "Approval cards" };
const intake = { "leads.create": "Contact requests" };

export const appKinds = ["internal_app", "public_website", "mobile_app"] as const;
export type AppKind = typeof appKinds[number];
export type AppManifest = {
  name: string;
  slug: string;
  kind: AppKind;
  themeMode: "context_design_system" | "company_brand";
  scopes: {
    read: (keyof typeof reads | `library.public:${string}`)[];
    writeInternal: (keyof typeof writes)[];
    proposeApprovals: (keyof typeof proposals)[];
    publicIntake: (keyof typeof intake)[];
  };
};

function fields(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error("Expected exactly " + keys.join(", "));
  }
  return value as Record<string, unknown>;
}

function permissions<T extends string>(value: unknown, allowed: (scope: string) => scope is T): T[] {
  if (!Array.isArray(value)) throw new Error("Expected a list of permissions");
  const result: T[] = [];
  for (const scope of value) {
    if (typeof scope !== "string" || !allowed(scope) || result.includes(scope)) {
      throw new Error("Unknown, forbidden or duplicate app permission");
    }
    result.push(scope);
  }
  return result.sort();
}

export function validateAppManifest(value: unknown): AppManifest {
  const { name, slug, kind, themeMode, scopes } = fields(value, ["name", "slug", "kind", "themeMode", "scopes"]);
  if (typeof name !== "string" || !name.trim() || name.length > 120 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name) ||
      typeof slug !== "string" || slug.length > 50 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new Error("Invalid app name or slug");
  }
  if (kind !== "internal_app" && kind !== "public_website" && kind !== "mobile_app") throw new Error("Invalid app kind");
  const internal = kind !== "public_website";
  const mode = internal ? "context_design_system" : "company_brand";
  if (themeMode !== mode) throw new Error("Expected theme mode " + mode);
  const s = fields(scopes, ["read", "writeInternal", "proposeApprovals", "publicIntake"]);
  return {
    name: name.trim(), slug, kind, themeMode: mode,
    scopes: {
      read: permissions(s.read, (key): key is AppManifest["scopes"]["read"][number] =>
        internal ? Object.hasOwn(reads, key) : /^library\.public:[a-zA-Z0-9_-]{1,128}$/.test(key)),
      writeInternal: permissions(s.writeInternal, (key): key is keyof typeof writes => internal && Object.hasOwn(writes, key)),
      proposeApprovals: permissions(s.proposeApprovals, (key): key is keyof typeof proposals => internal && Object.hasOwn(proposals, key)),
      publicIntake: permissions(s.publicIntake, (key): key is keyof typeof intake => !internal && Object.hasOwn(intake, key)),
    },
  };
}

function labels<T extends string>(names: Record<T, string>, selected: readonly string[]) {
  return (Object.keys(names) as T[]).filter(key => selected.includes(key)).map(key => names[key]);
}

export function renderPublishSummary(value: unknown): string {
  const { scopes, kind } = validateAppManifest(value);
  const readable = kind !== "public_website" ? labels(reads, scopes.read)
    : scopes.read.map(key => "Published Library page " + key.slice("library.public:".length));
  const lines = ["Can read: " + (readable.join(", ") || "Nothing") + "."];
  function add(prefix: string, items: string[]) {
    if (items.length) lines.push(prefix + ": " + items.join(", ") + ".");
  }
  add("Can change", labels(writes, scopes.writeInternal));
  add("Can propose", labels(proposals, scopes.proposeApprovals));
  add("Can accept", labels(intake, scopes.publicIntake));
  lines.push(kind !== "public_website"
    ? "Cannot read: Personal email, private 1:1s, or restricted channels."
    : "Cannot read: Internal company data.");
  return lines.join(" ");
}
