import { copyFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import type { AppManifest } from "./app-manifest.js";

export function writeMobileStarter(directory: string, { name, slug }: AppManifest,
  write: (file: string, value: unknown) => void) {
  const id = "com.example.app" + slug.replaceAll("-", "_");
  const bundleId = id.replaceAll("_", "-");
  write("package.json", {
    name: slug, version: "1.0.0", private: true, main: "node_modules/expo/AppEntry.js",
    scripts: { start: "expo start", "verify:task": "tsc --noEmit && node --check server.mjs",
      build: "expo export --platform ios && expo export --platform android --output-dir dist/android" },
    dependencies: {
      "@contextbuild/factory": "file:kit", expo: "54.0.33", react: "19.1.0", "react-native": "0.81.5",
    },
    devDependencies: { "@types/react": "19.1.10", typescript: "5.9.3" },
  });
  write("tsconfig.json", { extends: "expo/tsconfig.base", compilerOptions: { strict: true }, include: ["App.tsx"] });
  write("app.json", { expo: {
    name, slug, version: "1.0.0", platforms: ["ios", "android"], ios: { bundleIdentifier: bundleId },
    android: { package: id }, extra: { signInUrl: "https://" + slug + ".example.com/clients",
      exactManifest: "exact.json" },
  } });
  write("exact.json", {
    name, app: { name, id: bundleId }, version: "1.0.0", buildNumber: 1,
    deploy: {
      store: { ios: "A", android: "A" }, channel: "prod",
      channels: { prod: "https://updates.example.com/" + slug + "/prod" },
      signing: { key: slug, keys: {} }, activate: "next-launch",
    },
  });
  write(".gitignore", "node_modules/\n.expo/\ndist/\n.env*\n*.pem\n");
  for (const file of ["App.tsx", "server.mjs", "README.md", "EXPECTATIONS.md"]) {
    copyFileSync(new URL("../templates/mobile/" + file, import.meta.url), join(directory, file));
  }
}

export type MobileRelease = {
  customerId: string;
  privacyPolicyUrl: string;
  ios: { bundleId: string; runner: string; account?: AccountReceipt };
  android: { packageId: string; runner: string; account?: AccountReceipt };
};

// Supplied by the store operator after querying the customer's account.
type AccountReceipt = { cli: "asc" | "play"; ownerCustomerId: string; active: boolean };

const handoff = [
  "Use the existing Context sign-in and app grant.",
  "Prepare each submission with the customer's store CLI.",
  "Request the store's standard authorization where available.",
  "For a required human action, open an isolated view at the confirmation.",
  "Wait for the store and verify its decision on resume.",
] as const;

export function checkMobileReleaseReadiness(input: MobileRelease) {
  const issues: string[] = [];
  const { ios, android, customerId, privacyPolicyUrl } = input;
  function owns(account: AccountReceipt | undefined, cli: AccountReceipt["cli"]) {
    return typeof customerId === "string" && !!customerId.trim() && account?.cli === cli &&
      account.active === true && account.ownerCustomerId === customerId;
  }
  if (!owns(ios?.account, "asc")) issues.push("apple_developer_account");
  if (!owns(android?.account, "play")) issues.push("google_play_account");
  if (typeof ios?.bundleId !== "string" || ios.bundleId.length > 255 ||
      !/^[a-zA-Z][a-zA-Z0-9-]*(?:\.[a-zA-Z][a-zA-Z0-9-]*)+$/.test(ios.bundleId)) issues.push("ios_bundle_id");
  if (typeof android?.packageId !== "string" || android.packageId.length > 150 ||
      !/^[a-zA-Z]\w*(?:\.[a-zA-Z]\w*)+$/.test(android.packageId)) issues.push("android_package_id");
  if (ios?.runner !== "isolated_cloud_macos") issues.push("ios_runner");
  if (android?.runner !== "linux_android") issues.push("android_runner");
  const policy = typeof privacyPolicyUrl === "string" && URL.parse(privacyPolicyUrl);
  if (!policy || policy.protocol !== "https:" || policy.username || policy.password ||
      isIP(policy.hostname) || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(policy.hostname) ||
      policy.hostname.endsWith(".invalid")) issues.push("privacy_policy_url");
  return { ready: issues.length === 0, issues, handoff: issues.length ? [] : [...handoff] };
}
