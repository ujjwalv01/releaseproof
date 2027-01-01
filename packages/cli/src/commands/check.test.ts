import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AbortedError, type CheckOptions, type CheckReport, ToolError } from "@releaseproof/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCheckCommand } from "./check.js";

function fakeReport(exitCode: 0 | 1 | 2): CheckReport {
  return {
    reportVersion: 1,
    package: {
      name: "x",
      version: "1.0.0",
      origin: "published",
      registry: "https://registry.npmjs.org/",
      sha256: "cd".repeat(32),
      sha512: "ab".repeat(32),
      files: 1,
    },
    provenance: {
      status: "missing",
      problems: [],
      warnings: [],
      mismatches: [],
      publishAttestation: { status: "missing" },
    },
    source: undefined,
    rebuild: undefined,
    diff: undefined,
    verdict: {
      status: "could-not-verify",
      exitCode,
      summary: "summary",
      reasons: ["r"],
      findings: [],
      counts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
    },
    durationMs: 1,
  };
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) },
  };
}

describe("runCheckCommand", () => {
  it("maps options, streams progress to stderr and returns the verdict's exit code", async () => {
    const runCheck = vi.fn(async (options: CheckOptions) => {
      options.log?.("fetching x@1.0.0");
      return fakeReport(1);
    });
    const { out, err, io: streams } = io();
    const code = await runCheckCommand(
      "x@1.0.0",
      {
        repo: "https://github.com/o/r",
        node: "22",
        keepVolume: true,
        rekor: false,
        previous: false,
        policy: false,
      },
      streams,
      { runCheck },
    );
    expect(code).toBe(1);
    expect(runCheck.mock.calls[0]?.[0]).toMatchObject({
      spec: "x@1.0.0",
      repository: "https://github.com/o/r",
      nodeMajor: 22,
      keepVolume: true,
      rekor: false,
      previous: false,
      policy: false,
      toolVersion: expect.stringMatching(/^\d+\.\d+\.\d+/),
    });
    expect(err).toEqual(["… fetching x@1.0.0\n"]);
    expect(out.join("")).toContain("Verdict: summary");
  });

  it("prints JSON when asked and stays quiet with --quiet", async () => {
    const runCheck = vi.fn(async (options: CheckOptions) => {
      expect(options.log).toBeUndefined();
      return fakeReport(0);
    });
    const { out, err, io: streams } = io();
    const code = await runCheckCommand("x@1.0.0", { json: true, quiet: true }, streams, {
      runCheck,
    });
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(JSON.parse(out.join(""))).toMatchObject({
      verdict: { status: "could-not-verify", exitCode: 0 },
    });
  });

  it("turns ToolError into exit code 2 with a message, and rejects a bad --node", async () => {
    const runCheck = vi.fn(async () => {
      throw new ToolError("Docker is not available");
    });
    const { err, io: streams } = io();
    expect(await runCheckCommand("x@1.0.0", {}, streams, { runCheck })).toBe(2);
    expect(err).toEqual(["error: Docker is not available\n"]);
    for (const badNode of [
      "twenty",
      "0x16",
      "0b10110",
      "1e1",
      "22.0",
      "+22",
      "-22",
      "9",
      "41",
      "",
    ]) {
      const s = io();
      expect(await runCheckCommand("x@1.0.0", { node: badNode }, s.io, { runCheck })).toBe(2);
      expect(s.err[0]).toMatch(/--node must be a Node\.js major version/);
    }
  });

  it("with --json a ToolError prints one error object to stdout and keeps the stderr line", async () => {
    const runCheck = vi.fn(async () => {
      throw new ToolError("Docker is not available");
    });
    const { out, err, io: streams } = io();
    expect(await runCheckCommand("x@1.0.0", { json: true }, streams, { runCheck })).toBe(2);
    expect(err).toEqual(["error: Docker is not available\n"]);
    expect(JSON.parse(out.join(""))).toEqual({ error: { message: "Docker is not available" } });
  });

  it("without --json a ToolError leaves stdout empty", async () => {
    const runCheck = vi.fn(async () => {
      throw new ToolError("Docker is not available");
    });
    const { out, err, io: streams } = io();
    expect(await runCheckCommand("x@1.0.0", {}, streams, { runCheck })).toBe(2);
    expect(out).toEqual([]);
    expect(err).toEqual(["error: Docker is not available\n"]);
  });
});

