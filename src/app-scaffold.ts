import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeMobileStarter } from "./mobile-scaffold.js";
import { validateAppManifest, type AppKind } from "./app-manifest.js";

export type ScaffoldOptions = { directory: string; name: string; slug: string; kind: AppKind };

// Bundle the four small runtime modules with their declarations so exported
// projects work independently of the runner, even before the next release.
export function scaffoldApp({ directory, name, slug, kind }: ScaffoldOptions) {
  const internal = kind !== "public_website";
  const manifest = validateAppManifest({
    name, slug, kind, themeMode: internal ? "context_design_system" : "company_brand",
    scopes: { read: internal ? ["clients"] : [], writeInternal: [], proposeApprovals: [],
      publicIntake: internal ? [] : ["leads.create"] },
  });
  const root = new URL("../", import.meta.url);
  const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  const { react, "react-dom": dom, ...types } = pkg.devDependencies;
  // Never merge into a working project or overwrite an existing manifest.
  mkdirSync(directory);
  function write(file: string, value: unknown) {
    writeFileSync(join(directory, file), typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
  }
  mkdirSync(join(directory, "kit"));
  const exports: Record<string, string> = {};
  for (const module of ["app-sdk", "app-manifest", "app-theme", "app-ui"]) {
    exports["./" + module] = "./" + module + ".js";
    for (const extension of [".js", ".d.ts"]) {
      const file = module + extension;
      copyFileSync(new URL(file, import.meta.url), join(directory, "kit", file));
    }
  }
  write("kit/package.json", { name: pkg.name, version: pkg.version, private: true, type: "module", exports });
  copyFileSync(new URL("LICENSE", root), join(directory, "kit/LICENSE"));
  write("context-app.json", manifest);
  if (kind === "mobile_app") {
    writeMobileStarter(directory, manifest, write);
    return manifest;
  }
  write("package.json", {
    name: slug, private: true, type: "module", engines: pkg.engines,
    scripts: {
      typecheck: "tsc --noEmit", build: "tsc", start: "node dist/server.js",
      preview: "npm run build && node dist/server.js --preview",
    },
    dependencies: { [pkg.name]: "file:kit", react, "react-dom": dom },
    devDependencies: types,
  });
  write("tsconfig.json", {
    compilerOptions: { target: "ES2024", module: "NodeNext", jsx: "react-jsx", strict: true, outDir: "dist" },
    include: ["server.ts", "app.tsx"],
  });
  write(".gitignore", "node_modules/\ndist/\n*.sqlite*\n.env\n");
  for (const file of ["server.ts", "app.tsx", "brand.css", "README.md"]) {
    copyFileSync(new URL("templates/app/" + file, root), join(directory, file));
  }
  write("EXPECTATIONS.md", `# ${manifest.name}
## Who and where
${internal ? "Teammates opening Clients in Context on a laptop or phone." : "Visitors contacting the company from a laptop or phone."}

## Front door
${internal ? `1. Sign in with Context and open the client directory.
2. Check the names against Clients for this account.
3. Change the Context theme and return to the directory.` : `1. Open the contact form without signing in.
2. Enter a name and email address.
3. Send a request and see a receipt only after it is accepted.`}

## What good looks like
${internal ? "As in Context, the list follows the reader's permissions and appearance." : "Like a contact form in Forms, a visitor never sees another response."}
Check realistic, empty and error states on desktop and at 390px.

## Real setup
Use the Team Server Auth Gate and the approved manifest on the Context App Data Bridge.
${internal ? "Check a teammate with limited access and a revoked teammate." : "Check a permitted origin and a rate-limited visitor."}
Keep private app data in SQLite. Preview runs without live company data.
`);
  return manifest;
}
