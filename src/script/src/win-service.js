/** Windows SCM uses the managed distribution owner for both real runtimes. */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getRuntime } from "./config.js";

export function findManagedEntry() {
  const sourcePath = fileURLToPath(import.meta.url);
  const base = getRuntime() === "bun" && /[\\/](?:~BUN|\$bunfs)[\\/]/.test(sourcePath)
    ? dirname(process.execPath) : resolve(dirname(sourcePath), "..");
  for (const folder of [base, resolve(base, ".dist")]) {
    try {
      const manifest = JSON.parse(readFileSync(resolve(folder, "distribution.json"), "utf8"));
      const entry = manifest.files.find(file => file.path === "service.exe");
      const path = resolve(folder, "service.exe");
      if (entry && createHash("sha256").update(readFileSync(path)).digest("hex") === entry.sha256.toLowerCase()) return path;
    } catch { /* Missing or incomplete builds cannot be registered as services. */ }
  }
  return null;
}

export async function handleServiceCommand(argv, { managedEntry = findManagedEntry() } = {}) {
  const flags = argv.filter(arg => ["--install-service", "--uninstall-service", "--service"].includes(arg));
  if (!flags.length) return { handled: false, exitCode: 0 };
  if (process.platform !== "win32" || !managedEntry || flags.length !== 1 || process.env.SNET_MANAGED_CHILD === "1") {
    process.stderr.write("[Snet] Service commands require a built Windows distribution. Run build.cmd, then .dist\\service.exe --install-service.\n");
    return { handled: true, exitCode: 1 };
  }
  return new Promise(resolveResult => {
    execFile(managedEntry, argv, { windowsHide: true }, (error, stdout, stderr) => {
      if (stdout) process.stdout.write(stdout);
      if (stderr) process.stderr.write(stderr);
      resolveResult({ handled: true, exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0 });
    });
  });
}