describe("runCheckCommand with --format", () => {
  it("prints the Markdown report without a run link and keeps package text fenced", async () => {
    const report = fakeReport(1);
    report.verdict.summary = "saw ``` @mention in a path";
    const runCheck = vi.fn(async () => report);
    const { out, io: streams } = io();
    const code = await runCheckCommand("x@1.0.0", { format: "markdown" }, streams, { runCheck });
    expect(code).toBe(1);
    const text = out.join("");
    expect(text).toContain("## ⚠️ COULD NOT VERIFY");
    expect(text).toContain("````text");
    expect(text).not.toContain("Workflow run:");
    expect(text).not.toContain("\u001b[");
  });

  it("treats --format json and --json as the same, and rejects them together with different values", async () => {
    const runCheck = vi.fn(async () => fakeReport(0));
    const asFormat = io();
    expect(
      await runCheckCommand("x@1.0.0", { format: "json", quiet: true }, asFormat.io, { runCheck }),
    ).toBe(0);
    expect(JSON.parse(asFormat.out.join(""))).toMatchObject({
      verdict: { status: "could-not-verify", exitCode: 0 },
    });

    const callsBefore = runCheck.mock.calls.length;
    const conflict = io();
    expect(
      await runCheckCommand("x@1.0.0", { json: true, format: "markdown" }, conflict.io, {
        runCheck,
      }),
    ).toBe(2);
    expect(conflict.err.join("")).toMatch(/--json and --format markdown disagree/);
    // With --json set, usage errors still emit the one JSON error object on stdout.
    expect(JSON.parse(conflict.out.join(""))).toEqual({
      error: { message: "--json and --format markdown disagree; pass only one of them" },
    });
    expect(runCheck.mock.calls.length).toBe(callsBefore);

    const invalid = io();
    expect(await runCheckCommand("x@1.0.0", { format: "yaml" }, invalid.io, { runCheck })).toBe(2);
    expect(invalid.err.join("")).toMatch(/--format expects text, markdown or json/);
    expect(runCheck.mock.calls.length).toBe(callsBefore);
  });

  it("keeps writing JSON to --report and prints one error object for --format json failures", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "releaseproof-format-"));
    try {
      const reportPath = path.join(dir, "report.json");
      const expected = fakeReport(0);
      const runCheck = vi.fn(async () => expected);
      const withReport = io();
      expect(
        await runCheckCommand(
          "x@1.0.0",
          { format: "markdown", report: reportPath, quiet: true },
          withReport.io,
          { runCheck },
        ),
      ).toBe(0);
      expect(withReport.out.join("")).toContain("## ⚠️ COULD NOT VERIFY");
      expect(readFileSync(reportPath, "utf8")).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const failing = vi.fn(async () => {
      throw new ToolError("Docker is not available");
    });
    const streams = io();
    expect(
      await runCheckCommand("x@1.0.0", { format: "json" }, streams.io, { runCheck: failing }),
    ).toBe(2);
    expect(JSON.parse(streams.out.join(""))).toEqual({
      error: { message: "Docker is not available" },
    });
  });
});

describe("runCheckCommand with --image", () => {
  it.each(["--privileged", "node:", "node:22\n", "node\0", ""])(
    "rejects %j before running a check",
    async (image) => {
      const runCheck = vi.fn(async () => fakeReport(0));
      const streams = io();
      expect(await runCheckCommand("x@1.0.0", { image }, streams.io, { runCheck })).toBe(2);
      expect(runCheck).not.toHaveBeenCalled();
      expect(streams.out).toEqual([]);
      expect(streams.err).toEqual([
        `error: --image must be a Docker image reference such as node:22-bookworm, got ${JSON.stringify(image)}\n`,
      ]);
    },
  );

  it.each(["node:22-bookworm", "registry.example.com:5000/team/node:22", undefined])(
    "passes valid image %j through unchanged",
    async (image) => {
      const runCheck = vi.fn(async (_options: CheckOptions) => fakeReport(0));
      expect(await runCheckCommand("x@1.0.0", { image }, io().io, { runCheck })).toBe(0);
      expect(runCheck.mock.calls[0]?.[0].image).toBe(image);
    },
  );
});

describe("runCheckCommand with --memory", () => {
  it.each([
    "0",
    "0g",
    "5m",
    "4096",
    "1k",
    "4gb",
    "four",
    "-1g",
    "4g --privileged",
    "4g; echo unsafe",
    "4g\0",
    "4\n2g",
  ])("rejects %j before running a check", async (memory) => {
    const runCheck = vi.fn(async () => fakeReport(0));
    const streams = io();
    expect(await runCheckCommand("x@1.0.0", { memory }, streams.io, { runCheck })).toBe(2);
    expect(runCheck).not.toHaveBeenCalled();
    expect(streams.out).toEqual([]);
    expect(streams.err).toEqual([
      `error: --memory must be a Docker size such as 4g or 6144m, got "${memory}"\n`,
    ]);
  });

  it.each([
    ["4g", "4g"],
    ["6144m", "6144m"],
    ["6m", "6m"],
    [" 4G ", "4g"],
    [" 6G ", "6g"],
    ["", undefined],
    ["   ", undefined],
    [undefined, undefined],
  ])("normalizes %j before running a check", async (memory, expected) => {
    const runCheck = vi.fn(async (_options: CheckOptions) => fakeReport(0));
    expect(await runCheckCommand("x@1.0.0", { memory }, io().io, { runCheck })).toBe(0);
    expect(runCheck).toHaveBeenCalledOnce();
    expect(runCheck.mock.calls[0]?.[0].memory).toBe(expected);
  });
});

