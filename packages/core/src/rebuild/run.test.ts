import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { AbortedError, ToolError } from "../errors.js";
import type { ContainerResult, ContainerSpec, DockerClient } from "./docker.js";
import type { RepoInspection } from "./inspect.js";
import type { BuildPlan } from "./plan.js";
import { pinManagerVersion, rebuildPackage, type StageName } from "./run.js";
import { INSPECTION_MARKER, TOOL_VERSION_MARKER } from "./scripts.js";
import type { SourceRef } from "./source.js";

const commit = "7d2900eca1c22b3f87c13987c8d4b7c9a29b733a";
const source: SourceRef = {
  repository: "https://github.com/o/r",
  commit,
  ref: "refs/heads/main",
  workflowPath: ".github/workflows/release.yml",
  verified: true,
};
const target = { name: "tiny", version: "1.0.0" };
const tarball = Buffer.from("pretend this is package.tgz");
const tarballSha = createHash("sha256").update(tarball).digest("hex");

const inspection: RepoInspection = {
  commit,
  lockfiles: ["pnpm-lock.yaml"],
  lockfileDetails: { pnpm: "9.0" },
  nodeVersionFiles: {},
  hasYarnrcYml: false,
  hasPnpmWorkspace: false,
  hasLernaJson: false,
  hasSubmodules: false,
  packages: [{ dir: ".", name: "tiny", version: "1.0.0", scripts: { build: "tsc" } }],
  workflow: "node-version: 20\n",
};

const history = {
  defaultBranch: "main",
  onDefaultBranch: true,
  tags: ["v1.0.0"],
  branches: [],
  problems: [],
};

type Responder = (spec: ContainerSpec) => Partial<ContainerResult>;

class FakeDocker implements DockerClient {
  specs: ContainerSpec[] = [];
  volumes: string[] = [];
  removed: string[] = [];
  removedContainers: string[] = [];
  pulled: string[] = [];
  constructor(private readonly responses: Partial<Record<StageName, Responder>>) {}
  async serverVersion() {
    return "29.8.2";
  }
  async pull(image: string) {
    this.pulled.push(image);
  }
  async imageDigest(image: string) {
    return `${image.split(":")[0]}@sha256:${"ab".repeat(32)}`;
  }
  async createVolume(name: string) {
    this.volumes.push(name);
  }
  async removeVolume(name: string) {
    this.removed.push(name);
  }
  async removeContainer(name: string) {
    this.removedContainers.push(name);
  }
  async run(spec: ContainerSpec): Promise<ContainerResult> {
    this.specs.push(spec);
    const stage = spec.name.split("-").pop() as StageName;
    return {
      exitCode: 0,
      stdout: Buffer.alloc(0),
      stderr: "",
      timedOut: false,
      durationMs: 5,
      ...this.responses[stage]?.(spec),
    };
  }
  stages(): string[] {
    return this.specs.map((spec) => spec.name.split("-").pop() ?? "");
  }
}

function happyPath(overrides: Partial<Record<StageName, Responder>> = {}): FakeDocker {
  return new FakeDocker({
    clone: () => ({
      stdout: Buffer.from(`git noise\n${INSPECTION_MARKER}\n${JSON.stringify(inspection)}`),
    }),
    history: () => ({ stdout: Buffer.from(JSON.stringify(history)) }),
    install: () => ({ stdout: Buffer.from(`${TOOL_VERSION_MARKER} 10.14.0\n`) }),
    build: () => ({ stdout: Buffer.from(`${tarballSha}  package.tgz\n`) }),
    export: () => ({ stdout: tarball }),
    ...overrides,
  });
}

