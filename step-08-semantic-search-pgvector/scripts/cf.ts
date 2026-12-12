// Shared by the operator scripts: run this step's own copy of the Cloudflare
// CLI (cf), and read or write a binding's ID in cloudflare.config.ts.

import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "..");
const CONFIG = resolve(ROOT, "cloudflare.config.ts");

// Run cf with Node directly, not through a shell, so the & and ? in a
// connection string or the quotes in SQL can't be read as shell syntax on
// Windows. capture: return the output instead of printing it.
export function runCf(args: string[], options: { capture?: boolean } = {}): SpawnSyncReturns<string> {
  const cf = resolve(ROOT, "node_modules/cf/bin/cf");
  return spawnSync(process.execPath, [cf, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: options.capture ? ["inherit", "pipe", "inherit"] : "inherit",
  });
}

// The binding's entry in cloudflare.config.ts, written as
//   NAME: bindings.<kind>({ ... id: "..." ... }),
function bindingPattern(binding: string): RegExp {
  return new RegExp(`(\\b${binding}: bindings\\.\\w+\\(\\{[^}]*?\\bid: ")([^"]*)(")`);
}

// The binding's id, or undefined while it is still a REPLACE_WITH_ placeholder.
export function readBindingId(binding: string): string | undefined {
  const match = bindingPattern(binding).exec(readFileSync(CONFIG, "utf8"));
  if (!match) throw new Error(`cloudflare.config.ts has no ${binding} binding with an id. Add one first.`);
  const id = match[2]!;
  return id === "" || id.startsWith("REPLACE_") ? undefined : id;
}

export function writeBindingId(binding: string, id: string): void {
  const text = readFileSync(CONFIG, "utf8");
  if (!bindingPattern(binding).test(text)) throw new Error(`cloudflare.config.ts has no ${binding} binding with an id.`);
  writeFileSync(CONFIG, text.replace(bindingPattern(binding), `$1${id}$3`));
}