describe("runCheckCommand with --workflow and --ref", () => {
  it("passes both on as given", async () => {
    const runCheck = vi.fn(async (_options: CheckOptions) => fakeReport(0));
    await runCheckCommand(
      "x@1.0.0",
      { workflow: ".github/workflows/release.yml", ref: "refs/tags/v*" },
      io().io,
      { runCheck },
    );
    await runCheckCommand("x@1.0.0", {}, io().io, { runCheck });
    expect(runCheck.mock.calls[0]?.[0]).toMatchObject({
      workflow: ".github/workflows/release.yml",
      ref: "refs/tags/v*",
    });
    expect(runCheck.mock.calls[1]?.[0].workflow).toBeUndefined();
    expect(runCheck.mock.calls[1]?.[0].ref).toBeUndefined();
  });

  it.each([
    [{ workflow: "" }, "--workflow must be the path of a workflow file"],
    [{ workflow: "/abs/release.yml" }, "--workflow must be the path of a workflow file"],
    [{ workflow: ".github/workflows/../x.yml" }, "--workflow must be the path of a workflow file"],
    [{ ref: "main" }, "--ref must be a full ref or a pattern for one"],
  ])("is a usage error with exit code 2 for %j, without any request", async (extra, message) => {
    // The real check: the value is refused before the registry is asked.
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { out, err, io: streams } = io();
    const code = await runCheckCommand("x@1.0.0", { ...extra, quiet: true }, streams);
    expect(code).toBe(2);
    expect(err.join("")).toContain(`error: ${message}`);
    expect(out).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe("runCheckCommand with --no-rebuild", () => {
  it("passes rebuild: false on, and leaves it alone otherwise", async () => {
    const runCheck = vi.fn(async (_options: CheckOptions) => fakeReport(2));
    await runCheckCommand("x@1.0.0", { rebuild: false }, io().io, { runCheck });
    await runCheckCommand("x@1.0.0", { rebuild: true }, io().io, { runCheck });
    await runCheckCommand("x@1.0.0", {}, io().io, { runCheck });
    expect(runCheck.mock.calls.map((call) => call[0].rebuild)).toEqual([false, true, undefined]);
  });

  it.each([
    [{ image: "node:22-bookworm" }, "--image"],
    [{ node: "22" }, "--node"],
    [{ buildCommand: "npm run build" }, "--build-command"],
    [{ sourcePackage: "@new/name" }, "--source-package"],
    [{ packDir: "dist" }, "--pack-dir"],
    [{ memory: "6g" }, "--memory"],
    [{ keepVolume: true }, "--keep-volume"],
  ])("is a usage error together with %j", async (extra, flag) => {
    const runCheck = vi.fn(async (_options: CheckOptions) => fakeReport(0));
    const { out, err, io: streams } = io();
    const code = await runCheckCommand("x@1.0.0", { rebuild: false, ...extra }, streams, {
      runCheck,
    });
    expect(code).toBe(2);
    expect(err.join("")).toBe(
      `error: --no-rebuild cannot be combined with ${flag}: that option only configures the rebuild\n`,
    );
    expect(out).toEqual([]);
    expect(runCheck).not.toHaveBeenCalled();
  });

  it("names every rebuild option that was given, and answers in JSON when asked to", async () => {
    const runCheck = vi.fn(async (_options: CheckOptions) => fakeReport(0));
    const { out, err, io: streams } = io();
    const code = await runCheckCommand(
      "x@1.0.0",
      { rebuild: false, image: "node:22-bookworm", memory: "6g", keepVolume: true, json: true },
      streams,
      { runCheck },
    );
    const message =
      "--no-rebuild cannot be combined with --image, --memory, --keep-volume: those options only configure the rebuild";
    expect(code).toBe(2);
    expect(err.join("")).toBe(`error: ${message}\n`);
    expect(JSON.parse(out.join(""))).toEqual({ error: { message } });
    expect(runCheck).not.toHaveBeenCalled();
  });

  it("accepts the rebuild options when the rebuild runs, and the others with --no-rebuild", async () => {
    const runCheck = vi.fn(async (_options: CheckOptions) => fakeReport(2));
    expect(
      await runCheckCommand(
        "x@1.0.0",
        { image: "node:22-bookworm", node: "22", memory: "6g", keepVolume: true },
        io().io,
        { runCheck },
      ),
    ).toBe(2);
    expect(
      await runCheckCommand(
        "x@1.0.0",
        { rebuild: false, repo: "https://github.com/o/r", commit: "a".repeat(40), offline: true },
        io().io,
        { runCheck },
      ),
    ).toBe(2);
    expect(runCheck).toHaveBeenCalledTimes(2);
  });
});

describe("runCheckCommand with --token", () => {
  const warning =
    "warning: --token is visible in shell history and process lists; prefer npm login (.npmrc), or NPM_TOKEN for registry.npmjs.org\n";

  it("warns on stderr without printing the token, and still passes it on", async () => {
    const runCheck = vi.fn(async (_options: CheckOptions) => fakeReport(0));
    const { out, err, io: streams } = io();
    const code = await runCheckCommand("x@1.0.0", { token: "npm_secret123" }, streams, {
      runCheck,
    });
    expect(code).toBe(0);
    expect(err[0]).toBe(warning);
    expect([...err, ...out].join("")).not.toContain("npm_secret123");
    expect(runCheck.mock.calls[0]?.[0]).toMatchObject({ token: "npm_secret123" });
  });

  it("says nothing without --token, and nothing with --quiet", async () => {
    const runCheck = vi.fn(async () => fakeReport(0));
    const without = io();
    await runCheckCommand("x@1.0.0", {}, without.io, { runCheck });
    expect(without.err).not.toContain(warning);

    const quiet = io();
    await runCheckCommand("x@1.0.0", { token: "npm_secret123", quiet: true }, quiet.io, {
      runCheck,
    });
    expect(quiet.err).toEqual([]);
  });
});

describe("runCheckCommand with --stage", () => {
  it("passes the stage id through and allows the package argument to be absent", async () => {
    const runCheck = vi.fn(async (_options: CheckOptions) => fakeReport(2));
    const { io: streams } = io();
    await runCheckCommand(
      undefined,
      { stage: "123e4567-e89b-12d3-a456-426614174000", quiet: true },
      streams,
      {
        runCheck,
      },
    );
    expect(runCheck.mock.calls[0]?.[0]).toMatchObject({
      spec: undefined,
      stageId: "123e4567-e89b-12d3-a456-426614174000",
    });
  });
});

describe("runCheckCommand with --repo", () => {
  // The real core runCheck rejects these before fetching anything, so the default
  // deps keep the test offline and prove the exit code end to end.
  it.each(["github.com/o/r", "nope"])(
    "rejects %j with exit code 2 before any fetch",
    async (repo) => {
      const streams = io();
      const code = await runCheckCommand("x@1.0.0", { repo }, streams.io);
      expect(code).toBe(2);
      expect(streams.out).toEqual([]);
      expect(streams.err).toEqual([
        `error: --repo must be a GitHub repository such as https://github.com/owner/repo or owner/repo, got ${JSON.stringify(repo)}\n`,
      ]);
    },
  );

  it("passes a readable --repo through unchanged", async () => {
    const runCheck = vi.fn(async (_options: CheckOptions) => fakeReport(0));
    expect(
      await runCheckCommand("x@1.0.0", { repo: "git+https://github.com/o/r.git" }, io().io, {
        runCheck,
      }),
    ).toBe(0);
    expect(runCheck.mock.calls[0]?.[0].repository).toBe("git+https://github.com/o/r.git");
  });
});

describe("runCheckCommand with --report", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "releaseproof-cli-report-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("writes pretty-printed JSON with a trailing newline, creates parent dirs, and keeps text on stdout", async () => {
    const dir = makeTempDir();
    const reportPath = path.join(dir, "nested", "sub", "report.json");
    const expected = fakeReport(1);
    const runCheck = vi.fn(async () => expected);
    const streams = io();

    const code = await runCheckCommand("x@1.0.0", { report: reportPath, quiet: true }, streams.io, {
      runCheck,
    });

    expect(code).toBe(1);
    expect(streams.err).toEqual([]);
    expect(streams.out.join("")).toContain("Verdict: summary");
    const contents = readFileSync(reportPath, "utf8");
    expect(contents).toBe(`${JSON.stringify(expected, null, 2)}\n`);
  });

  it("writes the file and keeps JSON on stdout when combined with --json", async () => {
    const dir = makeTempDir();
    const reportPath = path.join(dir, "report.json");
    const expected = fakeReport(0);
    const runCheck = vi.fn(async () => expected);
    const streams = io();

    const code = await runCheckCommand(
      "x@1.0.0",
      { json: true, report: reportPath, quiet: true },
      streams.io,
      { runCheck },
    );

    expect(code).toBe(0);
    expect(streams.err).toEqual([]);
    expect(streams.out.join("")).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    expect(readFileSync(reportPath, "utf8")).toBe(`${JSON.stringify(expected, null, 2)}\n`);
  });

  it.each(["", "   ", "report\0.json"])(
    "rejects invalid --report path %j before running a check",
    async (report) => {
      const runCheck = vi.fn(async () => fakeReport(0));
      const streams = io();

      const code = await runCheckCommand("x@1.0.0", { report }, streams.io, { runCheck });

      expect(code).toBe(2);
      expect(runCheck).not.toHaveBeenCalled();
      expect(streams.out).toEqual([]);
      expect(streams.err).toEqual([
        `error: --report expects a file path, got ${JSON.stringify(report)}\n`,
      ]);
    },
  );

  it("exits 2 before running check with an error: line and no stack trace when --report is an existing directory", async () => {
    const dir = makeTempDir();
    const runCheck = vi.fn(async () => fakeReport(0));
    const streams = io();

    const code = await runCheckCommand("x@1.0.0", { report: dir, quiet: true }, streams.io, {
      runCheck,
    });

    expect(code).toBe(2);
    expect(runCheck).not.toHaveBeenCalled();
    expect(streams.out).toEqual([]);
    expect(streams.err).toHaveLength(1);
    expect(streams.err[0]).toMatch(/^error: could not write report to /);
    expect(streams.err[0]).not.toMatch(/^\s+at /m);
  });

  it("exits 2 before running check when a parent segment is a regular file, including single JSON error under --json", async () => {
    const dir = makeTempDir();
    const blocker = path.join(dir, "not-a-dir");
    writeFileSync(blocker, "occupied", "utf8");
    const reportPath = path.join(blocker, "report.json");
    const runCheck = vi.fn(async () => fakeReport(0));
    const streams = io();

    const code = await runCheckCommand(
      "x@1.0.0",
      { json: true, report: reportPath, quiet: true },
      streams.io,
      { runCheck },
    );

    expect(code).toBe(2);
    expect(runCheck).not.toHaveBeenCalled();
    expect(streams.err).toHaveLength(1);
    expect(streams.err[0]).toMatch(/^error: could not write report to /);
    expect(streams.err[0]).not.toMatch(/^\s+at /m);
    const parsed = JSON.parse(streams.out.join("")) as { error?: { message: string } };
    expect(parsed.error?.message).toMatch(/^could not write report to /);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "exits 2 before running check when the target directory is not writable",
    async () => {
      const dir = makeTempDir();
      const readOnlyDir = path.join(dir, "locked");
      mkdirSync(readOnlyDir);
      chmodSync(readOnlyDir, 0o555);
      const reportPath = path.join(readOnlyDir, "report.json");
      const runCheck = vi.fn(async () => fakeReport(0));
      const streams = io();

      try {
        const code = await runCheckCommand(
          "x@1.0.0",
          { report: reportPath, quiet: true },
          streams.io,
          { runCheck },
        );

        expect(code).toBe(2);
        expect(runCheck).not.toHaveBeenCalled();
        expect(streams.out).toEqual([]);
        expect(streams.err).toHaveLength(1);
        expect(streams.err[0]).toMatch(/^error: could not write report to /);
        expect(streams.err[0]).not.toMatch(/^\s+at /m);
      } finally {
        chmodSync(readOnlyDir, 0o755);
      }
    },
  );

  it("overwrites an existing writable --report file", async () => {
    const dir = makeTempDir();
    const reportPath = path.join(dir, "report.json");
    writeFileSync(reportPath, '{"stale":true}\n', "utf8");
    const expected = fakeReport(0);
    const runCheck = vi.fn(async () => expected);
    const streams = io();

    const code = await runCheckCommand("x@1.0.0", { report: reportPath, quiet: true }, streams.io, {
      runCheck,
    });

    expect(code).toBe(0);
    expect(runCheck).toHaveBeenCalledTimes(1);
    expect(readFileSync(reportPath, "utf8")).toBe(`${JSON.stringify(expected, null, 2)}\n`);
  });

  it("does not write --report when runCheck throws ToolError", async () => {
    const dir = makeTempDir();
    const reportPath = path.join(dir, "should-not-exist", "report.json");
    const runCheck = vi.fn(async () => {
      throw new ToolError("Docker is not available");
    });
    const streams = io();

    const code = await runCheckCommand("x@1.0.0", { report: reportPath }, streams.io, { runCheck });

    expect(code).toBe(2);
    expect(streams.out).toEqual([]);
    expect(streams.err).toEqual(["error: Docker is not available\n"]);
    expect(() => readFileSync(reportPath, "utf8")).toThrow();
  });
});

describe("runCheckCommand with --patch-lines", () => {
  function reportWithPatch(): CheckReport {
    const patch = [
      "--- rebuild/lib/index.js",
      "+++ release/lib/index.js",
      "@@ -1,8 +1,8 @@",
      "-const a = 1;",
      "+const a = 2;",
      " const b = 2;",
      " const c = 3;",
      " const d = 4;",
      " const e = 5;",
      " const f = 6;",
      " const g = 7;",
    ].join("\n");
    const base = fakeReport(1);
    return {
      ...base,
      verdict: {
        ...base.verdict,
        counts: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
        findings: [
          {
            id: "file-changed",
            severity: "high",
            title: "1 file differs from the source",
            detail: "Not what a clean build produces.",
            paths: ["lib/index.js"],
            evidence: { patches: { "lib/index.js": patch } },
          },
        ],
      },
    };
  }

  it("shows at most 5 diff lines per file and then the more-lines footer for --patch-lines 5", async () => {
    const runCheck = vi.fn(async () => reportWithPatch());
    const streams = io();

    const code = await runCheckCommand("x@1.0.0", { patchLines: "5", quiet: true }, streams.io, {
      runCheck,
    });

    expect(code).toBe(1);
    const out = streams.out.join("");
    expect(out).toContain("            --- lib/index.js\n");
    expect(out).toContain("            @@ -1,8 +1,8 @@\n");
    expect(out).toContain("             const c = 3;\n");
    expect(out).not.toContain("             const d = 4;\n");
    expect(out).toContain("            … 4 more lines (see --json)\n");
  });

  it("shows no diff lines while naming each changed file for --patch-lines 0", async () => {
    const runCheck = vi.fn(async () => reportWithPatch());
    const streams = io();

    const code = await runCheckCommand("x@1.0.0", { patchLines: "0", quiet: true }, streams.io, {
      runCheck,
    });

    expect(code).toBe(1);
    const out = streams.out.join("");
    expect(out).toContain("            --- lib/index.js\n            … 9 lines (see --json)\n");
    expect(out).not.toContain("@@ -1,8 +1,8 @@");
    expect(out).not.toContain("const a");
  });

  it("shows the whole patch with no truncation line for a large --patch-lines value", async () => {
    const runCheck = vi.fn(async () => reportWithPatch());
    const streams = io();

    const code = await runCheckCommand("x@1.0.0", { patchLines: "500", quiet: true }, streams.io, {
      runCheck,
    });

    expect(code).toBe(1);
    const out = streams.out.join("");
    expect(out).toContain("             const g = 7;\n");
    expect(out).not.toContain("more lines");
    expect(out).not.toContain("see --json");
  });

  it.each(["", "   ", "-1", "1.5", "abc", "0x10", "1e2", "+5"])(
    "rejects invalid --patch-lines value %j before running a check",
    async (patchLines) => {
      const runCheck = vi.fn(async () => fakeReport(0));
      const streams = io();

      const code = await runCheckCommand("x@1.0.0", { patchLines }, streams.io, { runCheck });

      expect(code).toBe(2);
      expect(runCheck).not.toHaveBeenCalled();
      expect(streams.out).toEqual([]);
      expect(streams.err).toEqual([
        `error: --patch-lines expects a whole number 0 or more, got ${JSON.stringify(patchLines)}\n`,
      ]);
    },
  );

  it("omits ANSI escape codes when io.color is not enabled", async () => {
    const runCheck = vi.fn(async () => fakeReport(2));
    const { out, io: streams } = io();
    await runCheckCommand("x@1.0.0", {}, streams, { runCheck });
    expect(out.join("")).not.toContain("\u001b[");
  });

  it("colors only the Verdict line when color is enabled and never colors --json", async () => {
    const cases: Array<[CheckReport["verdict"]["status"], 0 | 1 | 2, string]> = [
      ["matches-source", 0, "\u001b[32m"],
      ["differs-from-source", 1, "\u001b[31m"],
      ["could-not-verify", 2, "\u001b[33m"],
    ];
    for (const [status, exitCode, ansiPrefix] of cases) {
      const report = fakeReport(exitCode);
      report.verdict.status = status;
      const runCheck = vi.fn(async () => report);
      const { out, io: streams } = io();
      await runCheckCommand("x@1.0.0", {}, { ...streams, color: true }, { runCheck });
      const text = out.join("");
      expect(text).toContain(`${ansiPrefix}Verdict: summary`);
      const nonVerdict = text
        .split("\n")
        .filter((line) => !line.includes("Verdict:"))
        .join("\n");
      expect(nonVerdict).not.toContain("\u001b[");
    }

    const jsonOut = io();
    await runCheckCommand(
      "x@1.0.0",
      { json: true },
      { ...jsonOut.io, color: true },
      { runCheck: vi.fn(async () => fakeReport(0)) },
    );
    expect(jsonOut.out.join("")).not.toContain("\u001b[");
  });
});

describe("runCheckCommand with --vsa", () => {
  const now = () => new Date("2026-12-29T00:10:52.345Z");
  const dirs: string[] = [];
  const tempDir = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "releaseproof-cli-vsa-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes the unsigned statement next to the normal output, creating directories", async () => {
    const file = path.join(tempDir(), "out", "nested", "x.vsa.json");
    const { out, io: streams } = io();
    const code = await runCheckCommand("x@1.0.0", { vsa: file }, streams, {
      runCheck: async () => fakeReport(2),
      now,
    });
    expect(code).toBe(2);
    expect(out.join("")).toContain("Verdict: summary");
    const text = readFileSync(file, "utf8");
    expect(text.endsWith("}\n")).toBe(true);
    expect(JSON.parse(text)).toMatchObject({
      _type: "https://in-toto.io/Statement/v1",
      subject: [
        { name: "pkg:npm/x@1.0.0", digest: { sha256: "cd".repeat(32), sha512: "ab".repeat(32) } },
      ],
      predicateType: "https://slsa.dev/verification_summary/v1",
      predicate: {
        timeVerified: "2026-12-29T00:10:52Z",
        verificationResult: "FAILED",
        verifiedLevels: ["FAILED"],
        releaseproof_verdict: "could-not-verify",
      },
    });
  });

  it("writes PASSED only for a report that matches", async () => {
    const dir = tempDir();
    const results: string[] = [];
    for (const status of ["matches-source", "differs-from-source", "could-not-verify"] as const) {
      const file = path.join(dir, `${status}.json`);
      const report = fakeReport(
        status === "matches-source" ? 0 : status === "differs-from-source" ? 1 : 2,
      );
      report.verdict.status = status;
      await runCheckCommand("x@1.0.0", { vsa: file }, io().io, {
        runCheck: async () => report,
        now,
      });
      results.push(JSON.parse(readFileSync(file, "utf8")).predicate.verificationResult);
    }
    expect(results).toEqual(["PASSED", "FAILED", "FAILED"]);
  });

  it("writes it with --json and --report as well, without changing either", async () => {
    const dir = tempDir();
    const report = path.join(dir, "report.json");
    const vsa = path.join(dir, "vsa.json");
    const { out, io: streams } = io();
    await runCheckCommand("x@1.0.0", { json: true, report, vsa }, streams, {
      runCheck: async () => fakeReport(2),
      now,
    });
    expect(JSON.parse(out.join(""))).toEqual(JSON.parse(readFileSync(report, "utf8")));
    expect(JSON.parse(out.join(""))).not.toHaveProperty("predicate");
    expect(JSON.parse(readFileSync(vsa, "utf8")).predicateType).toBe(
      "https://slsa.dev/verification_summary/v1",
    );
  });

  it("writes nothing when the check itself fails", async () => {
    const file = path.join(tempDir(), "x.vsa.json");
    const { err, io: streams } = io();
    const code = await runCheckCommand("x@1.0.0", { vsa: file }, streams, {
      runCheck: async () => {
        throw new ToolError("Docker is not available");
      },
      now,
    });
    expect(code).toBe(2);
    expect(err.join("")).toContain("error: Docker is not available");
    expect(() => readFileSync(file, "utf8")).toThrow();
  });

  it("removes a statement left by an earlier run when the check itself fails", async () => {
    const dir = tempDir();
    const file = path.join(dir, "x.vsa.json");
    const report = path.join(dir, "report.json");
    writeFileSync(file, '{"predicate":{"verificationResult":"PASSED"}}');
    writeFileSync(report, "{}");
    await runCheckCommand("x@1.0.0", { vsa: file, report }, io().io, {
      runCheck: async () => {
        throw new ToolError("registry is unreachable");
      },
      now,
    });
    expect(() => readFileSync(file, "utf8")).toThrow();
    // --report keeps what it always did: the old file is left alone.
    expect(readFileSync(report, "utf8")).toBe("{}");
  });

  it("does not remove anything when the path itself is refused", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "keep.txt"), "keep");
    const code = await runCheckCommand("x@1.0.0", { vsa: dir }, io().io, {
      runCheck: async () => fakeReport(0),
      now,
    });
    expect(code).toBe(2);
    expect(readFileSync(path.join(dir, "keep.txt"), "utf8")).toBe("keep");
  });

  it.each(["", "   ", "a\0b"])("rejects the path %j before running a check", async (vsa) => {
    const runCheck = vi.fn(async (_options: CheckOptions) => fakeReport(0));
    const { err, io: streams } = io();
    const code = await runCheckCommand("x@1.0.0", { vsa }, streams, { runCheck, now });
    expect(code).toBe(2);
    expect(runCheck).not.toHaveBeenCalled();
    expect(err).toEqual([`error: --vsa expects a file path, got ${JSON.stringify(vsa)}\n`]);
  });

  it("refuses a directory as the path before running a check", async () => {
    const dir = tempDir();
    const runCheck = vi.fn(async (_options: CheckOptions) => fakeReport(0));
    const { err, io: streams } = io();
    const code = await runCheckCommand("x@1.0.0", { vsa: dir }, streams, { runCheck, now });
    expect(code).toBe(2);
    expect(runCheck).not.toHaveBeenCalled();
    expect(err).toEqual([
      `error: could not write verification summary to ${dir}: path is a directory\n`,
    ]);
  });

  it("uses the current time when none is injected", async () => {
    const file = path.join(tempDir(), "x.vsa.json");
    const before = Date.now();
    await runCheckCommand("x@1.0.0", { vsa: file }, io().io, {
      runCheck: async () => fakeReport(0),
    });
    const written = Date.parse(JSON.parse(readFileSync(file, "utf8")).predicate.timeVerified);
    expect(written).toBeGreaterThanOrEqual(before - 1000);
    expect(written).toBeLessThanOrEqual(Date.now());
  });
});

