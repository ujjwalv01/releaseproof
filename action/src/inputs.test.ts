import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ToolError } from "@releaseproof/core";
import { describe, expect, it } from "vitest";
import { type ActionContext, parseInputs } from "./inputs.js";

const sha = "a".repeat(40);

function workspaceWith(manifest: unknown): string {
  const dir = mkdtempSync(path.join(tmpdir(), "releaseproof-action-"));
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest));
  return dir;
}

function context(overrides: Partial<ActionContext> = {}): ActionContext {
  return {
    eventName: "release",
    repository: "ujjwalv01/releaseproof",
    serverUrl: "https://github.com",
    sha,
    workspace: workspaceWith({ name: "releaseproof", version: "1.2.3" }),
    ...overrides,
  };
}

function inputs(values: Record<string, string>) {
  return (name: string) => values[name] ?? "";
}

describe("parseInputs", () => {
  it("defaults package and version from the checkout's package.json", () => {
    const parsed = parseInputs(
      inputs({ repo: "https://github.com/ujjwalv01/releaseproof", commit: sha, token: "t" }),
      context(),
    );
    expect(parsed).toMatchObject({
      spec: "releaseproof@1.2.3",
      repository: "https://github.com/ujjwalv01/releaseproof",
      commit: sha,
      failOn: "non-zero",
      createIssue: false,
      issueLabels: [],
      reportPath: "releaseproof-report.json",
      token: "t",
    });
  });

  it.each([{}, { package: "published" }, { version: "2.0.0" }] as Record<string, string>[])(
    "requires both explicit inputs with a private root: %j",
    (values) => {
      const workspace = workspaceWith({ name: "root", version: "1.0.0", private: true });
      expect(() => parseInputs(inputs(values), context({ workspace }))).toThrow(
        new ToolError(
          'The root package.json is private (a monorepo?); set the "package" and "version" inputs to the package you publish',
        ),
      );
    },
  );

  it("honors explicit inputs with a private root", () => {
    const workspace = workspaceWith({ name: "root", version: "1.0.0", private: true });
    expect(
      parseInputs(inputs({ package: "published", version: "2.0.0" }), context({ workspace })).spec,
    ).toBe("published@2.0.0");
  });

  it("continues defaulting from a non-private root", () => {
    const workspace = workspaceWith({ name: "published", version: "2.0.0", private: false });
    expect(parseInputs(inputs({}), context({ workspace })).spec).toBe("published@2.0.0");
  });

  it("prefers explicit inputs and validates them with the CLI's rules", () => {
    const parsed = parseInputs(
      inputs({
        package: "@scope/pkg",
        version: "2.0.0",
        node: "24",
        "fail-on": "differs",
        "create-issue": "TRUE",
        "issue-labels": "security, releaseproof ,",
        "report-path": "out/report.json",
        "badge-path": "badges/releaseproof.json",
        repo: "https://github.com/o/r.git/",
      }),
      context(),
    );
    expect(parsed).toMatchObject({
      spec: "@scope/pkg@2.0.0",
      nodeMajor: 24,
      failOn: "differs",
      createIssue: true,
      issueLabels: ["security", "releaseproof"],
      reportPath: "out/report.json",
      badgePath: "badges/releaseproof.json",
      repository: "https://github.com/o/r",
    });
    expect(() => parseInputs(inputs({ version: "latest" }), context())).toThrow(/exact version/);
  });

  it("accepts a leading v or = in the version input and normalizes it", () => {
    expect(parseInputs(inputs({ version: "v1.2.3" }), context()).spec).toBe("releaseproof@1.2.3");
    expect(parseInputs(inputs({ version: "=1.2.3" }), context()).spec).toBe("releaseproof@1.2.3");
    expect(() => parseInputs(inputs({ version: "1.2.3+build" }), context())).toThrow(
      /build metadata/,
    );
  });

  it("refuses to run on pull_request_target", () => {
    expect(() => parseInputs(inputs({}), context({ eventName: "pull_request_target" }))).toThrow(
      /refuses to run on pull_request_target/,
    );
  });

  it("rejects malformed repo, commit, node, fail-on, create-issue and report-path", () => {
    const bad: Array<[Record<string, string>, RegExp]> = [
      [{ repo: "https://gitlab.com/o/r" }, /must look like https:\/\/github.com/],
      [{ commit: "abc" }, /full 40-character SHA/],
      [{ node: "twenty" }, /Input "node" must be a Node\.js major/],
      [{ node: "0x16" }, /Input "node" must be a Node\.js major/],
      [{ node: "0b10110" }, /Input "node" must be a Node\.js major/],
      [{ node: "1e1" }, /Input "node" must be a Node\.js major/],
      [{ node: "22.0" }, /Input "node" must be a Node\.js major/],
      [{ node: "+22" }, /Input "node" must be a Node\.js major/],
      [{ node: "-22" }, /Input "node" must be a Node\.js major/],
      [{ node: "9" }, /Input "node" must be a Node\.js major/],
      [{ node: "41" }, /Input "node" must be a Node\.js major/],
      [{ "fail-on": "sometimes" }, /non-zero, differs or never/],
      [{ "create-issue": "yes" }, /true or false/],
      [{ rekor: "sometimes" }, /Input "rekor" must be true or false/],
      [{ "compare-previous": "maybe" }, /Input "compare-previous" must be true or false/],
      [{ policy: "sometimes" }, /Input "policy" must be true or false/],
      [{ policy: "0" }, /Input "policy" must be true or false/],
      [{ workflow: "release.yml" }, /Input "workflow" must be the path of a workflow file/],
      [{ workflow: "/abs/.github/workflows/release.yml" }, /Input "workflow" must be the path/],
      [{ workflow: ".github/workflows/../../x.yml" }, /Input "workflow" must be the path/],
      [{ ref: "main" }, /Input "ref" must be a full ref or a pattern for one/],
      [{ ref: "refs/heads/a..b" }, /Input "ref" must be a full ref or a pattern for one/],
      [{ rebuild: "no" }, /Input "rebuild" must be true or false, got "no"/],
      [{ "report-path": "../escape.json" }, /relative path inside the workspace/],
      [{ "report-path": "/tmp/x.json" }, /relative path inside the workspace/],
      [{ "badge-path": "../escape.json" }, /"badge-path" must be a relative path/],
      [{ "badge-path": "/tmp/badge.json" }, /"badge-path" must be a relative path/],
      [{ "vsa-path": "../escape.json" }, /"vsa-path" must be a relative path/],
      [{ "vsa-path": "/tmp/vsa.json" }, /"vsa-path" must be a relative path/],
      [{ "vsa-path": "out\\..\\..\\vsa.json" }, /"vsa-path" must be a relative path/],
    ];
    for (const [values, message] of bad) {
      expect(() => parseInputs(inputs(values), context()), JSON.stringify(values)).toThrow(message);
    }
  });

  it("requires package and version when the workspace has no usable package.json", () => {
    const empty = mkdtempSync(path.join(tmpdir(), "releaseproof-action-empty-"));
    expect(() => parseInputs(inputs({}), context({ workspace: empty }))).toThrow(ToolError);
    expect(
      parseInputs(inputs({ package: "x", version: "1.0.0" }), context({ workspace: empty })).spec,
    ).toBe("x@1.0.0");
  });
});

