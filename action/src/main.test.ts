import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AbortedError, type CheckReport, ToolError } from "@releaseproof/core";
import { describe, expect, it, vi } from "vitest";
import { type ActionIo, runAction, selectReusableIssue } from "./main.js";

const sha = "a".repeat(40);

function reportWith(status: CheckReport["verdict"]["status"], exitCode: 0 | 1 | 2): CheckReport {
  return {
    reportVersion: 1,
    package: {
      name: "releaseproof",
      version: "1.2.3",
      origin: "published",
      registry: "https://registry.npmjs.org/",
      sha256: "cd".repeat(32),
      sha512: "ab".repeat(32),
      files: 3,
    },
    provenance: {
      status: "missing",
      problems: ["no attestations"],
      warnings: [],
      mismatches: [],
      publishAttestation: { status: "missing" },
    },
    source: undefined,
    rebuild: undefined,
    diff: undefined,
    verdict: {
      status,
      exitCode,
      summary: `${status.toUpperCase()}: because`,
      reasons: ["because"],
      findings: [],
      counts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
    },
    durationMs: 1,
  };
}

function fakeIo(
  inputs: Record<string, string>,
  check: ActionIo["check"],
  overrides: Partial<ActionIo> = {},
) {
  const workspace = mkdtempSync(path.join(tmpdir(), "releaseproof-action-main-"));
  writeFileSync(
    path.join(workspace, "package.json"),
    JSON.stringify({ name: "releaseproof", version: "1.2.3" }),
  );
  const io = {
    outputs: {} as Record<string, string>,
    failures: [] as string[],
    infos: [] as string[],
    warnings: [] as string[],
    summaries: [] as string[],
    files: {} as Record<string, string>,
    removed: [] as string[],
    issues: [] as Array<{
      number: number;
      url: string;
      title: string;
      body: string;
      labels: string[];
    }>,
    comments: [] as Array<{ issueNumber: number; body: string }>,
  };
  const actionIo: ActionIo = {
    getInput: (name) => inputs[name] ?? "",
    context: {
      eventName: "release",
      repository: "ujjwalv01/releaseproof",
      serverUrl: "https://github.com",
      sha,
      workspace,
      runUrl: "https://github.com/ujjwalv01/releaseproof/actions/runs/7",
    },
    setOutput: (name, value) => {
      io.outputs[name] = value;
    },
    setFailed: (message) => {
      io.failures.push(message);
    },
    info: (message) => {
      io.infos.push(message);
    },
    warning: (message) => {
      io.warnings.push(message);
    },
    writeSummary: async (markdown) => {
      io.summaries.push(markdown);
    },
    writeFile: (relativePath, contents) => {
      io.files[relativePath] = contents;
    },
    removeFile: (relativePath) => {
      delete io.files[relativePath];
      io.removed.push(relativePath);
    },
    findOpenIssue: async ({ title, labels }) => {
      const match = io.issues.find(
        (issue) => issue.title === title && labels.every((label) => issue.labels.includes(label)),
      );
      return match ? { number: match.number, url: match.url } : undefined;
    },
    commentOnIssue: async ({ issueNumber, body }) => {
      io.comments.push({ issueNumber, body });
    },
    createIssue: async ({ title, body, labels }) => {
      const number = io.issues.length + 1;
      const url = `https://github.com/ujjwalv01/releaseproof/issues/${number}`;
      io.issues.push({ number, url, title, body, labels });
      return url;
    },
    check,
    ...overrides,
  };
  return { io, actionIo };
}