describe("runCheckCommand with --tarball", () => {
  const source = { repo: "https://github.com/o/r", commit: "b".repeat(40) };

  it("passes the file to the check, with the package argument as a cross-check", async () => {
    const runCheck = vi.fn(async (_options: CheckOptions) => fakeReport(0));
    const { io: streams } = io();
    const code = await runCheckCommand(
      "x@1.0.0",
      { tarball: "./x-1.0.0.tgz", ...source },
      streams,
      { runCheck },
    );
    expect(code).toBe(0);
    expect(runCheck.mock.calls[0]?.[0]).toMatchObject({
      spec: "x@1.0.0",
      tarballPath: "./x-1.0.0.tgz",
      repository: "https://github.com/o/r",
      commit: "b".repeat(40),
    });
    expect(runCheck.mock.calls[0]?.[0].stageId).toBeUndefined();

    await runCheckCommand(undefined, { tarball: "x.tgz", ...source }, streams, { runCheck });
    expect(runCheck.mock.calls[1]?.[0]).toMatchObject({ spec: undefined, tarballPath: "x.tgz" });
  });

  it.each([
    ["--stage", { stage: "123e4567-e89b-12d3-a456-426614174000" }],
    ["--registry", { registry: "https://registry.example.test/" }],
    ["--token", { token: "secret-token" }],
  ])("refuses --tarball together with %s, with exit code 2 and no check", async (flag, extra) => {
    const runCheck = vi.fn(async () => fakeReport(0));
    const { out, err, io: streams } = io();
    const code = await runCheckCommand(
      undefined,
      { tarball: "x.tgz", ...source, ...extra, quiet: true },
      streams,
      { runCheck },
    );
    expect(code).toBe(2);
    expect(runCheck).not.toHaveBeenCalled();
    expect(err).toEqual([
      `error: --tarball cannot be combined with ${flag}: a tarball on disk is checked without a registry\n`,
    ]);
    expect(out).toEqual([]);
    expect(err.join("")).not.toContain("secret-token");
  });

  it.each(["", "   ", "a\0b"])("rejects the empty or malformed path %j", async (tarball) => {
    const runCheck = vi.fn(async () => fakeReport(0));
    const { err, io: streams } = io();
    const code = await runCheckCommand(undefined, { tarball, ...source }, streams, { runCheck });
    expect(code).toBe(2);
    expect(runCheck).not.toHaveBeenCalled();
    expect(err).toEqual([`error: --tarball expects a file path, got ${JSON.stringify(tarball)}\n`]);
  });

  it("prints the local file in the text report and no registry in the JSON report", async () => {
    const report = fakeReport(0);
    report.package = {
      name: "x",
      version: "1.0.0",
      origin: "local",
      file: "x-1.0.0.tgz",
      sha256: "cd".repeat(32),
      sha512: "ab".repeat(32),
      files: 1,
    };
    const runCheck = vi.fn(async () => report);
    const text = io();
    await runCheckCommand(undefined, { tarball: "dir/x-1.0.0.tgz", ...source }, text.io, {
      runCheck,
    });
    expect(text.out.join("")).toContain("Package      x@1.0.0 (local file x-1.0.0.tgz), 1 files");
    const json = io();
    await runCheckCommand(
      undefined,
      { tarball: "dir/x-1.0.0.tgz", ...source, json: true },
      json.io,
      {
        runCheck,
      },
    );
    expect(JSON.parse(json.out.join("")).package).toEqual({
      name: "x",
      version: "1.0.0",
      origin: "local",
      file: "x-1.0.0.tgz",
      sha256: "cd".repeat(32),
      sha512: "ab".repeat(32),
      files: 1,
    });
  });
});

describe("runCheckCommand when it is interrupted (#110)", () => {
  it("passes the signal on, prints no report and writes no file", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "releaseproof-cli-abort-"));
    try {
      const report = path.join(dir, "report.json");
      const vsa = path.join(dir, "x.vsa.json");
      writeFileSync(vsa, "from an earlier run");
      const { signal } = new AbortController();
      const runCheck = vi.fn(async (_: CheckOptions): Promise<CheckReport> => {
        throw new AbortedError();
      });
      const { out, err, io: streams } = io();
      await expect(
        runCheckCommand("x@1.0.0", { json: true, report, vsa }, streams, { runCheck, signal }),
      ).rejects.toThrow(AbortedError);
      expect(runCheck.mock.calls[0]?.[0].signal).toBe(signal);
      // Not even the JSON error object: nothing went wrong, and there is no verdict.
      expect(out).toEqual([]);
      expect(err).toEqual([]);
      expect(() => readFileSync(report)).toThrow(/ENOENT/);
      expect(() => readFileSync(vsa)).toThrow(/ENOENT/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
