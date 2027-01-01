import { describe, expect, it } from "vitest";
import { ruleContext, verifiedProvenance } from "../../test/context.js";
import type { TarballContents } from "../diff/tarball.js";
import type { SourceHistory } from "../rebuild/history.js";
import { historyRules } from "./history.js";
import type { RuleContext } from "./types.js";

const empty: TarballContents = { entries: new Map(), problems: [] } as unknown as TarballContents;

function history(overrides: Partial<SourceHistory> = {}): SourceHistory {
  return {
    commit: "a".repeat(40),
    defaultBranch: "main",
    onDefaultBranch: true,
    tags: ["v1.0.0"],
    branches: [],
    problems: [],
    ...overrides,
  };
}

function run(overrides: Partial<SourceHistory>, context: Partial<RuleContext> = {}) {
  return historyRules(
    ruleContext(empty, undefined, {
      provenance: verifiedProvenance(),
      history: history(overrides),
      ...context,
    }),
  ).map(({ id, severity, detail }) => ({ id, severity, detail }));
}

const OFF = { onDefaultBranch: false, tags: [] };
const off = "source-commit-not-on-default-branch";

describe("historyRules", () => {
  it("says nothing when no commit was cloned, or when it is merged and tagged", () => {
    expect(historyRules(ruleContext(empty, undefined))).toEqual([]);
    expect(run({})).toEqual([]);
  });

  it.each(["v1.0.0", "1.0.0", "@releaseproof/fixture@1.0.0", "fixture-v1.0.0", "fixture/1.0.0"])(
    "accepts %s as the tag for 1.0.0",
    (tag) => expect(run({ tags: ["other", tag] })).toEqual([]),
  );

  it.each([[[]], [["v1.0.1"]], [["v11.0.0"]], [["v1.0.0-rc.1"]], [["2.1.0.0"]]])(
    "reports a merged commit with the tags %j as low",
    (tags) => {
      expect(run({ tags })).toMatchObject([{ id: "source-tag-missing", severity: "low" }]);
    },
  );

  it("does not miss a tag it could not know about, or one that comes later", () => {
    expect(run({ tags: [], problems: ["refs-unreadable"] })).toEqual([]);
    expect(run({ tags: ["a@1"], incomplete: true })).toEqual([]);
    expect(run({ tags: [] }, { origin: "staged" })).toEqual([]);
    expect(run({ tags: [] }, { origin: "local" })).toEqual([]);
  });

  it("reports a commit that is nowhere in the project's history as high", () => {
    expect(run(OFF)).toMatchObject([{ id: off, severity: "high" }]);
    expect(run(OFF, { origin: "staged" })).toMatchObject([{ id: off, severity: "high" }]);
  });

  it("names the branch a release was built from when it is not a release branch", () => {
    const [finding] = run({ ...OFF, branches: ["throwaway"] });
    expect(finding).toMatchObject({ id: off, severity: "high" });
    expect(finding?.detail).toContain("It is on the branch throwaway");
  });

  it("is only info for a tag, a release branch, the branch given with --ref, or a local file", () => {
    const info = [{ id: off, severity: "info" }];
    expect(run({ onDefaultBranch: false, tags: ["v1.0.0"] })).toMatchObject(info);
    expect(run({ ...OFF, branches: ["release/v1"] })).toMatchObject(info);
    expect(
      run({ ...OFF, branches: ["ship"] }, { expectations: { ref: "refs/heads/ship" } }),
    ).toMatchObject(info);
    expect(run(OFF, { origin: "local" })).toMatchObject(info);
    // --ref is about a ref; the branch must still have the commit.
    expect(run(OFF, { expectations: { ref: "refs/heads/ship" } })).toMatchObject([
      { severity: "high" },
    ]);
  });

  it.each([
    ["refs-unreadable", "tags and other branches could not be read"],
    ["branches-unreadable", "release branches could not be read"],
  ] as const)("only notes that nobody knows when GitHub did not answer (%s)", (problem, text) => {
    for (const origin of ["published", "staged", "local"] as const) {
      const findings = run({ ...OFF, problems: [problem] }, { origin });
      expect(findings).toMatchObject([{ id: "rebuild-note", severity: "info" }]);
      expect(findings[0]?.detail).toContain("is not in the history of main");
      expect(findings[0]?.detail).toContain(text);
    }
  });

  it("still goes by a tag that was read when the branches were not", () => {
    expect(
      run({ onDefaultBranch: false, tags: ["v1.0.0"], problems: ["branches-unreadable"] }),
    ).toMatchObject([{ id: off, severity: "info" }]);
  });

  it("stays high when there are more branches than were looked at", () => {
    const [finding] = run({ ...OFF, incomplete: true });
    expect(finding).toMatchObject({ id: off, severity: "high" });
    expect(finding?.detail).toContain("more branches than were looked at");
  });

  it("turns an unanswered question into a note, never into silence", () => {
    const note = [{ id: "rebuild-note", severity: "info" }];
    const unknown = {
      onDefaultBranch: undefined,
      problems: ["default-branch-unreadable" as const],
    };
    expect(run({ ...unknown, tags: [] })).toMatchObject(note);
    const [tagged] = run({ ...unknown, tags: ["v1.0.0"] });
    expect(tagged).toMatchObject(note[0] as object);
    expect(tagged?.detail).toContain("The tag v1.0.0 points at it");
  });

  it("keeps a commit with many tags to one line", () => {
    const tags = Array.from({ length: 40 }, (_, i) => `pkg-${i}@2.0.0`);
    expect(run({ tags })[0]?.detail).toContain("pkg-0@2.0.0, pkg-1@2.0.0, pkg-2@2.0.0 and 37 more");
  });
});
