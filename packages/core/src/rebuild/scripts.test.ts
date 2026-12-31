import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseInspection } from "./inspect.js";
import { type BuildPlan, OUT_DIR, REPO_DIR } from "./plan.js";
import {
  CLONE_SCRIPT,
  INSPECT_JS,
  renderBuildScript,
  renderCommand,
  renderInstallScript,
  SET_MANIFEST_JS,
  shellQuote,
} from "./scripts.js";

const plan: BuildPlan = {
  packageDir: "packages/core",
  packageName: "@scope/core",
  packageVersion: "2.0.0",
  manager: { name: "pnpm", spec: "pnpm@10.4.1", source: "packageManager field" },
  nodeMajor: 22,
  nodeSource: "default",
  image: "node:22-bookworm",
  install: {
    argv: ["corepack", "pnpm@10.4.1", "install", "--frozen-lockfile", "--ignore-scripts"],
    cwd: REPO_DIR,
  },
  rebuildDeps: { argv: ["corepack", "pnpm@10.4.1", "-r", "rebuild"], cwd: REPO_DIR },
  build: {
    argv: ["corepack", "pnpm@10.4.1", "--filter", "@scope/core...", "run", "build"],
    cwd: REPO_DIR,
  },
  buildSource: "build script",
  pack: {
    argv: ["corepack", "pnpm@10.4.1", "pack", "--pack-destination", OUT_DIR],
    cwd: `${REPO_DIR}/packages/core`,
  },
  packDir: `${REPO_DIR}/packages/core`,
  warnings: [],
};

describe("shellQuote / renderCommand", () => {
  it("single-quotes every token so no shell metacharacter is interpreted", () => {
    expect(shellQuote("plain")).toBe("'plain'");
    expect(shellQuote('it\'s; rm -rf / $(x) `y` "z"')).toBe(`'it'\\''s; rm -rf / $(x) \`y\` "z"'`);
    expect(renderCommand({ argv: ["npm", "run", "build"], cwd: "/work/repo/pkg dir" })).toBe(
      "cd '/work/repo/pkg dir' && 'npm' 'run' 'build'",
    );
  });
});

describe("CLONE_SCRIPT", () => {
  it("takes every parameter from the environment and fails fast", () => {
    expect(CLONE_SCRIPT).toContain("set -euo pipefail");
    expect(CLONE_SCRIPT).toContain(`git remote add origin "\${RP_REPOSITORY}.git"`);
    expect(CLONE_SCRIPT).toContain(`git fetch -q --depth 1 origin "\${RP_COMMIT}"`);
    expect(CLONE_SCRIPT).toContain(`git checkout -q --detach "\${RP_COMMIT}"`);
    expect(CLONE_SCRIPT).toContain(`node -e "\${RP_INSPECT_JS}"`);
    expect(CLONE_SCRIPT).toContain("export GIT_TERMINAL_PROMPT=0");
  });

  it("ships the inspector on a single line and never requires repository code", () => {
    expect(INSPECT_JS).not.toContain("\n");
    expect(INSPECT_JS).toContain('require("node:fs")');
    // Only built-in modules are required; nothing from the checkout.
    const required = [...INSPECT_JS.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]);
    expect(required).toEqual(["node:fs", "node:path", "node:child_process"]);
    expect(INSPECT_JS).toContain('execFileSync("git",["ls-files","-z"]');
  });
});

describe("renderInstallScript", () => {
  it("runs the install command and reports the tool version", () => {
    const script = renderInstallScript(plan);
    expect(script).toContain("export HOME=/work/home");
    expect(script).toContain("export COREPACK_HOME=/work/home/.corepack");
    expect(script).toContain(
      "cd '/work/repo' && 'corepack' 'pnpm@10.4.1' 'install' '--frozen-lockfile' '--ignore-scripts'",
    );
    expect(script).toContain(`echo "__RP_TOOL_VERSION__ $('corepack' 'pnpm@10.4.1' '--version')"`);
  });

  it("asks the image's npm for its version when no spec is pinned", () => {
    const npmPlan: BuildPlan = {
      ...plan,
      manager: { name: "npm", spec: undefined, source: "package-lock.json" },
      install: { argv: ["npm", "ci", "--ignore-scripts"], cwd: REPO_DIR },
    };
    expect(renderInstallScript(npmPlan)).toContain(
      `echo "__RP_TOOL_VERSION__ $('npm' '--version')"`,
    );
  });
});

