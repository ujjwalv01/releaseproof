import { describe, expect, it } from "vitest";
import { ToolError } from "../errors.js";
import { parseSpec, toPurl } from "./spec.js";

describe("parseSpec", () => {
  it("parses an unscoped exact spec", () => {
    expect(parseSpec("sigstore@5.0.0")).toEqual({
      name: "sigstore",
      version: "5.0.0",
      purl: "pkg:npm/sigstore@5.0.0",
    });
  });

  it("parses a scoped spec and escapes only the scope marker in the purl", () => {
    expect(parseSpec("@sigstore/verify@4.1.2")).toEqual({
      name: "@sigstore/verify",
      version: "4.1.2",
      purl: "pkg:npm/%40sigstore/verify@4.1.2",
    });
  });

  it("preserves the case of legacy unscoped and scoped package names", () => {
    expect(parseSpec("JSONStream@1.3.5")).toEqual({
      name: "JSONStream",
      version: "1.3.5",
      purl: "pkg:npm/JSONStream@1.3.5",
    });
    expect(parseSpec("@Legacy/Package@1.0.0")).toEqual({
      name: "@Legacy/Package",
      version: "1.0.0",
      purl: "pkg:npm/%40Legacy/Package@1.0.0",
    });
  });

  it("accepts prerelease versions", () => {
    expect(parseSpec("pkg@1.0.0-beta.1")).toEqual({
      name: "pkg",
      version: "1.0.0-beta.1",
      purl: "pkg:npm/pkg@1.0.0-beta.1",
    });
  });

  it("strips a single leading v or = from the version", () => {
    expect(parseSpec("left-pad@v1.3.0")).toEqual({
      name: "left-pad",
      version: "1.3.0",
      purl: "pkg:npm/left-pad@1.3.0",
    });
    expect(parseSpec("left-pad@=1.3.0")).toEqual({
      name: "left-pad",
      version: "1.3.0",
      purl: "pkg:npm/left-pad@1.3.0",
    });
    expect(parseSpec("@scope/pkg@v1.2.3-rc.1")).toEqual({
      name: "@scope/pkg",
      version: "1.2.3-rc.1",
      purl: "pkg:npm/%40scope/pkg@1.2.3-rc.1",
    });
  });

  it.each(["pkg@1.2.3+build", "pkg@1.0.0-beta.1+build.5", "pkg@v1.2.3+build"])(
    "rejects build metadata in %j",
    (input) => {
      expect(() => parseSpec(input)).toThrow(/build metadata/);
    },
  );

  it.each(["sigstore", "@sigstore/verify", "sigstore@", "@5.0.0"])(
    "rejects %j without an exact version",
    (input) => {
      expect(() => parseSpec(input)).toThrow(ToolError);
    },
  );

  it.each(["express", "@scope/pkg", "JSONStream"])(
    "explains how to give a version for %j",
    (name) => {
      expect(() => parseSpec(name)).toThrow(
        new ToolError(
          `Give an exact version: ${name}@<version>, for example ${name}@1.2.3 (npm view ${name} version prints the latest)`,
        ),
      );
    },
  );

  it.each([
    ["bad name@1.0.0", 'Invalid package name "bad name"'],
    ["bad name", 'Expected <name>@<version>, got "bad name"'],
    ["express@latest", 'Expected an exact version such as 1.2.3, got "latest"'],
    ["express@", 'Expected an exact version such as 1.2.3, got ""'],
  ])("preserves the other parse error for %j", (input, message) => {
    expect(() => parseSpec(input)).toThrow(new ToolError(message));
  });

  it.each([
    "sigstore@^5.0.0",
    "sigstore@latest",
    "sigstore@5",
    "sigstore@5.0",
    "sigstore@vv5.0.0",
    "sigstore@==5.0.0",
  ])("rejects range or tag %j: a verdict must be about one tarball", (input) => {
    expect(() => parseSpec(input)).toThrow(/exact version/);
  });

  it.each([
    "./pkg.tgz",
    "../pkg",
    "/tmp/pkg",
    "C:\\pkg",
    "file:../pkg.tgz",
    "pkg-1.0.0.tgz",
    "pkg-1.0.0.tar.gz",
    "pkg@file:../pkg.tgz",
  ])("names %j as a local file or folder", (input) => {
    expect(() => parseSpec(input)).toThrow(/local file or folder.*--stage <id>/);
  });

  it.each([
    "https://registry.npmjs.org/@scope/x/-/x-1.0.0.tgz",
    "http://example.com/pkg.tgz",
    "pkg@https://example.com/pkg.tgz",
  ])("names %j as a URL, even when it ends in .tgz", (input) => {
    expect(() => parseSpec(input)).toThrow(/is a URL; give the package name and exact version/);
  });

  it.each([
    "git+ssh://git@github.com/user/repo.git",
    "git+https://github.com/user/repo.git",
    "git://github.com/user/repo.git",
    "ssh://git@github.com/user/repo.git",
    "github:user/repo",
    "gitlab:user/repo",
    "bitbucket:user/repo",
    "git@github.com:user/repo.git",
    "pkg@github:user/repo",
  ])("names %j as a git dependency", (input) => {
    expect(() => parseSpec(input)).toThrow(/git dependency.*published to an npm registry/);
  });

  it.each(["npm:alias@1.0.0", "npm:@scope/alias@1.0.0", "pkg@npm:alias@1.0.0"])(
    "names %j as an npm: alias",
    (input) => {
      expect(() => parseSpec(input)).toThrow(/npm: alias; give the real package name/);
    },
  );

  it.each([
    "pkg@^1.2.3",
    "pkg@~1.2",
    "pkg@1.x",
    "pkg@1",
    "pkg@*",
    "pkg@>=1 <2",
    "pkg@1.2",
    "pkg@1.2.x",
    "pkg@<2",
    "pkg@1.2.3 - 2.3.4",
  ])("names %j as a version range", (input) => {
    expect(() => parseSpec(input)).toThrow(/version range; give an exact version/);
  });

  it("still parses names that merely look like unsupported specs", () => {
    expect(parseSpec("git@1.2.3").name).toBe("git");
    expect(parseSpec("pkg.tgz@1.0.0").name).toBe("pkg.tgz");
    expect(parseSpec("pkg@1.0.0-beta.tgz").version).toBe("1.0.0-beta.tgz");
  });

  it.each([
    ["pkg@latest", 'Expected an exact version such as 1.2.3, got "latest"'],
    ["pkg@1.2.3.4", 'Expected an exact version such as 1.2.3, got "1.2.3.4"'],
    ["user/repo", 'Expected <name>@<version>, got "user/repo"'],
  ])("keeps today's message for %j", (input, message) => {
    expect(() => parseSpec(input)).toThrow(new ToolError(message));
  });

  it.each([
    ".hidden@1.0.0",
    "_Hidden@1.0.0",
    "..@1.0.0",
    "bad name@1.0.0",
    "@scope@1.0.0",
    "a/b@1.0.0",
    "@.Scope/Package@1.0.0",
    "@Scope/.Package@1.0.0",
    "@Scope/_Package@1.0.0",
    "Bad%2FName@1.0.0",
    `${"A".repeat(215)}@1.0.0`,
  ])("rejects invalid package name in %j", (input) => {
    expect(() => parseSpec(input)).toThrow(/Invalid package name/);
  });
});

describe("toPurl", () => {
  it("matches npm-package-arg's encoding", () => {
    expect(toPurl("sigstore", "5.0.0")).toBe("pkg:npm/sigstore@5.0.0");
    expect(toPurl("@types/node", "22.0.0")).toBe("pkg:npm/%40types/node@22.0.0");
  });
});
