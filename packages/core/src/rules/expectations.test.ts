import { describe, expect, it } from "vitest";
import { ToolError } from "../errors.js";
import { parseExpectedRef, parseExpectedWorkflow, refMatches } from "./expectations.js";

describe("parseExpectedWorkflow", () => {
  it("accepts a workflow path the way a certificate names it", () => {
    expect(parseExpectedWorkflow(".github/workflows/release.yml")).toBe(
      ".github/workflows/release.yml",
    );
    expect(parseExpectedWorkflow(".github/workflows/publish-npm.yaml")).toBe(
      ".github/workflows/publish-npm.yaml",
    );
  });

  it("drops a leading ./ and surrounding space, and changes nothing else", () => {
    expect(parseExpectedWorkflow("  ./.github/workflows/Release.yml\n")).toBe(
      ".github/workflows/Release.yml",
    );
  });

  it("means no expectation when nothing was given", () => {
    expect(parseExpectedWorkflow(undefined)).toBeUndefined();
  });

  it.each([
    ["empty", ""],
    ["only spaces", "   "],
    ["absolute", "/.github/workflows/release.yml"],
    ["absolute on Windows", "C:\\repo\\.github\\workflows\\release.yml"],
    ["backslashes", ".github\\workflows\\release.yml"],
    ["a parent directory", "../.github/workflows/release.yml"],
    ["a parent directory inside", ".github/workflows/../../evil.yml"],
    ["a file name only", "release.yml"],
    ["another directory", "workflows/release.yml"],
    ["a subdirectory", ".github/workflows/npm/release.yml"],
    ["another extension", ".github/workflows/release.txt"],
    ["no file name", ".github/workflows/.yml/"],
    ["the directory in another case", ".GitHub/workflows/release.yml"],
    ["a space in the name", ".github/workflows/my release.yml"],
    ["a second line", ".github/workflows/release.yml\n.github/workflows/sneaky.yml"],
    ["a certificate URI", "https://github.com/o/r/.github/workflows/release.yml@refs/heads/main"],
    ["a ref attached", ".github/workflows/release.yml@refs/heads/main"],
  ])("refuses %s", (_, value) => {
    expect(() => parseExpectedWorkflow(value)).toThrow(ToolError);
    expect(() => parseExpectedWorkflow(value)).toThrow(
      /^--workflow must be the path of a workflow file in the repository, such as \.github\/workflows\/release\.yml, got "/,
    );
  });

  it("names the input it was given under", () => {
    expect(() => parseExpectedWorkflow("release.yml", 'Input "workflow"')).toThrow(
      'Input "workflow" must be the path of a workflow file in the repository, such as .github/workflows/release.yml, got "release.yml"',
    );
  });
});

describe("parseExpectedRef", () => {
  it.each([
    "refs/heads/main",
    "refs/tags/v*",
    "refs/tags/v1.2.3",
    "refs/heads/release/**",
    "refs/heads/release/*/hotfix",
    "refs/heads/feature/a+b@c",
  ])("accepts %s", (ref) => {
    expect(parseExpectedRef(ref)).toBe(ref);
    expect(parseExpectedRef(`  ${ref} `)).toBe(ref);
  });

  it("means no expectation when nothing was given", () => {
    expect(parseExpectedRef(undefined)).toBeUndefined();
  });

  it.each([
    ["empty", ""],
    ["only spaces", "  "],
    ["a branch name", "main"],
    ["a tag name", "v1.0.0"],
    ["a ref without refs/", "heads/main"],
    ["refs/ alone", "refs/"],
    ["a space", "refs/heads/my branch"],
    ["two dots", "refs/heads/a..b"],
    ["an empty segment", "refs/heads//main"],
    ["a trailing slash", "refs/heads/main/"],
    ["three stars", "refs/tags/***"],
    ["a colon", "refs/heads/main:refs/heads/other"],
    ["a question mark", "refs/heads/ma?n"],
    ["a bracket", "refs/heads/[a-z]"],
    ["a backslash", "refs\\heads\\main"],
    ["a tilde", "refs/heads/main~1"],
    ["a caret", "refs/heads/main^"],
    ["a second line", "refs/heads/main\nrefs/heads/other"],
    ["a control character", "refs/heads/ma\u0007in"],
    ["more than 255 characters", `refs/heads/${"a".repeat(250)}`],
  ])("refuses %s", (_, value) => {
    expect(() => parseExpectedRef(value)).toThrow(ToolError);
    expect(() => parseExpectedRef(value)).toThrow(
      /^--ref must be a full ref or a pattern for one, such as refs\/heads\/main or refs\/tags\/v\*, got "/,
    );
  });

  it("names the input it was given under", () => {
    expect(() => parseExpectedRef("main", 'Input "ref"')).toThrow(
      'Input "ref" must be a full ref or a pattern for one, such as refs/heads/main or refs/tags/v*, got "main"',
    );
  });
});

describe("refMatches", () => {
  it.each([
    ["refs/heads/main", "refs/heads/main", true],
    ["refs/heads/main", "refs/heads/main2", false],
    ["refs/heads/main", "refs/heads/mai", false],
    ["refs/heads/main", "xrefs/heads/main", false],
    ["refs/heads/main", "refs/heads/Main", false],
    ["refs/tags/v*", "refs/tags/v1.2.3", true],
    ["refs/tags/v*", "refs/tags/v", true],
    ["refs/tags/v*", "refs/tags/1.2.3", false],
    ["refs/tags/v*", "refs/tags/v1/evil", false],
    ["refs/tags/v*", "refs/heads/v1", false],
    ["refs/heads/*", "refs/heads/main", true],
    ["refs/heads/*", "refs/heads/release/1.x", false],
    ["refs/heads/**", "refs/heads/release/1.x", true],
    ["refs/heads/**", "refs/tags/v1", false],
    ["refs/heads/release/*", "refs/heads/release/1.x", true],
    ["refs/heads/release/*", "refs/heads/release/", true],
    ["refs/heads/release/*", "refs/heads/release", false],
    ["refs/heads/*/hotfix", "refs/heads/1.x/hotfix", true],
    ["refs/heads/*/hotfix", "refs/heads/1.x/y/hotfix", false],
    ["refs/heads/**/hotfix", "refs/heads/1.x/y/hotfix", true],
    ["refs/*/v*-rc.*", "refs/tags/v1.0.0-rc.1", true],
    ["refs/*/v*-rc.*", "refs/tags/v1.0.0", false],
    ["refs/**", "refs/pull/7/merge", true],
    ["refs/tags/v*", "", false],
  ])("%j against %j is %j", (pattern, ref, expected) => {
    expect(refMatches(pattern, ref)).toBe(expected);
  });

  it("treats every other character literally, including ones a regular expression gives meaning", () => {
    expect(refMatches("refs/tags/v1.0.0", "refs/tags/v1x0y0")).toBe(false);
    expect(refMatches("refs/heads/a+b", "refs/heads/aab")).toBe(false);
    expect(refMatches("refs/heads/a+b", "refs/heads/a+b")).toBe(true);
    expect(refMatches("refs/heads/(x)|main", "refs/heads/main")).toBe(false);
    expect(refMatches("refs/heads/$", "refs/heads/")).toBe(false);
  });

  it("stays fast on a pattern and a ref built to make a backtracking matcher crawl", () => {
    const pattern = `refs/${"*a".repeat(120)}b`;
    const ref = `refs/${"a".repeat(4000)}`;
    const started = performance.now();
    expect(refMatches(pattern, ref)).toBe(false);
    expect(refMatches(`refs/${"**a".repeat(80)}`, `refs/${"a/".repeat(2000)}a`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});