describe("renderBuildScript", () => {
  it("runs offline: dependency scripts (non-fatal), build, pack, then one tarball and its digest", () => {
    const script = renderBuildScript(plan);
    expect(script).toContain("export COREPACK_ENABLE_NETWORK=0");
    expect(script).toContain(
      "if ! ( cd '/work/repo' && 'corepack' 'pnpm@10.4.1' '-r' 'rebuild' ); then echo \"warning: running dependency scripts failed; continuing\" >&2; fi",
    );
    expect(script).toContain(
      "cd '/work/repo' && 'corepack' 'pnpm@10.4.1' '--filter' '@scope/core...' 'run' 'build'",
    );
    expect(script).toContain(
      "cd '/work/repo/packages/core' && 'corepack' 'pnpm@10.4.1' 'pack' '--pack-destination' '/work/out'",
    );
    expect(script).toContain('if [ "$count" != "1" ]; then');
    expect(script.trim().endsWith("sha256sum package.tgz")).toBe(true);
    // Dependency scripts run before the build, the build before the pack.
    expect(script.indexOf("'rebuild'")).toBeLessThan(script.indexOf("'run' 'build'"));
    expect(script.indexOf("'run' 'build'")).toBeLessThan(script.indexOf("'pack'"));
  });

  it("omits the optional steps when the plan has none", () => {
    const script = renderBuildScript({ ...plan, rebuildDeps: undefined, build: undefined });
    expect(script).not.toContain("rebuild");
    expect(script).not.toContain("'run' 'build'");
    expect(script).toContain("'pack'");
  });
});

describe("tool version reporting", () => {
  it("is printed by the build stage too, for plans that skip the install stage", () => {
    expect(renderBuildScript(plan)).toContain(
      `echo "__RP_TOOL_VERSION__ $('corepack' 'pnpm@10.4.1' '--version')"`,
    );
    expect(() => renderInstallScript({ ...plan, install: undefined })).toThrow(/no install step/);
  });
});

describe("tool shims and version override", () => {
  it("installs an exact Corepack into the volume only when the image has none (Node 25+)", () => {
    const script = renderInstallScript(plan);
    const fallback = [
      "if ! command -v corepack >/dev/null 2>&1; then",
      "  npm install -g --prefix /work/home --ignore-scripts --registry https://registry.npmjs.org/ corepack@0.34.7",
      "fi",
    ].join("\n");
    expect(script).toContain(fallback);
    expect(script.indexOf(fallback)).toBeLessThan(script.indexOf("corepack enable"));
    // The build stage has no network: it must use what the install stage left in the volume.
    expect(renderBuildScript(plan)).not.toContain("npm install");
    expect(renderBuildScript(plan)).toContain('export PATH="/work/home/bin:$PATH"');
  });

  it("installs Corepack shims for pnpm/yarn plans during the networked install stage", () => {
    const script = renderInstallScript(plan);
    expect(script).toContain("corepack enable --install-directory /work/home/bin");
    expect(script).toContain("corepack install -g 'pnpm@10.4.1'");
    expect(script).toContain('export PATH="/work/home/bin:$PATH"');
    expect(script).toContain("export COREPACK_ENABLE_PROJECT_SPEC=0");
    const npmPlan = {
      ...plan,
      manager: { name: "npm" as const, spec: undefined, source: "lockfile" },
      install: { argv: ["npm", "ci", "--ignore-scripts"], cwd: REPO_DIR },
    };
    expect(renderInstallScript(npmPlan)).not.toContain("corepack install");
  });

  it("sets the released version right before packing, in the pack directory", () => {
    const script = renderBuildScript({ ...plan, setVersion: "2.0.0" });
    const setLine = "cd '/work/repo/packages/core' && 'npm' 'pkg' 'set' 'version=2.0.0'";
    expect(script).toContain(setLine);
    expect(script.indexOf(setLine)).toBeLessThan(script.indexOf("'run' 'build'"));
    expect(script.indexOf(setLine)).toBeLessThan(script.indexOf("'pack'"));
    expect(renderBuildScript(plan)).not.toContain("'pkg' 'set'");
  });
});

describe("per-package install", () => {
  it("runs the extra install after the root one", () => {
    const script = renderInstallScript({
      ...plan,
      manager: { name: "npm", spec: undefined, source: "lockfile" },
      install: { argv: ["npm", "ci", "--ignore-scripts"], cwd: REPO_DIR },
      installExtra: { argv: ["npm", "ci", "--ignore-scripts"], cwd: `${REPO_DIR}/packages/core` },
    });
    expect(script.indexOf("cd '/work/repo' && 'npm' 'ci'")).toBeLessThan(
      script.indexOf("cd '/work/repo/packages/core' && 'npm' 'ci'"),
    );
  });
});

