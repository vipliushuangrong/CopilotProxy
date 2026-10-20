import { readFileSync } from "node:fs";

// Distribution builds replace this module with a literal from the project.
// WPF source distributions carry the same version in script/.version.
function readVersion() {
  try { return readFileSync(new URL("../.version", import.meta.url), "utf8").trim(); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const project = readFileSync(new URL("../../Snet.CopilotProxy.csproj", import.meta.url), "utf8");
  return project.match(/<Version>([^<]+)<\/Version>/)[1];
}
export const VERSION = readVersion();
