import { beforeAll, describe, expect, it } from "vitest";
import { FIXTURE_REPOSITORY, fixtureContext, verifiedProvenance } from "../../test/context.js";
import type { ProvenanceResult, VerifiedSource } from "../provenance/types.js";
import { continuityRules } from "./continuity.js";
import type { PreviousRelease, RuleContext } from "./types.js";

let base: RuleContext;
beforeAll(async () => {
  base = await fixtureContext("clean");
});

const source = verifiedProvenance().source as VerifiedSource;

function previous(overrides: Partial<VerifiedSource> = {}): PreviousRelease {
  return {
    status: "found",
    version: "0.9.0",
    provenance: "verified",
    source: { ...source, commit: "c".repeat(40), ref: "refs/tags/v0.9.0", ...overrides },
  };
}

function current(overrides: Partial<VerifiedSource> = {}): ProvenanceResult {
  return verifiedProvenance({ source: { ...source, ...overrides } });
}

const missing = verifiedProvenance({
  status: "missing",
  problems: ["the registry has no attestations for this version"],
  source: undefined,
});

function run(overrides: Partial<RuleContext>) {
  return continuityRules({ ...base, ...overrides });
}

const ids = (overrides: Partial<RuleContext>) =>
  run(overrides).map((finding) => `${finding.severity}:${finding.id}`);

describe("continuityRules", () => {
  it("is silent when the same workflow of the same repository built both releases", () => {
    expect(run({ previous: previous() })).toEqual([]);
  });

  it("is silent when the previous release was not looked at", () => {
    expect(run({ previous: undefined, provenance: missing })).toEqual([]);
  });

  it("reports provenance that the previous release had and this one lacks", () => {
    const [finding, ...rest] = run({ previous: previous(), provenance: missing });
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({ id: "provenance-dropped", severity: "high" });
    expect(finding?.title).toContain("0.9.0");
    expect(finding?.detail).toContain(FIXTURE_REPOSITORY);
    expect(finding?.detail).toContain(".github/workflows/release.yml");
  });

  it("counts provenance it cannot interpret as dropped", () => {
    const provenance = { ...missing, status: "unsupported" as const };
    expect(ids({ previous: previous(), provenance })).toEqual(["high:provenance-dropped"]);
  });

  it("leaves invalid provenance to its own critical rule", () => {
    const provenance = { ...missing, status: "invalid" as const };
    expect(run({ previous: previous(), provenance })).toEqual([]);
  });

  it("only notes a staged version whose provenance nobody could see", () => {
    const staged = { previous: previous(), provenance: missing, origin: "staged" as const };
    expect(ids({ ...staged, provenanceHidden: true })).toEqual(["info:previous-release-note"]);
    // Rekor answered and had nothing: that is the stolen-token case, not "unknown".
    expect(ids({ ...staged, provenanceHidden: false })).toEqual(["high:provenance-dropped"]);
  });

  it("reports another source repository as critical, and nothing else about it", () => {
    const fork = current({
      repository: "https://github.com/someone/releaseproof",
      workflowPath: ".github/workflows/evil.yml",
      trigger: "workflow_dispatch",
    });
    const findings = run({ previous: previous(), provenance: fork });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      id: "provenance-repository-changed",
      severity: "critical",
      evidence: {
        previousRepository: FIXTURE_REPOSITORY,
        repository: "https://github.com/someone/releaseproof",
      },
    });
  });

  it("lowers it to medium when --repo names the new repository, never when the policy does", () => {
    const moved = current({ repository: "https://github.com/acme/monorepo" });
    const repository = "https://github.com/Acme/monorepo.git";
    const changed = { previous: previous(), provenance: moved };
    expect(ids({ ...changed, expectations: { repository } })).toEqual([
      "medium:provenance-repository-changed",
    ]);
    expect(ids({ ...changed, expectations: { repository, repositoryFrom: "policy" } })).toEqual([
      "critical:provenance-repository-changed",
    ]);
    expect(ids({ ...changed, expectations: { repository: FIXTURE_REPOSITORY } })).toEqual([
      "critical:provenance-repository-changed",
    ]);
  });

  it("goes by GitHub's repository id: a rename is a note", () => {
    const renamed = current({
      repository: "https://github.com/new-owner/releaseproof",
      repositoryId: "42",
    });
    const findings = run({ previous: previous({ repositoryId: "42" }), provenance: renamed });
    expect(findings.map((f) => `${f.severity}:${f.id}`)).toEqual(["info:previous-release-note"]);
    expect(findings[0]?.title).toContain("renamed");
  });

  it("and a repository created again under the same name is critical, also with --repo", () => {
    const provenance = current({ repositoryId: "43" });
    const findings = run({
      previous: previous({ repositoryId: "42" }),
      provenance,
      expectations: { repository: FIXTURE_REPOSITORY },
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      id: "provenance-repository-changed",
      severity: "critical",
      evidence: { previousRepositoryId: "42", repositoryId: "43" },
    });
    expect(findings[0]?.detail).toContain("created again");
  });

  it("ignores case differences in the repository URL", () => {
    const provenance = current({
      repository: FIXTURE_REPOSITORY.toUpperCase().replace("HTTPS", "https"),
    });
    expect(run({ previous: previous(), provenance })).toEqual([]);
  });

  it("reports another workflow and another trigger as medium", () => {
    const provenance = current({
      workflowPath: ".github/workflows/sneaky.yml",
      trigger: "workflow_dispatch",
    });
    expect(ids({ previous: previous(), provenance })).toEqual([
      "medium:provenance-workflow-changed",
      "medium:provenance-trigger-changed",
    ]);
  });

  it("does not compare what a certificate does not say", () => {
    const provenance = current({ workflowPath: undefined, trigger: undefined });
    expect(run({ previous: previous(), provenance })).toEqual([]);
  });

  it.each([
    ["a first release", { status: "first-release" }, "first release"],
    [
      "a previous release that could not be read",
      { status: "unavailable", problem: "Registry returned HTTP 503" },
      "HTTP 503",
    ],
    [
      "a previous release without provenance",
      { status: "found", version: "0.9.0", provenance: "missing", problem: "none there" },
      "0.9.0 is missing (none there)",
    ],
    [
      "a previous release whose provenance does not verify",
      { status: "found", version: "0.9.0", provenance: "invalid", problem: "bad signature" },
      "0.9.0 is invalid (bad signature)",
    ],
  ] as Array<[string, PreviousRelease, string]>)(
    "says that nothing was compared for %s, with and without provenance now",
    (_, release, text) => {
      for (const provenance of [verifiedProvenance(), missing]) {
        const findings = run({ previous: release, provenance });
        expect(findings.map((f) => `${f.severity}:${f.id}`)).toEqual([
          "info:previous-release-note",
        ]);
        expect(findings[0]?.detail).toContain(text);
      }
    },
  );
});