describe("runAction", () => {
  it.each(["--privileged", "node:", "node:22\n", "node\0", "   "])(
    "rejects image %j before running a check",
    async (image) => {
      const check = vi.fn(async () => reportWith("matches-source", 0));
      const { io, actionIo } = fakeIo({ image }, check);
      await runAction(actionIo);
      expect(check).not.toHaveBeenCalled();
      expect(io.failures).toEqual([
        `Input "image" must be a Docker image reference such as node:22-bookworm, got ${JSON.stringify(image)}`,
      ]);
      expect(io.outputs).toEqual({});
      expect(io.files).toEqual({});
    },
  );

  it.each(["node:22-bookworm", "registry.example.com:5000/team/node:22", ""])(
    "passes valid or absent image %j through",
    async (image) => {
      const check = vi.fn(async (_options: Parameters<ActionIo["check"]>[0]) =>
        reportWith("matches-source", 0),
      );
      const { io, actionIo } = fakeIo({ image }, check);
      await runAction(actionIo);
      expect(check.mock.calls[0]?.[0].image).toBe(image || undefined);
      expect(io.failures).toEqual([]);
    },
  );

  it("runs the check with the inputs, writes outputs, summary and JSON, and fails on a non-zero verdict", async () => {
    const check = vi.fn(async (_options: Parameters<ActionIo["check"]>[0]) =>
      reportWith("differs-from-source", 1),
    );
    const { io, actionIo } = fakeIo(
      { repo: "https://github.com/ujjwalv01/releaseproof", commit: sha, token: "t" },
      check,
    );
    await runAction(actionIo);

    expect(check.mock.calls[0]?.[0]).toMatchObject({
      spec: "releaseproof@1.2.3",
      repository: "https://github.com/ujjwalv01/releaseproof",
      commit: sha,
      rekor: true,
      previous: true,
      policy: true,
    });
    expect(io.outputs).toMatchObject({
      verdict: "differs-from-source",
      "exit-code": "1",
      findings: "0",
      "highest-severity": "none",
      "report-path": "releaseproof-report.json",
    });
    expect(JSON.parse(io.files["releaseproof-report.json"] ?? "{}")).toMatchObject({
      verdict: { status: "differs-from-source" },
    });
    expect(io.summaries[0]).toContain("## 🚨 DIFFERS FROM SOURCE — `releaseproof@1.2.3`");
    expect(io.failures).toEqual(["DIFFERS-FROM-SOURCE: because"]);
    expect(io.issues).toEqual([]);
  });

  it("checks a tarball in the workspace without asking a registry", async () => {
    const check = vi.fn(async (_options: Parameters<ActionIo["check"]>[0]) =>
      reportWith("matches-source", 0),
    );
    const { io, actionIo } = fakeIo(
      {
        tarball: "releaseproof-1.2.3.tgz",
        repo: "https://github.com/ujjwalv01/releaseproof",
        commit: sha,
        registry: "https://registry.npmjs.org/",
      },
      check,
    );
    await runAction(actionIo);

    const options = check.mock.calls[0]?.[0];
    expect(options).toMatchObject({
      tarballPath: path.join(actionIo.context.workspace, "releaseproof-1.2.3.tgz"),
      repository: "https://github.com/ujjwalv01/releaseproof",
      commit: sha,
    });
    // The checkout's package.json is not a cross-check, and the default registry is dropped.
    expect(options?.spec).toBeUndefined();
    expect(options?.stageId).toBeUndefined();
    expect(options?.registry).toBeUndefined();
    expect(io.failures).toEqual([]);
    expect(io.outputs).toMatchObject({ verdict: "matches-source", "exit-code": "0" });
  });

  it("fails before any check when tarball and stage are both set", async () => {
    const check = vi.fn(async () => reportWith("matches-source", 0));
    const { io, actionIo } = fakeIo(
      { tarball: "pkg.tgz", stage: "123e4567-e89b-12d3-a456-426614174000" },
      check,
    );
    await runAction(actionIo);
    expect(check).not.toHaveBeenCalled();
    expect(io.failures).toEqual([
      'Inputs "tarball" and "stage" cannot be combined: one check is about one tarball',
    ]);
  });

  it.each([
    ["matches-source", 0, "matches source 1.2.3", "brightgreen"],
    ["differs-from-source", 1, "differs from source 1.2.3", "red"],
    ["could-not-verify", 2, "could not verify 1.2.3", "lightgrey"],
  ] as const)(
    "writes the badge for verdict %s when badge-path is set",
    async (status, exitCode, message, color) => {
      const { io, actionIo } = fakeIo({ "badge-path": "badge.json" }, async () =>
        reportWith(status, exitCode),
      );
      await runAction(actionIo);
      expect(JSON.parse(io.files["badge.json"] ?? "{}")).toEqual({
        schemaVersion: 1,
        label: "releaseproof",
        message,
        color,
      });
    },
  );

  it("writes no badge file when badge-path is unset", async () => {
    const { io, actionIo } = fakeIo({}, async () => reportWith("matches-source", 0));
    await runAction(actionIo);
    expect(Object.keys(io.files)).toEqual(["releaseproof-report.json"]);
  });

  it("writes the error badge when the check itself fails", async () => {
    const { io, actionIo } = fakeIo({ "badge-path": "badge.json" }, async () => {
      throw new ToolError("registry unreachable");
    });
    await runAction(actionIo);
    expect(JSON.parse(io.files["badge.json"] ?? "{}")).toEqual({
      schemaVersion: 1,
      label: "releaseproof",
      message: "error",
      color: "lightgrey",
    });
    expect(io.failures).toEqual(["could not verify: registry unreachable"]);
  });

  it("sets findings count and highest-severity from sorted findings", async () => {
    const report = reportWith("differs-from-source", 1);
    report.verdict.findings = [
      {
        id: "readme-changed",
        severity: "low",
        title: "Changed non-code file",
        detail: "README.md changed",
        paths: ["package/README.md"],
      },
      {
        id: "file-added",
        severity: "high",
        title: "Added executable file",
        detail: "package/extra.js added",
        paths: ["package/extra.js"],
      },
      {
        id: "file-changed",
        severity: "high",
        title: "Modified executable file",
        detail: "package/index.js changed",
        paths: ["package/index.js"],
      },
    ];
    report.verdict.counts = { critical: 0, high: 2, medium: 0, low: 1, info: 0 };

    const { io, actionIo } = fakeIo({}, async () => report);
    await runAction(actionIo);

    expect(io.outputs.findings).toBe("3");
    expect(io.outputs["highest-severity"]).toBe("high");
  });

  it("opens an issue when asked and the verdict is not a match", async () => {
    const { io, actionIo } = fakeIo(
      { "create-issue": "true", "issue-labels": "security", token: "t" },
      async () => reportWith("could-not-verify", 2),
    );
    await runAction(actionIo);
    expect(io.issues).toHaveLength(1);
    expect(io.issues[0]).toMatchObject({
      title: "releaseproof: releaseproof@1.2.3 COULD NOT VERIFY",
      labels: ["security"],
    });
    expect(io.outputs["issue-url"]).toBe("https://github.com/ujjwalv01/releaseproof/issues/1");

    const matched = fakeIo({ "create-issue": "true" }, async () => reportWith("matches-source", 0));
    await runAction(matched.actionIo);
    expect(matched.io.issues).toEqual([]);
    expect(matched.io.failures).toEqual([]);
  });

  it("honours fail-on and never hides a could-not-verify behind a green job by default", async () => {
    const differs = fakeIo({ "fail-on": "differs" }, async () => reportWith("could-not-verify", 2));
    await runAction(differs.actionIo);
    expect(differs.io.failures).toEqual([]);
    expect(differs.io.outputs["exit-code"]).toBe("2");

    const never = fakeIo({ "fail-on": "never" }, async () => reportWith("differs-from-source", 1));
    await runAction(never.actionIo);
    expect(never.io.failures).toEqual([]);

    const byDefault = fakeIo({}, async () => reportWith("could-not-verify", 2));
    await runAction(byDefault.actionIo);
    expect(byDefault.io.failures).toHaveLength(1);
  });

  it("passes the expected workflow and ref to the check", async () => {
    const check = vi.fn(async () => reportWith("matches-source", 0));
    const { actionIo } = fakeIo(
      { workflow: ".github/workflows/release.yml", ref: "refs/tags/v*" },
      check,
    );
    await runAction(actionIo);
    expect(check.mock.calls[0]).toMatchObject([
      { workflow: ".github/workflows/release.yml", ref: "refs/tags/v*" },
    ]);
  });

  it("stops before the check on a workflow input that could never match", async () => {
    const check = vi.fn(async () => reportWith("matches-source", 0));
    const { io, actionIo } = fakeIo({ workflow: "release.yml" }, check);
    await runAction(actionIo);
    expect(check).not.toHaveBeenCalled();
    expect(io.failures).toHaveLength(1);
    expect(io.failures[0]).toContain('Input "workflow" must be the path of a workflow file');
  });

  it("passes rebuild: false to the check, and rebuild: true by default", async () => {
    const check = vi.fn(async () => reportWith("could-not-verify", 2));
    await runAction(fakeIo({ rebuild: "false", "fail-on": "never" }, check).actionIo);
    await runAction(fakeIo({}, check).actionIo);
    expect(
      check.mock.calls.map((call) => (call as unknown as [{ rebuild: boolean }])[0].rebuild),
    ).toEqual([false, true]);
  });

  it("with rebuild: false, fails the job by default and leaves it green only with fail-on never or differs", async () => {
    const skipped = async () => reportWith("could-not-verify", 2);
    const byDefault = fakeIo({ rebuild: "false" }, skipped);
    await runAction(byDefault.actionIo);
    expect(byDefault.io.failures).toHaveLength(1);
    expect(byDefault.io.outputs).toMatchObject({ verdict: "could-not-verify", "exit-code": "2" });

    for (const failOn of ["never", "differs"]) {
      const relaxed = fakeIo({ rebuild: "false", "fail-on": failOn }, skipped);
      await runAction(relaxed.actionIo);
      expect(relaxed.io.failures, failOn).toEqual([]);
      expect(relaxed.io.outputs.verdict, failOn).toBe("could-not-verify");
    }
  });

  it("stops before the check when rebuild: false meets an input that configures the rebuild", async () => {
    const check = vi.fn(async () => reportWith("matches-source", 0));
    const { io, actionIo } = fakeIo({ rebuild: "false", node: "22" }, check);
    await runAction(actionIo);
    expect(check).not.toHaveBeenCalled();
    expect(io.failures).toEqual([
      'Input "rebuild" is false, so "node" must be empty: that input only configures the rebuild',
    ]);
  });

  it.each(["never", "differs"] as const)(
    "fails the job on a tool error even when fail-on is %j, while still setting outputs",
    async (failOn) => {
      const toolError = fakeIo({ "fail-on": failOn }, async () => {
        throw new ToolError("registry is unreachable");
      });
      await runAction(toolError.actionIo);
      expect(toolError.io.failures).toEqual(["could not verify: registry is unreachable"]);
      expect(toolError.io.outputs).toMatchObject({
        verdict: "could-not-verify",
        "exit-code": "2",
        summary: "registry is unreachable",
      });
    },
  );

  it("sets outputs and a summary before failing closed when the check itself errors", async () => {
    const broken = fakeIo({}, async () => {
      throw new ToolError("Docker is not available");
    });
    await runAction(broken.actionIo);
    expect(broken.io.failures).toEqual(["could not verify: Docker is not available"]);
    expect(broken.io.outputs).toEqual({
      verdict: "could-not-verify",
      "exit-code": "2",
      summary: "Docker is not available",
    });
    expect(broken.io.outputs.findings).toBeUndefined();
    expect(broken.io.outputs["highest-severity"]).toBeUndefined();
    expect(broken.io.summaries).toHaveLength(1);
    expect(broken.io.summaries[0]).toContain("## ⚠️ COULD NOT VERIFY — the check itself failed");
    expect(broken.io.summaries[0]).toContain("```text\nDocker is not available\n```");
    expect(broken.io.issues).toEqual([]);
    expect(broken.io.files).toEqual({});

    const badInput = fakeIo({ node: "x" }, async () => reportWith("matches-source", 0));
    await runAction(badInput.actionIo);
    expect(badInput.io.failures[0]).toMatch(/Input "node"/);
    expect(badInput.io.outputs).toEqual({});
  });

  it("opens an issue when asked even when the check itself errors", async () => {
    const { io, actionIo } = fakeIo(
      { "create-issue": "true", "issue-labels": "security", token: "t" },
      async () => {
        throw new ToolError("registry is unreachable");
      },
    );
    await runAction(actionIo);
    expect(io.outputs).toEqual({
      verdict: "could-not-verify",
      "exit-code": "2",
      summary: "registry is unreachable",
      "issue-url": "https://github.com/ujjwalv01/releaseproof/issues/1",
    });
    expect(io.issues).toHaveLength(1);
    expect(io.issues[0]).toMatchObject({
      title: "releaseproof: could not verify",
      labels: ["security"],
      body: io.summaries[0],
    });
    expect(io.failures).toEqual(["could not verify: registry is unreachable"]);
  });

  it("only warns when the issue cannot be opened", async () => {
    const { io, actionIo } = fakeIo(
      { "create-issue": "true" },
      async () => reportWith("differs-from-source", 1),
      {
        createIssue: async () => {
          throw new Error("Resource not accessible by integration");
        },
      },
    );
    await runAction(actionIo);
    expect(io.warnings[0]).toMatch(
      /could not open an issue .*issues: write.*Resource not accessible/,
    );
    expect(io.failures).toEqual(["DIFFERS-FROM-SOURCE: because"]);
  });

  it("reuses an open issue by commenting on it when the package, version and verdict match", async () => {
    const { io, actionIo } = fakeIo(
      { "create-issue": "true", "issue-labels": "security", token: "t" },
      async () => reportWith("differs-from-source", 1),
    );
    await runAction(actionIo);
    await runAction(actionIo);

    expect(io.issues).toHaveLength(1);
    expect(io.comments).toHaveLength(1);
    expect(io.comments[0]?.issueNumber).toBe(1);
    expect(io.outputs["issue-url"]).toBe("https://github.com/ujjwalv01/releaseproof/issues/1");
  });

  it("opens a new issue when the version or verdict differs", async () => {
    let report = reportWith("differs-from-source", 1);
    const { io, actionIo } = fakeIo(
      { "create-issue": "true", "issue-labels": "security", token: "t" },
      async () => report,
    );
    await runAction(actionIo);

    report = reportWith("could-not-verify", 2);
    await runAction(actionIo);

    report = {
      ...reportWith("differs-from-source", 1),
      package: { ...reportWith("differs-from-source", 1).package, version: "1.2.4" },
    };
    await runAction(actionIo);

    expect(io.issues).toHaveLength(3);
    expect(io.comments).toHaveLength(0);
    expect(io.outputs["issue-url"]).toBe("https://github.com/ujjwalv01/releaseproof/issues/3");
  });

  it("reuses the open issue on repeated tool errors", async () => {
    const { io, actionIo } = fakeIo(
      { "create-issue": "true", "issue-labels": "security", token: "t" },
      async () => {
        throw new ToolError("registry is unreachable");
      },
    );
    await runAction(actionIo);
    await runAction(actionIo);

    expect(io.issues).toHaveLength(1);
    expect(io.issues[0]?.title).toBe("releaseproof: could not verify");
    expect(io.comments).toHaveLength(1);
    expect(io.comments[0]?.issueNumber).toBe(1);
    expect(io.outputs["issue-url"]).toBe("https://github.com/ujjwalv01/releaseproof/issues/1");
  });

  it("warns and opens a new issue if looking up an existing issue fails", async () => {
    const { io, actionIo } = fakeIo(
      { "create-issue": "true", token: "t" },
      async () => reportWith("differs-from-source", 1),
      {
        findOpenIssue: async () => {
          throw new Error("API rate limit exceeded");
        },
      },
    );
    await runAction(actionIo);

    expect(io.warnings[0]).toMatch(
      /could not check for an existing issue: API rate limit exceeded/,
    );
    expect(io.issues).toHaveLength(1);
    expect(io.outputs["issue-url"]).toBe("https://github.com/ujjwalv01/releaseproof/issues/1");
  });
});