describe("rebuildPackage", () => {
  it.each(["--privileged", "node:", "node:22\n", "node\0", ""])(
    "rejects image %j before any Docker call",
    async (image) => {
      const docker = happyPath();
      const calls = [
        "serverVersion",
        "createVolume",
        "pull",
        "imageDigest",
        "run",
        "removeVolume",
      ].map((method) => vi.spyOn(docker, method as keyof DockerClient));
      await expect(
        rebuildPackage(source, target, { docker, overrides: { image } }),
      ).rejects.toThrow(ToolError);
      for (const call of calls) expect(call).not.toHaveBeenCalled();
    },
  );

  it("runs init, clone, install, build and export on one volume and returns the tarball", async () => {
    const docker = happyPath();
    const result = await rebuildPackage(source, target, { docker, volumeId: "abc" });

    expect(result.status).toBe("ok");
    expect(result.failure).toBeUndefined();
    expect(result.tarball?.equals(tarball)).toBe(true);
    expect(result.tarballSha256).toBe(tarballSha);
    expect(result.toolVersion).toBe("pnpm 10.14.0");
    expect(result.image).toBe("node:20-bookworm");
    expect(result.imageDigest).toBe(`node@sha256:${"ab".repeat(32)}`);
    expect(result.plan?.manager.spec).toBe("pnpm@10.14.0");
    expect(result.inspection?.commit).toBe(commit);
    expect(docker.stages()).toEqual(["init", "clone", "history", "install", "build", "export"]);
    expect(result.stages.map((s) => [s.stage, s.exitCode])).toEqual([
      ["init", 0],
      ["clone", 0],
      ["history", 0],
      ["install", 0],
      ["build", 0],
      ["export", 0],
    ]);
    expect(docker.pulled).toEqual(["node:22-bookworm", "node:20-bookworm"]);
    expect(docker.volumes).toEqual(["releaseproof-abc"]);
    expect(docker.removed).toEqual(["releaseproof-abc"]);
  });

  it("hardens every stage: unprivileged user, one volume, network only where needed", async () => {
    const docker = happyPath();
    await rebuildPackage(source, target, { docker, volumeId: "abc", memory: "2g", pidsLimit: 512 });
    const [init, clone, history, install, build, exported] = docker.specs;

    expect(init).toMatchObject({
      user: "0:0",
      network: "none",
      image: "node:22-bookworm",
      capAdd: ["CHOWN"],
    });
    expect(clone).toMatchObject({
      user: "1000:1000",
      network: "bridge",
      image: "node:22-bookworm",
    });
    expect(clone?.env).toMatchObject({
      RP_REPOSITORY: "https://github.com/o/r",
      RP_COMMIT: commit,
      RP_WORKFLOW: ".github/workflows/release.yml",
    });
    expect(clone?.env.RP_INSPECT_JS).toContain("ls-files");
    // It can read the network and nothing of the build: the volume is read-only for it.
    expect(history).toMatchObject({
      user: "1000:1000",
      network: "bridge",
      image: "node:22-bookworm",
      volumeReadOnly: true,
    });
    expect(history?.env).toEqual({
      HOME: "/tmp",
      GIT_TERMINAL_PROMPT: "0",
      RP_REPOSITORY: "https://github.com/o/r",
      RP_COMMIT: commit,
      RP_REF: "refs/heads/main",
    });
    expect(install).toMatchObject({
      user: "1000:1000",
      network: "bridge",
      image: "node:20-bookworm",
    });
    expect(build).toMatchObject({ user: "1000:1000", network: "none", image: "node:20-bookworm" });
    expect(exported).toMatchObject({
      network: "none",
      volumeReadOnly: true,
      argv: ["cat", "/work/out/package.tgz"],
    });
    for (const spec of docker.specs) {
      // Only the init stage gets a capability back, and only CHOWN.
      expect(spec.capAdd ?? []).toEqual(spec.name.endsWith("-init") ? ["CHOWN"] : []);
      expect(spec.volume).toBe("releaseproof-abc");
      expect(spec.memory).toBe("2g");
      expect(spec.pidsLimit).toBe(512);
      expect(spec.workdir).toBe("/work");
    }
  });

  it("pins the floating package manager spec to the installed version for the offline build", async () => {
    const docker = happyPath();
    await rebuildPackage(source, target, { docker, volumeId: "abc" });
    const installScript = docker.specs[3]?.argv[2] ?? "";
    const buildScript = docker.specs[4]?.argv[2] ?? "";
    expect(installScript).toContain("'corepack' 'pnpm@10' 'install'");
    expect(buildScript).toContain("'corepack' 'pnpm@10.14.0'");
    expect(buildScript).not.toMatch(/'pnpm@10' /);
  });

  it("fails closed when the clone stage fails, without running later stages", async () => {
    const docker = happyPath({
      clone: () => ({ exitCode: 128, stderr: "fatal: could not read from remote" }),
    });
    const result = await rebuildPackage(source, target, { docker, volumeId: "abc" });
    expect(result).toMatchObject({ status: "failed", failure: "clone stage exited with code 128" });
    expect(result.stages[1]?.output).toContain("could not read from remote");
    expect(docker.stages()).toEqual(["init", "clone"]);
    expect(docker.removed).toEqual(["releaseproof-abc"]);
  });

  it("fails when the checkout is not the expected commit or the inspection is unreadable", async () => {
    const other = { ...inspection, commit: "0".repeat(40) };
    const wrongCommit = happyPath({
      clone: () => ({ stdout: Buffer.from(`${INSPECTION_MARKER}\n${JSON.stringify(other)}`) }),
    });
    expect((await rebuildPackage(source, target, { docker: wrongCommit })).failure).toBe(
      `checked out ${"0".repeat(40)} but expected ${commit}`,
    );
    const noMarker = happyPath({ clone: () => ({ stdout: Buffer.from("nothing here") }) });
    expect((await rebuildPackage(source, target, { docker: noMarker })).failure).toMatch(
      /could not read the repository inspection/,
    );
  });

  it("reports where the commit is in the repository, also when the build fails", async () => {
    const built = await rebuildPackage(source, target, { docker: happyPath() });
    expect(built.history).toEqual({ commit, ...history });
    const failing = happyPath({ build: () => ({ exitCode: 1 }) });
    const failed = await rebuildPackage(source, target, { docker: failing });
    expect(failed).toMatchObject({ status: "failed", history: { onDefaultBranch: true } });
  });

  it.each([
    { exitCode: 1, stderr: "node: not found" },
    { exitCode: null, timedOut: true },
    { stdout: Buffer.from("garbage") },
  ])("rebuilds as usual when the history stage gives %j", async (answer) => {
    const docker = happyPath({ history: () => answer });
    const result = await rebuildPackage(source, target, { docker });
    expect(result.status).toBe("ok");
    expect(result.history).toMatchObject({
      commit,
      problems: ["refs-unreadable", "default-branch-unreadable"],
    });
    expect(result.history).not.toHaveProperty("onDefaultBranch");
  });

  it("fails with the planner's reason when the package is not in the repository", async () => {
    const docker = happyPath();
    const result = await rebuildPackage(source, { name: "missing", version: "1.0.0" }, { docker });
    expect(result.failure).toBe("package missing was not found in the repository at this commit");
    expect(docker.stages()).toEqual(["init", "clone", "history"]);
  });

  it("reports a timed-out build with its time limit and a digest mismatch on export", async () => {
    const timedOut = happyPath({ build: () => ({ exitCode: null, timedOut: true }) });
    expect((await rebuildPackage(source, target, { docker: timedOut })).failure).toBe(
      "build stage timed out after 30 min",
    );

    const shortLimit = happyPath({ build: () => ({ exitCode: null, timedOut: true }) });
    expect(
      (await rebuildPackage(source, target, { docker: shortLimit, timeouts: { buildMs: 90_000 } }))
        .failure,
    ).toBe("build stage timed out after 90 s");

    const tampered = happyPath({ export: () => ({ stdout: Buffer.from("different bytes") }) });
    const result = await rebuildPackage(source, target, { docker: tampered });
    expect(result.status).toBe("failed");
    expect(result.failure).toMatch(/exported tarball digest .* does not match/);
    expect(result.tarball).toBeUndefined();
  });

  it("keeps the volume only when asked", async () => {
    const docker = happyPath();
    await rebuildPackage(source, target, { docker, keepVolume: true });
    expect(docker.removed).toEqual([]);
  });

  it("propagates Docker being unavailable as a ToolError", async () => {
    const docker = happyPath();
    docker.serverVersion = async () => {
      throw new ToolError("Docker is not available");
    };
    await expect(rebuildPackage(source, target, { docker })).rejects.toThrow(ToolError);
  });
});

