import { describe, expect, it } from "vitest";
import { FIXTURE_REPOSITORY, fixtureContext, verifiedProvenance } from "../../test/context.js";
import type { VerifiedSource } from "../provenance/types.js";
import { provenanceRules } from "./provenance.js";

function source(overrides: Partial<VerifiedSource>): VerifiedSource {
  const base = verifiedProvenance().source;
  if (!base) {
    throw new Error("fixture provenance has no source");
  }
  return { ...base, ...overrides };
}

describe("provenanceRules", () => {
  it("has nothing to say about a clean verified provenance", async () => {
    expect(provenanceRules(await fixtureContext("clean"))).toEqual([]);
  });

  it("treats invalid provenance as critical and missing/unsupported as medium", async () => {
    const invalid = provenanceRules(
      await fixtureContext("clean", "clean", {
        provenance: verifiedProvenance({
          status: "invalid",
          problems: ["DSSE payload hash mismatch"],
          source: undefined,
        }),
      }),
    );
    expect(invalid.map((f) => `${f.severity}:${f.id}`)).toEqual(["critical:provenance-invalid"]);
    expect(invalid[0]?.detail).toContain("DSSE payload hash mismatch");

    const missing = provenanceRules(
      await fixtureContext("clean", null, {
        origin: "staged",
        provenance: verifiedProvenance({
          status: "missing",
          problems: ["no attestations"],
          source: undefined,
        }),
      }),
    );
    expect(missing[0]).toMatchObject({ id: "provenance-missing", severity: "medium" });
    expect(missing[0]?.detail).toContain("Staged versions");

    const unsupported = provenanceRules(
      await fixtureContext("clean", null, {
        provenance: verifiedProvenance({
          status: "unsupported",
          problems: ["builder gitlab"],
          source: undefined,
        }),
      }),
    );
    expect(unsupported[0]).toMatchObject({ id: "provenance-unsupported", severity: "medium" });
  });

  it("treats a forged claim (certificate vs predicate mismatch) as critical", async () => {
    const findings = provenanceRules(
      await fixtureContext("clean", "clean", {
        provenance: verifiedProvenance({
          mismatches: [{ field: "commit", certificate: "a".repeat(40), predicate: "0".repeat(40) }],
        }),
      }),
    );
    expect(findings.map((f) => `${f.severity}:${f.id}`)).toEqual([
      "critical:provenance-claim-mismatch",
    ]);
    expect(findings[0]?.detail).toContain("commit (certificate aaaa");
  });

  it("flags the wrong repository against the user's expectation and against package.json", async () => {
    const expectation = provenanceRules(
      await fixtureContext("clean", "clean", {
        expectations: { repository: "https://github.com/other/repo" },
      }),
    );
    expect(expectation.map((f) => `${f.severity}:${f.id}`)).toEqual([
      "critical:provenance-repository-unexpected",
    ]);

    const manifest = provenanceRules(
      await fixtureContext("clean", "clean", {
        manifestRepository: "git+https://github.com/other/repo.git",
      }),
    );
    expect(manifest.map((f) => `${f.severity}:${f.id}`)).toEqual([
      "high:provenance-repository-differs-from-manifest",
    ]);

    // Same repository written differently is fine.
    const same = provenanceRules(
      await fixtureContext("clean", "clean", {
        manifestRepository: "github:UjjwalV01/ReleaseProof",
        expectations: { repository: `${FIXTURE_REPOSITORY}.git` },
      }),
    );
    expect(same).toEqual([]);
  });

  describe("with --workflow and --ref (#241)", () => {
    const ids = (findings: ReturnType<typeof provenanceRules>) =>
      findings.map((finding) => `${finding.severity}:${finding.id}`);

    it("says nothing when the certified workflow and ref are the expected ones", async () => {
      const findings = provenanceRules(
        await fixtureContext("clean", "clean", {
          expectations: { workflow: ".github/workflows/release.yml", ref: "refs/tags/v*" },
        }),
      );
      expect(findings).toEqual([]);
    });

    it("treats another workflow as critical and names both paths", async () => {
      const findings = provenanceRules(
        await fixtureContext("clean", "clean", {
          provenance: verifiedProvenance({
            source: source({ workflowPath: ".github/workflows/sneaky.yml" }),
          }),
          expectations: { workflow: ".github/workflows/release.yml" },
        }),
      );
      expect(ids(findings)).toEqual(["critical:provenance-workflow-unexpected"]);
      expect(findings[0]?.title).toBe(
        "built by .github/workflows/sneaky.yml, not the workflow you expected",
      );
      expect(findings[0]?.detail).toContain("You expected .github/workflows/release.yml.");
      expect(findings[0]?.evidence).toEqual({
        certified: ".github/workflows/sneaky.yml",
        expected: ".github/workflows/release.yml",
      });
    });

    it("compares the path exactly: another case or another extension is another workflow", async () => {
      for (const workflowPath of [
        ".github/workflows/Release.yml",
        ".github/workflows/release.yaml",
        ".github/workflows/release.yml.bak",
      ]) {
        const findings = provenanceRules(
          await fixtureContext("clean", "clean", {
            provenance: verifiedProvenance({ source: source({ workflowPath }) }),
            expectations: { workflow: ".github/workflows/release.yml" },
          }),
        );
        expect(ids(findings), workflowPath).toEqual(["critical:provenance-workflow-unexpected"]);
      }
    });

    it("goes by the certificate, not by what the build job claims", async () => {
      const base = verifiedProvenance();
      const findings = provenanceRules(
        await fixtureContext("clean", "clean", {
          provenance: verifiedProvenance({
            source: source({ workflowPath: ".github/workflows/sneaky.yml" }),
            predicate: {
              buildType: "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
              repository: FIXTURE_REPOSITORY,
              workflowPath: ".github/workflows/release.yml",
              workflowRef: "refs/tags/v1.0.0",
              sourceUri: `git+${FIXTURE_REPOSITORY}@refs/tags/v1.0.0`,
              commit: base.source?.commit ?? "",
              builderId: "https://github.com/actions/runner/github-hosted",
            },
          }),
          expectations: { workflow: ".github/workflows/release.yml" },
        }),
      );
      expect(ids(findings)).toEqual(["critical:provenance-workflow-unexpected"]);
    });

    it("treats a certificate that names no workflow as another workflow", async () => {
      const findings = provenanceRules(
        await fixtureContext("clean", "clean", {
          provenance: verifiedProvenance({ source: source({ workflowPath: undefined }) }),
          expectations: { workflow: ".github/workflows/release.yml" },
        }),
      );
      expect(ids(findings)).toEqual(["critical:provenance-workflow-unexpected"]);
      expect(findings[0]?.title).toContain("a workflow the certificate does not name");
    });

    it("treats a ref that does not match as high and names both", async () => {
      const findings = provenanceRules(
        await fixtureContext("clean", "clean", {
          provenance: verifiedProvenance({ source: source({ ref: "refs/heads/sneaky" }) }),
          expectations: { ref: "refs/tags/v*" },
        }),
      );
      expect(ids(findings)).toEqual(["high:provenance-ref-unexpected"]);
      expect(findings[0]?.title).toBe("built from ref refs/heads/sneaky, not the ref you expected");
      expect(findings[0]?.detail).toContain("You expected a ref matching refs/tags/v*.");
      expect(findings[0]?.evidence).toEqual({
        certified: "refs/heads/sneaky",
        expected: "refs/tags/v*",
      });
    });

    it("reports both when both are off", async () => {
      const findings = provenanceRules(
        await fixtureContext("clean", "clean", {
          provenance: verifiedProvenance({
            source: source({ workflowPath: ".github/workflows/sneaky.yml", ref: "refs/heads/x" }),
          }),
          expectations: { workflow: ".github/workflows/release.yml", ref: "refs/heads/main" },
        }),
      );
      expect(ids(findings).sort()).toEqual([
        "critical:provenance-workflow-unexpected",
        "high:provenance-ref-unexpected",
      ]);
    });

    it.each(["missing", "invalid", "unsupported"] as const)(
      "notes that neither could be checked when provenance is %s, and never passes them",
      async (status) => {
        const findings = provenanceRules(
          await fixtureContext("clean", null, {
            provenance: verifiedProvenance({
              status,
              problems: ["a reason"],
              // Even a source that agrees must not count when the provenance did not verify.
              source: status === "invalid" ? verifiedProvenance().source : undefined,
            }),
            expectations: { workflow: ".github/workflows/release.yml", ref: "refs/tags/v*" },
          }),
        );
        const notes = findings.filter((finding) => finding.id === "provenance-note");
        expect(notes.map((note) => `${note.severity}:${note.title}`)).toEqual([
          `info:--workflow .github/workflows/release.yml could not be checked: provenance is ${status}`,
          `info:--ref refs/tags/v* could not be checked: provenance is ${status}`,
        ]);
        expect(ids(findings)).not.toContain("critical:provenance-workflow-unexpected");
        expect(ids(findings)).not.toContain("high:provenance-ref-unexpected");
      },
    );

    it("changes nothing for anyone who gives neither option", async () => {
      for (const provenance of [
        verifiedProvenance({ source: source({ workflowPath: ".github/workflows/sneaky.yml" }) }),
        verifiedProvenance({ status: "missing", problems: ["none"], source: undefined }),
      ]) {
        const findings = provenanceRules(await fixtureContext("clean", null, { provenance }));
        expect(findings.map((finding) => finding.id)).not.toContain(
          "provenance-workflow-unexpected",
        );
        expect(findings.map((finding) => finding.id)).not.toContain("provenance-ref-unexpected");
        expect(findings.filter((finding) => /could not be checked/.test(finding.title))).toEqual(
          [],
        );
      }
    });
  });

  it("flags pull-request style triggers and non-branch/tag refs as high", async () => {
    const trigger = provenanceRules(
      await fixtureContext("clean", "clean", {
        provenance: verifiedProvenance({ source: source({ trigger: "pull_request_target" }) }),
      }),
    );
    expect(trigger.map((f) => `${f.severity}:${f.id}`)).toEqual([
      "high:provenance-trigger-unusual",
    ]);

    const ref = provenanceRules(
      await fixtureContext("clean", "clean", {
        provenance: verifiedProvenance({ source: source({ ref: "refs/pull/42/merge" }) }),
      }),
    );
    expect(ref.map((f) => `${f.severity}:${f.id}`)).toEqual(["high:provenance-ref-unusual"]);

    for (const trigger of ["push", "release", "workflow_dispatch"]) {
      expect(
        provenanceRules(
          await fixtureContext("clean", "clean", {
            provenance: verifiedProvenance({ source: source({ trigger }) }),
          }),
        ),
      ).toEqual([]);
    }
  });

  it("notes self-hosted runners, outside signers and publish attestation problems", async () => {
    const findings = provenanceRules(
      await fixtureContext("clean", "clean", {
        provenance: verifiedProvenance({
          source: source({ runnerEnvironment: "self-hosted" }),
          signerOutsideRepository:
            "https://github.com/shared/workflows/.github/workflows/release.yml@refs/heads/main",
          publishAttestation: { status: "invalid", problem: "key not found" },
          warnings: ["ignored attestation with unknown predicate type x"],
        }),
      }),
    );
    expect(findings.map((f) => `${f.severity}:${f.id}`)).toEqual([
      "low:provenance-runner-self-hosted",
      "medium:provenance-signer-outside-repository",
      "high:publish-attestation-invalid",
      "info:provenance-note",
    ]);
  });

  it("expects no publish attestation on a staged version, which gets one on approval", async () => {
    const provenance = verifiedProvenance({
      publishAttestation: { status: "missing" },
      attestationSource: "rekor",
    });
    const published = provenanceRules(await fixtureContext("clean", "clean", { provenance }));
    expect(published.map((f) => `${f.severity}:${f.id}`)).toEqual([
      "low:publish-attestation-missing",
    ]);
    const staged = provenanceRules(
      await fixtureContext("clean", "clean", { provenance, origin: "staged" }),
    );
    expect(staged).toEqual([]);
    const local = provenanceRules(
      await fixtureContext("clean", "clean", { provenance, origin: "local" }),
    );
    expect(local).toEqual([]);
  });

  it("reports missing provenance of a local tarball as a note, since it cannot exist before publishing", async () => {
    const provenance = verifiedProvenance({
      status: "missing",
      problems: ["a local tarball has no provenance"],
      source: undefined,
      publishAttestation: { status: "missing" },
    });
    const local = provenanceRules(
      await fixtureContext("clean", "clean", { provenance, origin: "local" }),
    );
    expect(local).toEqual([
      {
        id: "provenance-missing",
        severity: "info",
        title: "no provenance",
        detail:
          "A tarball on disk has no provenance: it is created when the package is published. Nothing certifies which commit this file was built from, so the source is the one you named.",
      },
    ]);
    // The same status for a version that a registry serves stays something to look at.
    for (const origin of ["published", "staged"] as const) {
      const findings = provenanceRules(
        await fixtureContext("clean", "clean", { provenance, origin }),
      );
      expect(findings.map((f) => `${f.severity}:${f.id}`)).toEqual(["medium:provenance-missing"]);
    }
  });
});