describe("parseInputs with a stage id", () => {
  it("accepts a stage id, with the package spec as an optional cross-check", () => {
    const parsed = parseInputs(
      inputs({ stage: "123E4567-e89b-12d3-a456-426614174000" }),
      context(),
    );
    expect(parsed.stageId).toBe("123e4567-e89b-12d3-a456-426614174000");
    expect(parsed.spec).toBe("releaseproof@1.2.3");
    const empty = mkdtempSync(path.join(tmpdir(), "releaseproof-action-stage-"));
    const noSpec = parseInputs(
      inputs({ stage: "123e4567-e89b-12d3-a456-426614174000" }),
      context({ workspace: empty }),
    );
    expect(noSpec.spec).toBeUndefined();
  });

  it.each([
    ["false", false],
    ["FALSE", false],
    ["true", true],
    ["TRUE", true],
    ["", true],
  ])("parses rekor input %j to %j", (rekor, expected) => {
    const parsed = parseInputs(inputs({ rekor }), context());
    expect(parsed.rekor).toBe(expected);
  });

  it("compares with the previous release unless compare-previous is false", () => {
    expect(parseInputs(inputs({}), context()).comparePrevious).toBe(true);
    expect(parseInputs(inputs({ "compare-previous": "TRUE" }), context()).comparePrevious).toBe(
      true,
    );
    expect(parseInputs(inputs({ "compare-previous": "false" }), context()).comparePrevious).toBe(
      false,
    );
  });

  it("writes no verification summary file unless vsa-path is given", () => {
    expect(parseInputs(inputs({}), context()).vsaPath).toBeUndefined();
    expect(parseInputs(inputs({ "vsa-path": "  " }), context()).vsaPath).toBeUndefined();
    expect(parseInputs(inputs({ "vsa-path": " out/x.vsa.json " }), context()).vsaPath).toBe(
      "out/x.vsa.json",
    );
  });

  it.each([
    ["false", false],
    ["FALSE", false],
    ["true", true],
    [" True ", true],
    ["", true],
  ])("parses policy input %j to %j", (policy, expected) => {
    expect(parseInputs(inputs({ policy }), context()).policy).toBe(expected);
  });

  it("reads the expected workflow and ref, and expects none when they are empty", () => {
    const given = parseInputs(
      inputs({ workflow: " ./.github/workflows/release.yml ", ref: " refs/tags/v* " }),
      context(),
    );
    expect(given).toMatchObject({ workflow: ".github/workflows/release.yml", ref: "refs/tags/v*" });
    const empty = parseInputs(inputs({ workflow: "  ", ref: "" }), context());
    expect(empty.workflow).toBeUndefined();
    expect(empty.ref).toBeUndefined();
  });

  it.each([
    ["false", false],
    [" False ", false],
    ["true", true],
    ["TRUE", true],
    ["", true],
  ])("parses rebuild input %j to %j", (rebuild, expected) => {
    const parsed = parseInputs(inputs({ rebuild }), context());
    expect(parsed.rebuild).toBe(expected);
  });

  it.each([
    [
      { node: "22" },
      'Input "rebuild" is false, so "node" must be empty: that input only configures the rebuild',
    ],
    [{ image: "node:22-bookworm" }, '"image" must be empty'],
    [{ "build-command": "npm run build" }, '"build-command" must be empty'],
    [{ "source-package": "@new/name" }, '"source-package" must be empty'],
    [{ "pack-dir": "dist" }, '"pack-dir" must be empty'],
    [{ memory: "6g" }, '"memory" must be empty'],
    [
      { node: "22", memory: "6g" },
      'Input "rebuild" is false, so "node", "memory" must be empty: those inputs only configure the rebuild',
    ],
  ])("refuses rebuild: false together with %j", (extra, message) => {
    expect(() => parseInputs(inputs({ rebuild: "false", ...extra }), context())).toThrow(message);
    expect(() => parseInputs(inputs({ rebuild: "false", ...extra }), context())).toThrow(ToolError);
    // The same inputs are fine when the rebuild runs.
    expect(parseInputs(inputs({ rebuild: "true", ...extra }), context()).rebuild).toBe(true);
  });

  it("accepts rebuild: false with the inputs that do not configure the rebuild", () => {
    const parsed = parseInputs(
      inputs({
        rebuild: "false",
        repo: "https://github.com/ujjwalv01/releaseproof",
        commit: sha,
        "fail-on": "never",
        "badge-path": "badge.json",
      }),
      context(),
    );
    expect(parsed).toMatchObject({ rebuild: false, failOn: "never", commit: sha });
  });

  it("does not use a private root as a stage cross-check", () => {
    const workspace = workspaceWith({ name: "root", version: "1.0.0", private: true });
    const stage = "123e4567-e89b-12d3-a456-426614174000";
    const ctx = context({ workspace });
    expect(parseInputs(inputs({ stage }), ctx).spec).toBeUndefined();
    expect(parseInputs(inputs({ stage, package: "published", version: "2.0.0" }), ctx).spec).toBe(
      "published@2.0.0",
    );
    expect(() => parseInputs(inputs({ stage, package: "published" }), ctx)).toThrow(
      /root package.json is private/,
    );
  });

  it("rejects a malformed stage id", () => {
    expect(() => parseInputs(inputs({ stage: "../approve" }), context())).toThrow(
      /stage id \(UUID\)/,
    );
  });
});