describe("selectReusableIssue", () => {
  const title = "releaseproof: demo@1.2.3 differs-from-source";

  it("ignores an outsider's open issue with the same title", () => {
    const result = selectReusableIssue(
      [
        {
          number: 10,
          html_url: "https://github.com/ujjwalv01/releaseproof/issues/10",
          title,
          user: { type: "User" },
          author_association: "NONE",
        },
        {
          number: 11,
          html_url: "https://github.com/ujjwalv01/releaseproof/issues/11",
          title,
          user: { type: "User" },
          author_association: "CONTRIBUTOR",
        },
      ],
      title,
    );
    expect(result).toBeUndefined();
  });

  it("reuses an open issue opened by a bot", () => {
    const result = selectReusableIssue(
      [
        {
          number: 12,
          html_url: "https://github.com/ujjwalv01/releaseproof/issues/12",
          title,
          user: { type: "Bot" },
          author_association: "NONE",
        },
      ],
      title,
    );
    expect(result).toEqual({
      number: 12,
      url: "https://github.com/ujjwalv01/releaseproof/issues/12",
    });
  });

  it("reuses an open issue opened by a repository maintainer and skips pull requests", () => {
    const result = selectReusableIssue(
      [
        {
          number: 13,
          html_url: "https://github.com/ujjwalv01/releaseproof/pull/13",
          title,
          pull_request: {},
          user: { type: "User" },
          author_association: "OWNER",
        },
        {
          number: 14,
          html_url: "https://github.com/ujjwalv01/releaseproof/issues/14",
          title,
          user: { type: "User" },
          author_association: "COLLABORATOR",
        },
      ],
      title,
    );
    expect(result).toEqual({
      number: 14,
      url: "https://github.com/ujjwalv01/releaseproof/issues/14",
    });
  });
});

