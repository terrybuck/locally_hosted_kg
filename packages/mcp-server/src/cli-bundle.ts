import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface LoadedCliBundle {
  version: string;
  sha256: string;
  size: number;
  filename: string;
  bytes: Buffer;
}

function readBundleVersion(bundlePath: string): string {
  const pkgPath = path.resolve(path.dirname(bundlePath), "..", "package.json");
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function resolveDefaultCliBundlePath(): string {
  if (process.env.KG_CLI_BUNDLE_PATH) {
    return path.resolve(process.env.KG_CLI_BUNDLE_PATH);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../kg-cli/dist/kg.mjs");
}

export function loadCliBundle(bundlePath = resolveDefaultCliBundlePath()): LoadedCliBundle | undefined {
  if (!fs.existsSync(bundlePath)) return undefined;
  const bytes = fs.readFileSync(bundlePath);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  return {
    version: readBundleVersion(bundlePath),
    sha256,
    size: bytes.length,
    filename: "kg.mjs",
    bytes,
  };
}