describe("parseInputs memory", () => {
  it("accepts Docker sizes and rejects anything else", () => {
    expect(parseInputs(inputs({ memory: "6G" }), context()).memory).toBe("6g");
    expect(parseInputs(inputs({}), context()).memory).toBeUndefined();
    expect(() => parseInputs(inputs({ memory: "lots" }), context())).toThrow(/Docker size/);
  });

  it.each([
    ["4g", "4g"],
    ["6144m", "6144m"],
    ["6m", "6m"],
    [" 4G ", "4g"],
    [" 6G ", "6g"],
    ["", undefined],
    ["   ", undefined],
  ])("normalizes %j", (memory, expected) => {
    expect(parseInputs(inputs({ memory }), context()).memory).toBe(expected);
  });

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
  ])("rejects %j with the existing input message", (memory) => {
    expect(() => parseInputs(inputs({ memory }), context())).toThrow(
      new ToolError(`Input "memory" must be a Docker size such as 4g or 6144m, got "${memory}"`),
    );
  });
});

describe("parseInputs with a tarball", () => {
  const source = { repo: "https://github.com/ujjwalv01/releaseproof", commit: sha };

  it("takes a path inside the workspace and does not read package.json for the spec", () => {
    const ctx = context();
    const parsed = parseInputs(inputs({ ...source, tarball: "dist/releaseproof-1.2.3.tgz" }), ctx);
    expect(parsed).toMatchObject({
      tarballPath: path.join(ctx.workspace, "dist/releaseproof-1.2.3.tgz"),
      stageId: undefined,
      spec: undefined,
      repository: "https://github.com/ujjwalv01/releaseproof",
      commit: sha,
    });
    expect(parseInputs(inputs(source), ctx).tarballPath).toBeUndefined();
  });

  it("works under a private monorepo root, which says nothing about the tarball", () => {
    const workspace = workspaceWith({ name: "monorepo", version: "0.0.0", private: true });
    const parsed = parseInputs(
      inputs({ ...source, tarball: "packages/widgets/widgets-1.4.0.tgz" }),
      context({ workspace }),
    );
    expect(parsed.spec).toBeUndefined();
    expect(parsed.tarballPath).toBe(path.join(workspace, "packages/widgets/widgets-1.4.0.tgz"));
  });

  it("uses explicit package and version as a cross-check, and wants both or neither", () => {
    const both = parseInputs(
      inputs({ ...source, tarball: "pkg.tgz", package: "@acme/widgets", version: "v1.4.0" }),
      context(),
    );
    expect(both.spec).toBe("@acme/widgets@1.4.0");
    for (const one of [{ package: "@acme/widgets" }, { version: "1.4.0" }]) {
      expect(() =>
        parseInputs(inputs({ ...source, tarball: "pkg.tgz", ...one }), context()),
      ).toThrow(
        'With "tarball", set both "package" and "version" to cross-check the file, or neither',
      );
    }
    expect(() =>
      parseInputs(
        inputs({ ...source, tarball: "pkg.tgz", package: "widgets", version: "latest" }),
        context(),
      ),
    ).toThrow(/exact version/);
  });

  it.each(["/tmp/pkg.tgz", "../pkg.tgz", "dist/../../pkg.tgz", "dist\\..\\..\\pkg.tgz", ".."])(
    "rejects the path %j, which is not inside the workspace",
    (tarball) => {
      expect(() => parseInputs(inputs({ ...source, tarball }), context())).toThrow(
        `Input "tarball" must be a relative path inside the workspace, got "${tarball}"`,
      );
    },
  );

  it("cannot be combined with a stage id", () => {
    expect(() =>
      parseInputs(
        inputs({ ...source, tarball: "pkg.tgz", stage: "123e4567-e89b-12d3-a456-426614174000" }),
        context(),
      ),
    ).toThrow(ToolError);
  });

  it("still refuses pull_request_target", () => {
    expect(() =>
      parseInputs(
        inputs({ ...source, tarball: "pkg.tgz" }),
        context({ eventName: "pull_request_target" }),
      ),
    ).toThrow(/refuses to run on pull_request_target/);
  });
});
