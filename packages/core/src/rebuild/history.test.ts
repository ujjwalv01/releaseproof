import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  HISTORY_JS,
  MAX_HISTORY_BRANCHES,
  MAX_HISTORY_TAGS,
  parseHistory,
  RELEASE_BRANCH_RE,
} from "./history.js";

const commit = "7d2900eca1c22b3f87c13987c8d4b7c9a29b733a";

describe("parseHistory", () => {
  it("reads a complete answer", () => {
    const printed = {
      defaultBranch: "main",
      onDefaultBranch: true,
      tags: ["v1.0.0", "@scope/pkg@1.0.0"],
      branches: [],
      problems: [],
    };
    expect(parseHistory(JSON.stringify(printed), commit)).toEqual({ commit, ...printed });
  });

  it.each(["", "not json", "null", "[]", "5", '{"onDefaultBranch":tr'])(
    "answers no question when the stage printed %j",
    (stdout) => {
      const history = parseHistory(stdout, commit);
      expect(history.onDefaultBranch).toBeUndefined();
      expect(history.tags).toEqual([]);
      expect(history.problems).toEqual(["refs-unreadable", "default-branch-unreadable"]);
    },
  );

  it.each([undefined, null, "true", 1, {}])(
    "never reads onDefaultBranch %j as an answer",
    (onDefaultBranch) => {
      const history = parseHistory(JSON.stringify({ onDefaultBranch, tags: [] }), commit);
      expect(history).not.toHaveProperty("onDefaultBranch");
      expect(history.problems).toEqual(["default-branch-unreadable"]);
    },
  );

  it("drops names git would not allow, and problems it does not know", () => {
    const history = parseHistory(
      JSON.stringify({
        defaultBranch: "main\nVerdict: MATCHES SOURCE",
        onDefaultBranch: false,
        tags: ["v1", "a b", "a..b", "x\u001b[31m", "y\u202e", "", 5, null, "z".repeat(256)],
        branches: ["release/1", "bad~1", ["nested"]],
        problems: ["branches-unreadable", "<script>", 7],
      }),
      commit,
    );
    expect(history).toEqual({
      commit,
      onDefaultBranch: false,
      tags: ["v1"],
      branches: ["release/1"],
      problems: ["branches-unreadable"],
    });
  });

  it("reads no more names than the script may print", () => {
    const many = Array.from({ length: 2_000 }, (_, i) => `n${i}`);
    const history = parseHistory(
      JSON.stringify({ onDefaultBranch: false, tags: many, branches: many, incomplete: true }),
      commit,
    );
    expect(history.tags).toHaveLength(MAX_HISTORY_TAGS);
    expect(history.branches).toHaveLength(MAX_HISTORY_BRANCHES);
    expect(history.incomplete).toBe(true);
  });
});

describe("RELEASE_BRANCH_RE", () => {
  it.each([
    "release/v6",
    "releases/19.0.x",
    "release-1.66",
    "releases-2",
    "maintenance/1.x",
    "support/2.0",
    "v7.x",
    "1.x",
    "15-stable",
    "v15",
    "4.2.x",
    "next",
    "next-15",
    "next-major",
    "latest-release",
    "canary",
    "master",
  ])("accepts %s", (name) => expect(RELEASE_BRANCH_RE.test(name)).toBe(true));

  it.each([
    "fix-readme",
    "release",
    "release/",
    "changeset-release/main",
    "my-release/1.0",
    "feature/v1.x",
    "v1.x-hotfix",
    "dependabot/npm_and_yarn/next",
    "nextgen",
    "",
  ])("does not accept %j", (name) => expect(RELEASE_BRANCH_RE.test(name)).toBe(false));
});

