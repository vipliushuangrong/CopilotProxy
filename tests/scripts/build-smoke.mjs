import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, cpSync, writeFileSync, readFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import http from "node:http";
import { createHash } from "node:crypto";
const root = process.argv[2];
const scratch = mkdtempSync(join(tmpdir(), "Snet build smoke "));
const source = join(scratch, "src", "script");
mkdirSync(source, { recursive: true });
cpSync(join(root, "src", "script"), source, { recursive: true, filter: p => !/[\\/](node_modules|\.dist|\.cache|\.env)([\\/]|$)/.test(p) });
cpSync(join(root, "src", "Snet.CopilotProxy.csproj"), join(scratch, "src", "Snet.CopilotProxy.csproj"));
const bin = join(scratch, "fake tools"); mkdirSync(bin);
cpSync(process.execPath, join(bin, "node.exe"));
writeFileSync(join(bin, "npm.cmd"), "@echo off\r\nexit /b 37\r\n");
const environment = { PATH: `${bin};${process.env.SystemRoot}\\System32;${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0`,
  SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, ComSpec: process.env.ComSpec };
let sequence = 0;
mkdirSync(join(scratch, "commands"));
function run(file, args = [], env = environment) {
  const result = spawnSync(file, args, { cwd: source, env, windowsHide: true, timeout: 120000 });
  const capture = join(scratch, "commands", `${String(++sequence).padStart(3, "0")}-${basename(file)}`);
  writeFileSync(capture + ".stdout.log", result.stdout ?? "");
  writeFileSync(capture + ".stderr.log", result.stderr ?? "");
  writeFileSync(capture + ".exit.json", JSON.stringify({ file, args, exitCode: result.status, signal: result.signal, error: result.error?.message }));
  assert.ifError(result.error);
  return { ...result, stdout: result.stdout?.toString("utf8") ?? "", stderr: result.stderr?.toString("utf8") ?? "" };
}
let failures = 0;
function check(name, action) {
  try { action(); console.log(`PASS: ${name}`); }
  catch (error) { failures++; console.error(`FAIL: ${name}\n${error.stack}`); }
}
check("npm failure returns nonzero in a path containing spaces", () => {
  const result = run(process.env.ComSpec, ["/d", "/s", "/c", "build-node.cmd"]);
  assert.notEqual(result.status, 0, `npm failure must fail the build, got success:\n${result.stdout}\n${result.stderr}`);
});
const stubSource = join(scratch, "stub.cs");
writeFileSync(stubSource, `using System; using System.IO;
class Stub { static int Main(string[] args) {
 string name=Path.GetFileNameWithoutExtension(Environment.GetCommandLineArgs()[0]).ToLowerInvariant();
 File.AppendAllText(Environment.GetEnvironmentVariable("STUB_LOG"), name+" "+String.Join("|",args)+"\\n");
 if(name=="bun") { if(args.Length>0 && args[0]=="--version") return 0; return 29; }
 if(name=="csc" || name=="sc") return 41;
 return 0;
} }`);
const csc = join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
let compiled = run(csc, ["/nologo", "/out:" + join(bin, "bun.exe"), stubSource]);
assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
for (const name of ["taskkill", "netstat", "timeout"]) cpSync(join(bin, "bun.exe"), join(bin, `${name}.exe`));
mkdirSync(join(source, "node_modules"), { recursive: true });
mkdirSync(join(source, "node_modules", "hono"), { recursive: true });
writeFileSync(join(source, "node_modules", "hono", "package.json"), "{}");
const stubLog = join(scratch, "calls.log");
check("Bun-only source launcher preserves exit code and never kills unrelated processes", () => {
  const result = run(process.env.ComSpec, ["/d", "/s", "/c", "start.cmd"], { ...environment, STUB_LOG: stubLog });
  assert.equal(result.status, 29, result.stdout + result.stderr);
  assert.doesNotMatch(readFileSync(stubLog, "utf8"), /taskkill|netstat/);
});
check("Bun-only auto build propagates compiler failure without requiring Node", () => {
  unlinkSync(join(bin, "node.exe"));
  const result = run(process.env.ComSpec, ["/d", "/s", "/c", "build.cmd"], { ...environment, STUB_LOG: stubLog });
  assert.notEqual(result.status, 0);
  assert.match(readFileSync(stubLog, "utf8"), /bun install/);
  cpSync(process.execPath, join(bin, "node.exe"));
});
unlinkSync(join(bin, "bun.exe"));
check("source launcher selects Node fallback and preserves its exit code", () => {
  writeFileSync(join(source, "src", "server.js"), "process.exit(23);");
  const result = run(process.env.ComSpec, ["/d", "/s", "/c", "start.cmd"]);
  assert.equal(result.status, 23, result.stdout + result.stderr);
  cpSync(join(root, "src", "script", "src", "server.js"), join(source, "src", "server.js"));
});
cpSync(join(bin, "taskkill.exe"), join(bin, "csc.exe"));
writeFileSync(join(bin, "npm.cmd"), "@echo off\r\nexit /b 0\r\n");
mkdirSync(join(source, ".dist"), { recursive: true });
writeFileSync(join(source, ".dist", "service.exe"), "previous valid entry sentinel");
writeFileSync(join(source, ".dist", ".env"), "SNET_FAKE_SECRET=local-config-must-stay\n");
check("compiler failure preserves previous launcher and local configuration", () => {
  const result = run(process.env.ComSpec, ["/d", "/s", "/c", "build-node.cmd"], { ...environment, STUB_LOG: stubLog });
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(readFileSync(stubLog, "utf8"), /csc /);
  assert.equal(readFileSync(join(source, ".dist", "service.exe"), "utf8"), "previous valid entry sentinel");
  assert.equal(readFileSync(join(source, ".dist", ".env"), "utf8"), "SNET_FAKE_SECRET=local-config-must-stay\n");
});
check("Framework compiler fallback works without Framework64 or PATH csc", () => {
  const result = run("powershell.exe", ["-NoProfile", "-File", join(root, "tests/scripts/CompilerSelectionFixture.ps1"),
    "-Builder", join(source, "Build.ps1"), "-Scratch", scratch]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.match(/^PASS:/gm)?.length, 4);
});
check("service install failure rolls back only a registration created by this attempt", () => {
  const fixture = join(scratch, "service-install-fixture.exe");
  const compile = run(csc, ["/nologo", "/target:exe", "/r:System.ServiceProcess.dll", "/main:ServiceInstallFixture",
    "/out:" + fixture, join(source, "Launcher.cs"), join(root, "tests/scripts/ServiceInstallFixture.cs").replaceAll("/", "\\")]);
  assert.equal(compile.status, 0, compile.stdout + compile.stderr);
  const result = run(fixture);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.match(/^PASS:/gm)?.length, 7);
});
check("packaging rejects secret environment files even when a manifest lists them", () => {
  const value = "SNET_FAKE_SECRET=must-not-ship";
  writeFileSync(join(source, ".dist", ".env.local"), value);
  writeFileSync(join(source, ".dist", "distribution.json"), JSON.stringify({ version: "1.0.1.7", runtime: "node",
    files: [{ path: ".env.local", sha256: createHash("sha256").update(value).digest("hex") }] }));
  const result = run("powershell.exe", ["-NoProfile", "-File", join(source, "Package.ps1"), "-Destination", join(scratch, "rejected-package")]);
  assert.notEqual(result.status, 0, "environment secrets must be rejected independently of the manifest");
  assert.equal(existsSync(join(scratch, "rejected-package", ".env.local")), false);
});
if (process.argv.includes("--controlled-only")) {
  console.log(`Scratch evidence: ${scratch}`);
  process.exit(failures ? 1 : 0);
}
const { upstreamFixture, jsonReply } = await import(pathToFileURL(join(root, "src/script/test/fixtures/upstream.js")));
const upstream = await upstreamFixture((body, res) => jsonReply(res));
const realEnv = { ...environment, PATH: process.env.PATH, DEEPSEEK_BASE_URL: upstream.url, DEEPSEEK_API_KEY: "fixture",
  MIMO_API_KEY: "", NO_COLOR: "1", RETRY_MAX: "0" };
