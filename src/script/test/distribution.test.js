import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { VERSION } from "../src/app.js";
import { handleServiceCommand } from "../src/win-service.js";

test("source HTTP version follows the authoritative project version", () => {
  const project = readFileSync(new URL("../../Snet.CopilotProxy.csproj", import.meta.url), "utf8");
  assert.equal(VERSION, project.match(/<Version>([^<]+)<\/Version>/)[1]);
});

test("bare Node service mode fails explicitly instead of starting a foreground server", async () => {
  const result = await handleServiceCommand(["--service"], { managedEntry: null });
  assert.deepEqual(result, { handled: true, exitCode: 1 });
});