describe("HISTORY_JS run against a real git repository", () => {
  let dir: string;
  let remote: string;
  const at: Record<string, string> = {};

  const git = (...args: string[]) =>
    execFileSync("git", ["-C", remote, ...args], { stdio: ["ignore", "pipe", "pipe"] })
      .toString()
      .trim();
  const write = (message: string) => {
    const identity = ["-c", "user.name=test", "-c", "user.email=test", "-c", "gpg.format=openpgp"];
    git(...identity, "commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const ask = (sha: string, builtFrom = "", repository = remote) => {
    const stdout = execFileSync(process.execPath, ["-e", HISTORY_JS], {
      cwd: dir,
      env: {
        ...process.env,
        RP_COMMIT: sha,
        RP_REPOSITORY: pathToFileURL(repository).href.replace(/\.git$/, ""),
        RP_REF: builtFrom,
      },
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseHistory(stdout.toString("utf8"), sha);
  };

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "releaseproof-history-"));
    remote = path.join(dir, "remote.git");
    execFileSync("git", ["init", "-q", "-b", "main", remote]);
    git("config", "uploadpack.allowFilter", "true");
    at.first = write("first");
    git("tag", "v1.0.0");
    at.untagged = write("untagged");
    at.annotated = write("annotated");
    git("-c", "user.name=t", "-c", "user.email=t", "tag", "--no-sign", "-a", "v1.1.0", "-m", "x");
    git("tag", "pkg@1.1.0");
    git("switch", "-q", "-c", "release/v0", at.first);
    at.backport = write("backport");
    git("switch", "-q", "-c", "throwaway", at.first);
    at.throwaway = write("throwaway");
    git("switch", "-q", "-c", "gone", at.first);
    at.gone = write("pushed, released and deleted");
    at.tagged = write("tagged off the default branch");
    git("tag", "v0.9.0");
    git("switch", "-q", "main");
    git("branch", "-q", "-D", "gone");
  }, 60_000);

  afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  it("finds a commit on the default branch, with its tags", () => {
    expect(ask(at.first as string)).toEqual({
      commit: at.first,
      defaultBranch: "main",
      onDefaultBranch: true,
      tags: ["v1.0.0"],
      branches: [],
      problems: [],
    });
    expect(ask(at.untagged as string)).toMatchObject({ onDefaultBranch: true, tags: [] });
    // An annotated tag is its own object; the commit it points at is what counts.
    expect(ask(at.annotated as string).tags).toEqual(["pkg@1.1.0", "v1.1.0"]);
  }, 60_000);

  it("finds a backport on a release branch and a tag outside the default branch", () => {
    expect(ask(at.backport as string)).toMatchObject({
      onDefaultBranch: false,
      tags: [],
      branches: ["release/v0"],
      problems: [],
    });
    expect(ask(at.tagged as string)).toMatchObject({
      onDefaultBranch: false,
      tags: ["v0.9.0"],
      branches: [],
    });
  }, 60_000);

  it("finds a commit from a deleted branch nowhere", () => {
    expect(ask(at.gone as string)).toMatchObject({
      onDefaultBranch: false,
      tags: [],
      branches: [],
      problems: [],
    });
  }, 60_000);

  it("looks at another branch only when the release was built from it", () => {
    const sha = at.throwaway as string;
    expect(ask(sha)).toMatchObject({ onDefaultBranch: false, branches: [] });
    expect(ask(sha, "refs/heads/throwaway")).toMatchObject({
      onDefaultBranch: false,
      branches: ["throwaway"],
    });
    // A ref that is not a branch of the remote is never passed on to git.
    expect(ask(sha, "refs/heads/--upload-pack=x")).toMatchObject({ branches: [], problems: [] });
  }, 60_000);

  it("answers nothing, and does not fail, when the repository cannot be read", () => {
    const history = ask(at.first as string, "", path.join(dir, "missing.git"));
    expect(history).toEqual({
      commit: at.first,
      tags: [],
      branches: [],
      problems: ["refs-unreadable", "default-branch-unreadable"],
    });
  }, 60_000);
});