const bunPath = process.argv[3] || (process.env.BUN_EXE ?? "");
if (bunPath) realEnv.PATH = `${dirname(bunPath)};${realEnv.PATH}`;
const version = readFileSync(join(root, "src/Snet.CopilotProxy.csproj"), "utf8").match(/<Version>([^<]+)<\/Version>/)[1];
async function port() {
  const server = http.createServer(); server.listen(0, "127.0.0.1"); await once(server, "listening");
  const value = server.address().port; await new Promise(r => server.close(r)); return value;
}
async function launchCheck(runtime, sourceMode = false) {
  const dist = sourceMode ? source : join(source, ".dist");
  const owner = http.createServer((_, res) => res.end("unrelated-owner"));
  owner.listen(0, "127.0.0.1"); await once(owner, "listening");
  let child;
  let launchIndex = 0;
  function launch() {
    const file = sourceMode ? process.env.ComSpec : join(dist, "service.exe");
    const args = sourceMode ? ["/d", "/s", "/c", `""${join(source, "start.cmd")}" --plain"`] : ["--plain"];
    child = spawn(file, args, { cwd: scratch, env: realEnv, windowsHide: true,
      windowsVerbatimArguments: sourceMode, stdio: ["ignore", "pipe", "pipe"] });
    const started = child, stdout = [], stderr = [];
    const capture = join(scratch, "commands", `${runtime}${sourceMode ? "-source" : ""}-foreground-${++launchIndex}`);
    started.output = "";
    started.stdout.on("data", c => { stdout.push(c); started.output += c; });
    started.stderr.on("data", c => { stderr.push(c); started.output += c; });
    started.done = new Promise(r => started.once("close", (code, signal) => {
      writeFileSync(capture + ".stdout.log", Buffer.concat(stdout));
      writeFileSync(capture + ".stderr.log", Buffer.concat(stderr));
      writeFileSync(capture + ".exit.json", JSON.stringify({ file, args, exitCode: code, signal }));
      r({ code, signal });
    }));
    return started;
  }
  try {
    writeFileSync(join(dist, ".env"), `SERVER_HOST=127.0.0.1\nSERVER_PORT=${owner.address().port}\n`);
    const conflicting = launch();
    const conflict = await Promise.race([conflicting.done, new Promise((_, reject) => setTimeout(() => reject(Error("collision did not exit")), 10000).unref())]);
    assert.notEqual(conflict.code, 0, conflicting.output);
    assert.equal(await (await fetch(`http://127.0.0.1:${owner.address().port}`)).text(), "unrelated-owner");
    const free = await port(), url = `http://127.0.0.1:${free}`;
    writeFileSync(join(dist, ".env"), `SERVER_HOST=127.0.0.1\nSERVER_PORT=${free}\n`);
    const running = launch();
    let health;
    for (let i = 0; i < 200 && running.exitCode === null; i++) {
      try { health = await (await fetch(url + "/health")).json(); break; } catch {}
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(health?.proxy_version, version, running.output);
    const response = await fetch(url + "/api/chat", { method: "POST", body: JSON.stringify({ model: "ds/Future:Case", stream: false,
      messages: [{ role: "user", content: "test" }] }) });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.message.content, "hello\nworld");
    assert.equal(body.message.thinking, "reason");
    assert.equal((await fetch(url + "/stop")).status, 200);
    const finished = await Promise.race([running.done, new Promise((_, reject) => setTimeout(() => reject(Error("launcher did not await stop")), 10000).unref())]);
    assert.equal(finished.code, 0, running.output);
    assert.match(running.output, new RegExp(`\\(${runtime}\\)`));
    assert.equal(await (await fetch(`http://127.0.0.1:${owner.address().port}`)).text(), "unrelated-owner");
    if (sourceMode) return;
    const interrupted = launch();
    for (let i = 0; i < 200; i++) {
      try { if ((await fetch(url + "/health")).ok) break; } catch {}
      await new Promise(r => setTimeout(r, 25));
    }
    interrupted.kill(); // Terminate just this launcher, testing its owned child job.
    await new Promise(r => setTimeout(r, 300));
    let survived = false;
    try { survived = (await fetch(url + "/health", { signal: AbortSignal.timeout(500) })).ok; } catch {}
    if (survived) await fetch(url + "/stop"); // Clean up only the server started above.
    await interrupted.done;
    assert.equal(survived, false, "owned runtime must exit when its launcher is terminated");
  } finally {
    if (child && child.exitCode === null) {
      // Exact owned tree only, never port/name-based cleanup.
      spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    }
    await new Promise(r => { owner.close(r); owner.closeAllConnections(); });
  }
}
try {
  for (const runtime of ["node", ...(bunPath ? ["bun"] : [])]) {
    writeFileSync(join(source, ".env"), "SNET_FAKE_SECRET=source-must-not-ship\n");
    mkdirSync(join(source, ".cache"), { recursive: true });
    writeFileSync(join(source, ".cache", "secret.txt"), "SNET_FAKE_SECRET=cache-must-not-ship");
    writeFileSync(join(source, ".dist", "secret.txt"), "SNET_FAKE_SECRET=stale-dist-must-not-ship");
    const envBefore = readFileSync(join(source, ".dist", ".env"));
    const built = run(process.env.ComSpec, ["/d", "/s", "/c", `build-${runtime}.cmd`], realEnv);
    assert.equal(built.status, 0, built.stdout + built.stderr);
    assert.deepEqual(readFileSync(join(source, ".dist", ".env")), envBefore);
    const packagePath = join(scratch, `package-${runtime}`);
    const packaged = run("powershell.exe", ["-NoProfile", "-File", join(source, "Package.ps1"), "-Destination", packagePath], realEnv);
    assert.equal(packaged.status, 0, packaged.stdout + packaged.stderr);
    const manifest = JSON.parse(readFileSync(join(packagePath, "distribution.json"), "utf8"));
    assert.equal(manifest.runtime, runtime);
    assert.equal(manifest.version, version);
    assert.equal(existsSync(join(packagePath, ".env")), false);
    assert.equal(existsSync(join(packagePath, "secret.txt")), false);
    assert.equal(existsSync(join(packagePath, runtime === "bun" ? "node.exe" : "snet.exe")), false);
    if (runtime === "node") {
      const identity = run(join(packagePath, "node.exe"), ["-p", "JSON.stringify({arch:process.arch,version:process.version})"], realEnv);
      assert.equal(identity.status, 0, identity.stdout + identity.stderr);
      assert.deepEqual(JSON.parse(identity.stdout), { arch: process.arch, version: process.version });
      console.log(`Runtime evidence: packaged Node ${process.version} ${process.arch}`);
      cpSync(join(packagePath, "node_modules"), join(source, "node_modules"), { recursive: true });
      // Force Node for this source-entry check even when real Bun is also on PATH.
      const sourcePath = realEnv.PATH;
      realEnv.PATH = `${dirname(process.execPath)};${environment.PATH}`;
      try { await launchCheck(runtime, true); }
      finally { realEnv.PATH = sourcePath; }
      console.log("PASS: real Node source launcher configured collision, health, chat, thinking and stop");
      const dist = join(source, ".dist");
      const preserved = [...manifest.files.map(entry => entry.path), "distribution.json", ".env"]
        .map(path => [path, createHash("sha256").update(readFileSync(join(dist, path))).digest("hex")]);
      const launcherSource = join(source, "Launcher.cs"), original = readFileSync(launcherSource);
      const examplePath = join(source, ".env.example"), exampleOriginal = readFileSync(examplePath);
      const lockedBuild = join(scratch, "locked-rebuild.ps1");
      writeFileSync(lockedBuild, `param([string]$Source)
$lock = [IO.File]::Open("$Source/.dist/runtime.txt", 'Open', 'ReadWrite', 'None')
try { [Console]::WriteLine('LOCKED'); [Console]::ReadLine() | Out-Null }
finally { $lock.Dispose() }
`);
      const holder = spawn("powershell.exe", ["-NoProfile", "-File", lockedBuild, "-Source", source],
        { env: realEnv, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      const held = once(holder.stdout, "data"), released = once(holder, "close");
      try {
        assert.match(String((await held)[0]), /LOCKED/);
        writeFileSync(launcherSource, original.toString().replace("class Launcher",
          '[assembly: System.Reflection.AssemblyDescription("distinguishable rebuild")]\nclass Launcher'));
        writeFileSync(examplePath, Buffer.concat([exampleOriginal, Buffer.from("\n# distinguishable rebuild\n")]));
        const failed = run(process.env.ComSpec, ["/d", "/s", "/c", "build-node.cmd"], realEnv);
        holder.stdin.end("\n");
        await released;
        assert.notEqual(failed.status, 0, failed.stdout + failed.stderr);
        assert.match(failed.stderr, /runtime\.txt/, failed.stderr);
        for (const [path, hash] of preserved) {
          assert.equal(createHash("sha256").update(readFileSync(join(dist, path))).digest("hex"), hash,
            `failed output installation must preserve ${path}`);
        }
        console.log("PASS: locked later output rolls back all prior artifacts and preserves local config");
      } finally {
        if (!holder.stdin.writableEnded) holder.stdin.end("\n");
        await released;
        writeFileSync(launcherSource, original);
        writeFileSync(examplePath, exampleOriginal);
      }
    }
    await launchCheck(runtime);
    console.log(`PASS: real ${runtime} build, manifest package, configured port conflict, health, chat, thinking, owned stop`);
    // Compile the real command dispatcher with an isolated test entrypoint.
    // Production Main always selects System32; this test entrypoint can only select the fixture.
    cpSync(join(bin, "taskkill.exe"), join(bin, "sc.exe"));
    const entrySource = join(scratch, "ServiceFixture.cs");
    writeFileSync(entrySource, `using System;
class ServiceFixture { static int Main(string[] args) {
 return Launcher.Execute(args, command => Launcher.Sc(Environment.GetEnvironmentVariable("STUB_SC_PATH"), command));
} }`);
    const fixtureExe = join(scratch, "service-fixture.exe");
    const compiledFixture = run(csc, ["/nologo", "/target:exe", "/r:System.ServiceProcess.dll", "/main:ServiceFixture",
      "/out:" + fixtureExe, join(source, "Launcher.cs"), entrySource]);
    assert.equal(compiledFixture.status, 0, compiledFixture.stdout + compiledFixture.stderr);
    const launcherPath = join(source, ".dist", "service.exe"), manifestPath = join(source, ".dist", "distribution.json");
    const launcherBytes = readFileSync(launcherPath), manifestBytes = readFileSync(manifestPath);
    cpSync(fixtureExe, launcherPath);
    const isolatedManifest = JSON.parse(manifestBytes);
    isolatedManifest.files.find(entry => entry.path === "service.exe").sha256 = createHash("sha256").update(readFileSync(fixtureExe)).digest("hex");
    writeFileSync(manifestPath, JSON.stringify(isolatedManifest));
    try {
    const fixtureEnv = { ...realEnv, STUB_LOG: stubLog, STUB_SC_PATH: join(bin, "sc.exe") };
    const service = run(launcherPath, ["--install-service"], fixtureEnv);
    assert.equal(service.status, 41, service.stdout + service.stderr);
    assert.match(readFileSync(stubLog, "utf8"), /sc create\|service\|binPath=\|".*service.exe" --service\|start=\|auto/);
    console.log(`PASS: ${runtime} managed service CLI quotes spaced binary path and returns sc failure without launching runtime`);
    const direct = run(join(source, ".dist", runtime === "bun" ? "snet.exe" : "node.exe"),
      [...(runtime === "node" ? [join(source, ".dist", "src", "server.js")] : []), "--install-service"],
      fixtureEnv);
    assert.equal(direct.status, 41, direct.stdout + direct.stderr);
    const callsBeforeInvalid = readFileSync(stubLog, "utf8");
    const invalid = run(join(source, ".dist", "service.exe"), ["--install-service"],
      { ...fixtureEnv, SNET_SERVICE_NAME: "bad & service" });
    assert.equal(invalid.status, 1);
    assert.equal(readFileSync(stubLog, "utf8"), callsBeforeInvalid);
    console.log(`PASS: ${runtime} runtime service delegation uses verified wrapper; invalid names perform no command`);
    } finally { writeFileSync(launcherPath, launcherBytes); writeFileSync(manifestPath, manifestBytes); }
  }
} catch (error) { failures++; console.error(error.stack); }
finally { await upstream.close(); }
console.log(`Scratch evidence: ${scratch}`);
process.exitCode = failures ? 1 : 0;