describe("rebuildPackage with a signal", () => {
  const aborting = (stage: StageName) => {
    const controller = new AbortController();
    const docker = happyPath({
      // What the real client returns after its command was stopped.
      [stage]: () => {
        controller.abort();
        return { exitCode: null };
      },
    });
    const options = { docker, volumeId: "abc", signal: controller.signal, cleanupDelayMs: 0 };
    return { docker, options };
  };

  it.each(["clone", "history", "install", "build", "export"] as const)(
    "removes the container and the volume when it is aborted in the %s stage",
    async (stage) => {
      const { docker, options } = aborting(stage);
      await expect(rebuildPackage(source, target, options)).rejects.toThrow(AbortedError);
      expect(docker.stages().at(-1)).toBe(stage);
      expect(new Set(docker.removedContainers)).toEqual(new Set([`releaseproof-abc-${stage}`]));
      expect(new Set(docker.removed)).toEqual(new Set(["releaseproof-abc"]));
    },
  );

  it("keeps the volume, but not the container, with keepVolume", async () => {
    const { docker, options } = aborting("build");
    const log = vi.fn();
    await expect(
      rebuildPackage(source, target, { ...options, log, keepVolume: true }),
    ).rejects.toThrow(AbortedError);
    // There is no report that could name it.
    expect(log).toHaveBeenCalledWith("volume releaseproof-abc kept");
    expect(docker.removedContainers).toContain("releaseproof-abc-build");
    expect(docker.removed).toEqual([]);
  });

  it("starts nothing when it is aborted before the rebuild", async () => {
    const docker = happyPath();
    await expect(
      rebuildPackage(source, target, { docker, signal: AbortSignal.abort() }),
    ).rejects.toThrow(AbortedError);
    expect(docker.volumes).toEqual([]);
    expect(docker.specs).toEqual([]);
  });

  it("does not blame Docker when it is aborted during the first docker command", async () => {
    const controller = new AbortController();
    const docker = happyPath();
    docker.serverVersion = async () => {
      controller.abort();
      throw new ToolError("Docker is not available: docker version was killed with SIGINT");
    };
    await expect(
      rebuildPackage(source, target, { docker, signal: controller.signal }),
    ).rejects.toThrow(AbortedError);
    expect(docker.volumes).toEqual([]);
  });

  it.each(["createVolume", "pull", "imageDigest"] as const)(
    "removes the volume when it is aborted during %s",
    async (method) => {
      const controller = new AbortController();
      const docker = happyPath();
      vi.spyOn(docker, method).mockImplementation(async () => {
        controller.abort();
        // The real imageDigest never rejects. The others do, because their command was stopped
        // too; that is not a Docker problem.
        if (method !== "imageDigest") throw new ToolError("docker failed: killed with SIGINT");
        return undefined as never;
      });
      const options = { docker, volumeId: "abc", signal: controller.signal, cleanupDelayMs: 0 };
      await expect(rebuildPackage(source, target, options)).rejects.toThrow(AbortedError);
      expect(docker.removed).toContain("releaseproof-abc");
    },
  );

  it("tries again while Docker still has the volume in use", async () => {
    const { docker, options } = aborting("build");
    let calls = 0;
    docker.removeVolume = async (name) => {
      calls += 1;
      if (calls <= 2) throw new ToolError("docker volume rm failed: volume is in use");
      docker.removed.push(name);
    };
    const log = vi.fn();
    await expect(rebuildPackage(source, target, { ...options, log })).rejects.toThrow(AbortedError);
    // Two failures, then two clean passes: the container could have come back after the first.
    expect(docker.removed).toEqual(["releaseproof-abc", "releaseproof-abc"]);
    expect(docker.removedContainers).toHaveLength(4);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("could not clean up"));
  });

  it("says so when it cannot clean up, and still stops", async () => {
    const { docker, options } = aborting("build");
    docker.removeContainer = async () => {
      throw new ToolError("docker rm --force failed: daemon gone");
    };
    const log = vi.fn();
    await expect(rebuildPackage(source, target, { ...options, log })).rejects.toThrow(AbortedError);
    expect(log).toHaveBeenCalledWith(
      "could not clean up releaseproof-abc: docker rm --force failed: daemon gone",
    );
  });
});