describe("runAction: the verification summary (#250)", () => {
  const now = () => new Date("2026-12-29T00:10:52.345Z");

  it("sets the outputs actions/attest needs after every completed check, and signs nothing", async () => {
    const { io, actionIo } = fakeIo({}, async () => reportWith("matches-source", 0), { now });
    await runAction(actionIo);
    expect(io.outputs["vsa-subject-name"]).toBe("pkg:npm/releaseproof@1.2.3");
    expect(io.outputs["vsa-subject-digest"]).toBe(`sha256:${"cd".repeat(32)}`);
    expect(JSON.parse(io.outputs["vsa-predicate"] ?? "")).toMatchObject({
      verifier: { id: "https://github.com/ujjwalv01/releaseproof" },
      timeVerified: "2026-12-29T00:10:52Z",
      verificationResult: "PASSED",
      releaseproof_verdict: "matches-source",
    });
    // One line, so it can be passed through a workflow expression as it is.
    expect(io.outputs["vsa-predicate"]).not.toContain("\n");
    // No file unless vsa-path is given.
    expect(io.outputs["vsa-path"]).toBeUndefined();
    expect(Object.keys(io.files)).toEqual(["releaseproof-report.json"]);
  });

  it.each([
    ["differs-from-source", 1],
    ["could-not-verify", 2],
  ] as const)("says FAILED for %s", async (status, exitCode) => {
    const { io, actionIo } = fakeIo(
      { "fail-on": "never" },
      async () => reportWith(status, exitCode),
      {
        now,
      },
    );
    await runAction(actionIo);
    const predicate = JSON.parse(io.outputs["vsa-predicate"] ?? "");
    expect(predicate.verificationResult).toBe("FAILED");
    expect(predicate.verifiedLevels).toEqual(["FAILED"]);
    expect(predicate.releaseproof_verdict).toBe(status);
  });

  it("writes the unsigned statement when vsa-path is given, matching the outputs", async () => {
    const { io, actionIo } = fakeIo(
      { "vsa-path": "out/releaseproof.vsa.json" },
      async () => reportWith("matches-source", 0),
      { now },
    );
    await runAction(actionIo);
    expect(io.outputs["vsa-path"]).toBe("out/releaseproof.vsa.json");
    const statement = JSON.parse(io.files["out/releaseproof.vsa.json"] ?? "");
    expect(statement._type).toBe("https://in-toto.io/Statement/v1");
    expect(statement.predicateType).toBe("https://slsa.dev/verification_summary/v1");
    expect(statement.predicate).toEqual(JSON.parse(io.outputs["vsa-predicate"] ?? ""));
    expect(statement.subject).toEqual([
      {
        name: io.outputs["vsa-subject-name"],
        digest: { sha256: "cd".repeat(32), sha512: "ab".repeat(32) },
      },
    ]);
  });

  it("sets none of them when the check itself errors, and removes a summary left by an earlier run", async () => {
    const { io, actionIo } = fakeIo({ "vsa-path": "x.vsa.json" }, async () => {
      throw new ToolError("Docker is not available");
    });
    io.files["x.vsa.json"] = '{"predicate":{"verificationResult":"PASSED"}}';
    await runAction(actionIo);
    expect(Object.keys(io.outputs).filter((name) => name.startsWith("vsa-"))).toEqual([]);
    expect(io.files["x.vsa.json"]).toBeUndefined();
    expect(io.removed).toEqual(["x.vsa.json"]);

    // Without vsa-path nothing is removed.
    const plain = fakeIo({}, async () => {
      throw new ToolError("Docker is not available");
    });
    await runAction(plain.actionIo);
    expect(plain.io.removed).toEqual([]);
  });
});

describe("runAction when the run is cancelled (#110)", () => {
  it("leaves no output, no summary and no issue, and removes an earlier summary", async () => {
    const { io, actionIo } = fakeIo(
      { "vsa-path": "x.vsa.json", "create-issue": "true", token: "t" },
      async () => {
        throw new AbortedError();
      },
    );
    io.files["x.vsa.json"] = "from an earlier run";
    await expect(runAction(actionIo)).rejects.toThrow(AbortedError);
    expect(io.outputs).toEqual({});
    expect(io.summaries).toEqual([]);
    expect(io.issues).toEqual([]);
    expect(io.failures).toEqual([]);
    expect(io.files["x.vsa.json"]).toBeUndefined();
  });
});
