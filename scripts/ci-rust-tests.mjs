#!/usr/bin/env node
// Runs the Rust tests of ci.yml, several test programs at a time.
//
//   node scripts/ci-rust-tests.mjs -p mavcraft-core -p mavcraft-sim ...
//
// `cargo test` runs one test program after the other, and most of them only
// wait for a simulated vehicle. They can't simply run side by side: they use
// the same UDP ports. On Linux each gets a network of its own here (a network
// namespace with only the loopback in it). Where that isn't possible they run
// one after the other, like `cargo test`.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";

const crates = process.argv.slice(2);

const build = spawnSync("cargo", ["test", "--no-run", "--message-format=json-render-diagnostics", ...crates], {
  encoding: "utf8",
  maxBuffer: 1 << 30,
  stdio: ["ignore", "pipe", "inherit"],
});
if (build.status !== 0) process.exit(build.status ?? 1);
const programs = build.stdout
  .split("\n")
  .filter((l) => l.startsWith("{"))
  .map((l) => JSON.parse(l))
  .filter((m) => m.reason === "compiler-artifact" && m.profile.test && m.executable)
  .map((m) => ({ exe: m.executable, cwd: dirname(m.manifest_path), name: `${dirname(m.manifest_path).split(/[\\/]/).pop()} ${m.target.kind[0]} ${m.target.name}` }));
if (programs.length === 0) {
  console.error("cargo built no tests");
  process.exit(1);
}

// Own network, loopback up, then the test program without the extra rights
// that took. The user stays the same, so file permissions are checked as usual.
const own = ["--user", "--map-current-user", "--keep-caps", "--net", "sh", "-c", 'ip link set lo up && exec setpriv --ambient-caps=-all --inh-caps=-all "$@"', "sh"];
const isolated = process.platform === "linux" && spawnSync("unshare", [...own, "true"]).status === 0;
const lanes = isolated ? availableParallelism() : 1;
console.log(`${programs.length} test programs, ${lanes} at a time${isolated ? ", each with its own network" : ""}`);

const failed = [];
let passed = 0;
const times = [];
function run(p) {
  const [cmd, args] = isolated ? ["unshare", [...own, p.exe]] : [p.exe, []];
  // Its own temporary folder too: some tests name their files after the
  // process id only.
  const tmp = mkdtempSync(join(tmpdir(), "mavcraft-test-"));
  const from = Date.now();
  return new Promise((done) => {
    let out = "";
    const c = spawn(cmd, args, { cwd: p.cwd, env: { ...process.env, CARGO_MANIFEST_DIR: p.cwd, TMPDIR: tmp }, stdio: ["ignore", "pipe", "pipe"] });
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    c.on("error", (e) => (out += `${e}\n`));
    c.on("close", (code, signal) => {
      rmSync(tmp, { recursive: true, force: true });
      const s = (Date.now() - from) / 1000;
      times.push([s, p.name]);
      const ok = code === 0;
      if (!ok) failed.push({ ...p, out });
      const sum = out.match(/^test result: .*?(\d+) passed; (\d+) failed; (\d+) ignored/m);
      passed += Number(sum?.[1] ?? 0);
      console.log(`${ok ? "ok  " : "FAIL"} ${s.toFixed(1).padStart(6)} s  ${p.name}: ${sum ? `${sum[1]} passed, ${sum[2]} failed, ${sum[3]} ignored` : `no result (${signal ?? `exit ${code}`})`}`);
      done();
    });
  });
}

const queue = [...programs];
await Promise.all(Array.from({ length: lanes }, async () => {
  for (let p; (p = queue.shift()); ) await run(p);
}));

for (const f of failed) console.log(`\n===== ${f.name}\n${f.out}`);
console.log(`\n${passed} tests passed. Slowest: ${times.sort((a, b) => b[0] - a[0]).slice(0, 5).map(([s, n]) => `${n} ${s.toFixed(0)} s`).join(", ")}`);
if (failed.length) {
  console.error(`${failed.length} of ${programs.length} test programs failed: ${failed.map((f) => f.name).join(", ")}`);
  process.exit(1);
}

// The examples in the documentation are built and run by rustdoc.
process.exit(spawnSync("cargo", ["test", "--doc", ...crates], { stdio: "inherit" }).status ?? 1);