describe("pinManagerVersion", () => {
  const plan: BuildPlan = {
    packageDir: ".",
    packageName: "tiny",
    packageVersion: "1.0.0",
    manager: { name: "pnpm", spec: "pnpm@10", source: "lockfile" },
    nodeMajor: 22,
    nodeSource: "default",
    image: "node:22-bookworm",
    install: { argv: ["corepack", "pnpm@10", "install"], cwd: "/work/repo" },
    rebuildDeps: { argv: ["corepack", "pnpm@10", "-r", "rebuild"], cwd: "/work/repo" },
    build: {
      argv: ["corepack", "pnpm@10", "--filter", "pnpm@10", "run", "build"],
      cwd: "/work/repo",
    },
    buildSource: "x",
    pack: { argv: ["corepack", "pnpm@10", "pack"], cwd: "/work/repo" },
    packDir: "/work/repo",
    warnings: [],
  };

  it("replaces only the spec token, and leaves exact specs alone", () => {
    const pinned = pinManagerVersion(plan, "10.14.0");
    expect(pinned.manager.spec).toBe("pnpm@10.14.0");
    expect(pinned.build?.argv).toEqual([
      "corepack",
      "pnpm@10.14.0",
      "--filter",
      "pnpm@10",
      "run",
      "build",
    ]);
    expect(pinned.pack.argv[1]).toBe("pnpm@10.14.0");
    expect(pinManagerVersion(plan, undefined)).toBe(plan);
    const exact = { ...plan, manager: { ...plan.manager, spec: "pnpm@10.4.1" } };
    expect(pinManagerVersion(exact, "10.4.1")).toBe(exact);
  });
});

describe("rebuildPackage without an install stage", () => {
  it("goes clone → build → export and takes the tool version from the build stage", async () => {
    const npmInspection = {
      ...inspection,
      lockfiles: ["package-lock.json"],
      lockfileDetails: { npm: 3 },
      packages: [{ dir: ".", name: "tiny", version: "1.0.0", scripts: { test: "tap" } }],
    };
    const docker = happyPath({
      clone: () => ({
        stdout: Buffer.from(`${INSPECTION_MARKER}\n${JSON.stringify(npmInspection)}`),
      }),
      build: () => ({
        stdout: Buffer.from(`${TOOL_VERSION_MARKER} 10.9.9\n${tarballSha}  package.tgz\n`),
      }),
    });
    const result = await rebuildPackage(source, target, { docker, volumeId: "abc" });
    expect(result.status).toBe("ok");
    expect(docker.stages()).toEqual(["init", "clone", "history", "build", "export"]);
    expect(result.plan?.installSkipped).toMatch(/npm pack needs no node_modules/);
    expect(result.toolVersion).toBe("npm 10.9.9");
  });
});