describe("INSPECT_JS run against a real git repository", () => {
  // The script needs git and a POSIX file system for the symlink case.
  const posix = process.platform !== "win32";

  function inspect(files: Record<string, string | { symlinkTo: string }>): {
    rootPolicy?: unknown;
    packages: Array<{ dir: string; policy?: unknown; project?: unknown }>;
  } {
    const dir = mkdtempSync(path.join(tmpdir(), "releaseproof-inspect-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
      git("init", "-q");
      for (const [name, value] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        if (typeof value === "string") {
          writeFileSync(path.join(dir, name), value);
        } else {
          symlinkSync(value.symlinkTo, path.join(dir, name));
        }
      }
      git("add", "-A");
      git(
        "-c",
        "user.name=test",
        "-c",
        "user.email=test",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        "fixture",
      );
      const out = execFileSync(process.execPath, ["-e", INSPECT_JS], {
        cwd: dir,
        env: { PATH: process.env.PATH ?? "" },
        maxBuffer: 64 * 1024 * 1024,
      });
      return JSON.parse(out.toString("utf8"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.skipIf(!posix)("copies the root file and the file next to each package.json", () => {
    const out = inspect({
      "package.json": '{"name":"root","private":true}',
      "releaseproof.json": '{"build":{"node":22}}',
      "packages/a/package.json": '{"name":"a","version":"1.0.0"}',
      "packages/a/releaseproof.json": '{"build":{"command":"make"}}',
      "packages/b/package.json": '{"name":"b","version":"1.0.0"}',
      "docs/releaseproof.json": '{"not":"next to a package.json"}',
    });
    expect(out.rootPolicy).toEqual({ text: '{"build":{"node":22}}' });
    const byDir = new Map(out.packages.map((pkg) => [pkg.dir, pkg.policy]));
    expect(byDir.get(".")).toEqual({ text: '{"build":{"node":22}}' });
    expect(byDir.get("packages/a")).toEqual({ text: '{"build":{"command":"make"}}' });
    expect(byDir.get("packages/b")).toBeUndefined();
    // The host gives each file its path and its wording; see parseInspection.
    const parsed = parseInspection(out);
    expect(parsed.rootPolicy).toEqual({ path: "releaseproof.json", text: '{"build":{"node":22}}' });
    expect(parsed.packages.find((pkg) => pkg.dir === "packages/a")?.policy).toEqual({
      path: "packages/a/releaseproof.json",
      text: '{"build":{"command":"make"}}',
    });
  });

  it.skipIf(!posix)("reports no policy for a repository without the file", () => {
    const out = inspect({ "package.json": '{"name":"tiny","version":"1.0.0"}' });
    expect(out.rootPolicy).toBeUndefined();
    expect(out.packages[0]?.policy).toBeUndefined();
  });

  it.skipIf(!posix)("does not follow a link, and does not copy a file over 64 KiB", () => {
    const out = inspect({
      "package.json": '{"name":"root","private":true}',
      "releaseproof.json": { symlinkTo: "/etc/hostname" },
      "packages/a/package.json": '{"name":"a","version":"1.0.0"}',
      "packages/a/releaseproof.json": `{"pad":"${"x".repeat(70_000)}"}`,
    });
    expect(out.rootPolicy).toEqual({ problem: "not-a-file" });
    expect(out.packages.find((pkg) => pkg.dir === "packages/a")?.policy).toEqual({
      problem: "too-large",
    });
  });

  it.skipIf(!posix)("ignores a file that git does not track", () => {
    const dirFiles = {
      "package.json": '{"name":"tiny","version":"1.0.0"}',
      ".gitignore": "releaseproof.json\n",
      "releaseproof.json": '{"build":{"command":"untracked"}}',
    };
    const out = inspect(dirFiles);
    expect(out.rootPolicy).toBeUndefined();
    expect(out.packages[0]?.policy).toBeUndefined();
  });

  it.skipIf(!posix)("stops copying once the files are too large together", () => {
    const files: Record<string, string> = { "package.json": '{"name":"root","private":true}' };
    // 70 files of about 63 KiB: more than the 4 MiB the script copies in total.
    for (let i = 0; i < 70; i += 1) {
      const dir = `packages/p${String(i).padStart(2, "0")}`;
      files[`${dir}/package.json`] = `{"name":"p${i}","version":"1.0.0"}`;
      files[`${dir}/releaseproof.json`] = `{"pad":"${"x".repeat(63_000)}"}`;
    }
    const out = inspect(files);
    const policies = out.packages.filter((pkg) => pkg.dir !== ".").map((pkg) => pkg.policy);
    const copied = policies.filter(
      (policy) => typeof (policy as { text?: unknown }).text === "string",
    );
    const skipped = policies.filter(
      (policy) => (policy as { problem?: unknown }).problem === "too-many",
    );
    expect(copied.length + skipped.length).toBe(70);
    expect(copied.length).toBeGreaterThan(60);
    expect(skipped.length).toBeGreaterThan(0);
  });

  it("reports the lockfile, workspace and Node version files of a folder", () => {
    const out = inspect({
      "README.md": "no package.json at the root",
      "js/package.json": '{"name":"tooling","private":true}',
      "js/pnpm-lock.yaml": `lockfileVersion: '9.0'\n${"# pad\n".repeat(5_000)}`,
      "js/pnpm-workspace.yaml": 'packages:\n  - "packages/*"\n',
      "js/.nvmrc": "24\n",
      "js/packages/a/package.json": '{"name":"a","version":"1.0.0"}',
      "web/package.json": '{"name":"web","version":"1.0.0"}',
      "web/yarn.lock": "# generated\n\n__metadata:\n  version: 8\n",
      "web/.yarnrc.yml": "nodeLinker: node-modules\n",
    });
    const parsed = parseInspection(out);
    expect(parsed).toMatchObject({ lockfiles: [], hasPnpmWorkspace: false, nodeVersionFiles: {} });
    const byDir = new Map(parsed.packages.map((pkg) => [pkg.dir, pkg.project]));
    expect(byDir.get("js")).toEqual({
      lockfiles: ["pnpm-lock.yaml"],
      lockfileDetails: { pnpm: "9.0" },
      nodeVersionFiles: { ".nvmrc": "24\n" },
      hasYarnrcYml: false,
      hasPnpmWorkspace: true,
      hasLernaJson: false,
    });
    expect(byDir.get("js/packages/a")).toBeUndefined();
    expect(byDir.get("web")).toMatchObject({
      lockfiles: ["yarn.lock"],
      lockfileDetails: { yarnBerry: true },
      hasYarnrcYml: true,
    });
  });

  it("reports the root's files on the inspection itself, not on its package", () => {
    const parsed = parseInspection(
      inspect({
        "package.json": '{"name":"tiny","version":"1.0.0"}',
        "package-lock.json": '{"name":"tiny","lockfileVersion":3}',
        "lerna.json": "{}",
        ".tool-versions": "nodejs 22.1.0\n",
      }),
    );
    expect(parsed).toMatchObject({
      lockfiles: ["package-lock.json"],
      lockfileDetails: { npm: 3 },
      nodeVersionFiles: { ".tool-versions": "nodejs 22.1.0\n" },
      hasLernaJson: true,
    });
    expect(parsed.packages[0]?.project).toBeUndefined();
  });
});

describe("renderBuildScript: a renamed package from a generated directory", () => {
  const packDir = `${REPO_DIR}/dist/sdk`;
  const renamed: BuildPlan = {
    ...plan,
    packDir,
    pack: { argv: ["npm", "pack", "--pack-destination", OUT_DIR], cwd: packDir },
    setVersion: "2.0.0",
    setVersionDir: `${REPO_DIR}/packages/core`,
    packedManifest: { name: "@old/core", version: "2.0.0" },
  };

  it("sets the version in the source before the build, the name in the package after it", () => {
    const script = renderBuildScript(renamed);
    const at = (text: string) => {
      const index = script.indexOf(text);
      expect(index, text).toBeGreaterThan(-1);
      return index;
    };
    const version = at("cd '/work/repo/packages/core' && 'npm' 'pkg' 'set' 'version=2.0.0'");
    const build = at("'run' 'build'");
    const name = at("cd '/work/repo/dist/sdk' && 'node' '-e'");
    const pack = at("cd '/work/repo/dist/sdk' && 'npm' 'pack'");
    expect(version).toBeLessThan(build);
    expect(build).toBeLessThan(name);
    expect(name).toBeLessThan(pack);
    expect(script).toContain("'--' '@old/core' '2.0.0'");
  });

  it("runs nothing extra for an ordinary package", () => {
    expect(renderBuildScript(plan)).not.toContain("'node' '-e'");
  });

  function setManifest(text: string, ...args: [string, string]): string {
    const dir = mkdtempSync(path.join(tmpdir(), "releaseproof-manifest-"));
    try {
      writeFileSync(path.join(dir, "package.json"), text);
      execFileSync(process.execPath, ["-e", SET_MANIFEST_JS, "--", ...args], { cwd: dir });
      return readFileSync(path.join(dir, "package.json"), "utf8");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("changes only the name and the version, and keeps the file's formatting", () => {
    const manifest = { name: "@new/sdk", version: "0.0.0", files: ["esm"], x: { y: "é" } };
    const after = { ...manifest, name: "@old/sdk" };
    for (const indent of [2, 4, "\t", 0]) {
      for (const end of ["", "\n"]) {
        expect(setManifest(JSON.stringify(manifest, null, indent) + end, "@old/sdk", "")).toBe(
          JSON.stringify(after, null, indent) + end,
        );
      }
    }
    expect(JSON.parse(setManifest('{"name":"a","version":"0.0.0"}', "", "1.2.3"))).toEqual({
      name: "a",
      version: "1.2.3",
    });
    // A name that looks like a flag of node stays a name.
    expect(JSON.parse(setManifest('{"name":"a"}', "--eval", ""))).toEqual({ name: "--eval" });
  });
});
