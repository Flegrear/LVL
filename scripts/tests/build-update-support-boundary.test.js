import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildUpdate, NativeInstallerRequiredError, validatePatchPath } from "../build-update.mjs";

const reviewedCollectorFiles = [
  "support/README.txt",
  "support/cloudflare-reports/.gitignore",
  "support/cloudflare-reports/README.txt",
  "support/cloudflare-reports/migrations/0001_reports.sql",
  "support/cloudflare-reports/migrations/0002_detailed_report.sql",
  "support/cloudflare-reports/migrations/0003_report_description.sql",
  "support/cloudflare-reports/package-lock.json",
  "support/cloudflare-reports/package.json",
  "support/cloudflare-reports/retention-30d.sql",
  "support/cloudflare-reports/retention-preview.sql",
  "support/cloudflare-reports/src/ingest.js",
  "support/cloudflare-reports/test/ingest.test.mjs",
  "support/cloudflare-reports/test/local-worker.mjs",
  "support/cloudflare-reports/wrangler.jsonc",
  "support/cloudflare-reports/wrangler.production.jsonc.example",
  "support/problem-report-v1.schema.json",
  "support/problem-report-v2.schema.json",
  "support/problem-report-v3.schema.json",
];

function fixture(t, { native = false, extra = [] } = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lvl-report-patch-"));
  t.after(() => {
    assert.equal(path.dirname(scratch), path.resolve(os.tmpdir()));
    assert.match(path.basename(scratch), /^lvl-report-patch-/);
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync("git", ["-C", scratch, ...args], { stdio: "pipe", windowsHide: true });
  const write = (name, bytes) => {
    const file = path.join(scratch, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  };
  const version = value => {
    const pkg = { name: "lvl", version: value, type: "module" };
    write("package.json", JSON.stringify(pkg));
    write("package-lock.json", JSON.stringify({ name: pkg.name, version: value,
      lockfileVersion: 3, packages: { "": { name: pkg.name, version: value } } }));
  };
  git("init", "--quiet");
  git("config", "user.name", "LVL fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "core.autocrlf", "false");
  version("0.5.1");
  write("app.js", "export const v = 1;\n");
  write("launcher/Launcher.cs", "// synthetic original\n");
  git("add", "--all");
  git("commit", "--quiet", "-m", "synthetic previous release");
  git("tag", "v0.5.1");
  version("0.5.2");
  write("app.js", "export const v = 2;\n");
  for (const name of [...reviewedCollectorFiles, ...extra]) write(name, "synthetic test file\n");
  if (native) write("launcher/Launcher.cs", "// synthetic native change\n");
  git("add", "--all", "--force");
  git("commit", "--quiet", "-m", "synthetic candidate");
  const out = path.join(scratch, "candidate-output");
  const build = () => buildUpdate({ repoRoot: scratch, fromVersion: "0.5.1", toVersion: "0.5.2", outputDir: out });
  return { out, build };
}

test("all 18 reviewed report support paths are excluded from a source-only patch", t => {
  const { build } = fixture(t);
  const result = build();
  assert.deepEqual(result.manifest.files.map(file => file.path), ["app.js", "package.json"]);
  assert.deepEqual(result.manifest.deletes, []);
  assert.equal(fs.existsSync(result.archivePath), true);
});

test("reviewed collector files do not mask native launcher incompatibility", t => {
  const { out, build } = fixture(t, { native: true });
  assert.throws(build, error => error instanceof NativeInstallerRequiredError && /launcher\/Launcher\.cs/.test(error.message));
  assert.equal(fs.existsSync(out), false);
});

for (const [name, message] of [
  ["support/cloudflare-reports/wrangler.production.jsonc", /unapproved change/],
  ["support/cloudflare-reports/.env", /Unsafe Git\/ZIP path/],
  ["support/cloudflare-reports/src/unknown.js", /unapproved change/],
  ["frontend/.gitignore", /Unsafe Git\/ZIP path/],
  ["support/README.md", /unapproved change/],
]) {
  test(`unknown or private ${name} remains rejected even with a native change`, t => {
    const { out, build } = fixture(t, { native: true, extra: [name] });
    assert.throws(build, error => !(error instanceof NativeInstallerRequiredError) && message.test(error.message));
    assert.equal(fs.existsSync(out), false);
  });
}

test("installed ZIP path validation is unchanged for traversal, hidden and reserved paths", () => {
  for (const name of ["support/cloudflare-reports/../private.js", "frontend/.env", "assets/CON.txt", "../outside", "frontend\\file.js"]) {
    assert.throws(() => validatePatchPath(name), /Unsafe Git\/ZIP path/);
  }
  assert.equal(validatePatchPath("frontend/support/problem-report.js"), "frontend/support/problem-report.js");
});
