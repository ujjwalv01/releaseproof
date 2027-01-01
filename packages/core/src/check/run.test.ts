import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FIXTURE_REPOSITORY, verifiedProvenance } from "../../test/context.js";
import { packFixture, rawTar } from "../../test/tarballs.js";
import { readTarball } from "../diff/tarball.js";
import { AbortedError, ToolError } from "../errors.js";
import { computeDigests } from "../fetch/digests.js";
import type { ReleaseArtifact } from "../fetch/types.js";
import type { ProvenanceResult } from "../provenance/types.js";
import { planBuild } from "../rebuild/plan.js";
import type { RebuildResult } from "../rebuild/run.js";
import { type CheckDeps, chooseSource, runCheck } from "./run.js";

async function artifactFor(fixture: string): Promise<ReleaseArtifact> {
  const tarball = await packFixture(fixture);
  return {
    origin: { kind: "published", registry: "https://registry.npmjs.org/" },
    name: "@releaseproof/fixture",
    version: "1.0.0",
    purl: "pkg:npm/%40releaseproof/fixture@1.0.0",
    tarball,
    digests: computeDigests(tarball),
    dist: {},
    hints: { repository: `git+${FIXTURE_REPOSITORY}.git` },
    attestations: null,
  };
}

function depsFor(input: {
  release: string;
  rebuilt?: string | undefined;
  provenance?: ProvenanceResult | undefined;
  rebuild?: Partial<RebuildResult> | undefined;
}): CheckDeps & { calls: { rebuild: unknown[] } } {
  const calls = { rebuild: [] as unknown[] };
  return {
    calls,
    fetchPublished: async () => artifactFor(input.release),
    fetchStaged: async (stageId) => ({
      ...(await artifactFor(input.release)),
      origin: {
        kind: "staged",
        registry: "https://registry.npmjs.org/",
        stageId,
        item: { id: stageId, packageName: "@releaseproof/fixture", version: "1.0.0" },
      },
    }),
    fetchLocal: async (filePath) => ({
      ...(await artifactFor(input.release)),
      origin: { kind: "local", file: path.basename(filePath) },
      dist: null,
    }),
    fetchPreviousRelease: async () => ({
      version: "0.9.0",
      purl: "pkg:npm/%40releaseproof/fixture@0.9.0",
      sha512Hex: "0".repeat(128),
      attestations: null,
    }),
    fetchRegistryKeys: async () => [],
    verifyProvenance: async () => input.provenance ?? verifiedProvenance(),
    findRekorProvenance: async () => ({
      provenance: undefined,
      notes: ["the Rekor transparency log has no provenance for this tarball"],
    }),
    rebuildPackage: async (source, target, options) => {
      calls.rebuild.push({ source, target, options });
      const tarball = await packFixture(input.rebuilt ?? "clean");
      return {
        status: "ok",
        source,
        stages: [],
        volume: "v",
        tarball,
        image: "node:22-bookworm",
        toolVersion: "npm 10.9.9",
        ...input.rebuild,
      };
    },
  };
}

const missing = verifiedProvenance({
  status: "missing",
  problems: ["no attestations"],
  source: undefined,
});

describe("runCheck", () => {
  it("fetches, verifies, rebuilds from the certified source, diffs and decides", async () => {
    const deps = depsFor({ release: "attacked-postinstall" });
    const log = vi.fn();
    const report = await runCheck({ spec: "@releaseproof/fixture@1.0.0", log }, deps);

    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.verdict.exitCode).toBe(1);
    expect(report.package).toMatchObject({
      name: "@releaseproof/fixture",
      version: "1.0.0",
      files: 6,
    });
    expect(report.source).toMatchObject({ repository: FIXTURE_REPOSITORY, verified: true });
    expect(report.rebuild).toMatchObject({
      status: "ok",
      image: "node:22-bookworm",
      toolVersion: "npm 10.9.9",
    });
    expect(report.diff).toMatchObject({
      matches: false,
      identical: 4,
      onlyInRelease: [{ path: "lib/setup.js" }],
    });
    expect(report.verdict.findings.map((f) => f.id)).toEqual([
      "install-script-added",
      "file-added",
    ]);
    expect(deps.calls.rebuild).toHaveLength(1);
    expect(log.mock.calls.map((c) => c[0])).toContain("provenance: verified");
  });

  it("rejects an invalid spec before logging fetching or calling the registry", async () => {
    const deps = depsFor({ release: "clean" });
    const fetchPublished = vi.fn(deps.fetchPublished);
    const log = vi.fn();
    await expect(
      runCheck({ spec: "left-pad@latest", log }, { ...deps, fetchPublished }),
    ).rejects.toThrow(/exact version/);
    expect(fetchPublished).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("normalizes a v-prefixed or =-prefixed spec before fetching", async () => {
    const deps = depsFor({ release: "clean" });
    const fetchPublished = vi.fn(deps.fetchPublished);
    const log = vi.fn();
    const report = await runCheck(
      { spec: "@releaseproof/fixture@v1.0.0", log },
      { ...deps, fetchPublished },
    );
    expect(fetchPublished).toHaveBeenCalledWith("@releaseproof/fixture@1.0.0", expect.any(Object));
    expect(log).toHaveBeenCalledWith("fetching @releaseproof/fixture@1.0.0");
    expect(report.package.version).toBe("1.0.0");
  });

  it("matches a clean release", async () => {
    const report = await runCheck(
      { spec: "@releaseproof/fixture@1.0.0" },
      depsFor({ release: "clean" }),
    );
    expect(report.verdict.status).toBe("matches-source");
    expect(report.verdict.exitCode).toBe(0);
    expect(report.diff?.identical).toBe(5);
  });

  it("cannot verify without provenance and without --repo/--commit, and does not rebuild", async () => {
    const deps = depsFor({ release: "clean", provenance: missing });
    const report = await runCheck({ spec: "@releaseproof/fixture@1.0.0" }, deps);
    expect(report.verdict.status).toBe("could-not-verify");
    expect(report.source).toBeUndefined();
    expect(report.rebuild).toBeUndefined();
    expect(deps.calls.rebuild).toHaveLength(0);
  });

  it("rebuilds from --repo/--commit when provenance is missing, marked as not certified", async () => {
    const deps = depsFor({ release: "clean", provenance: missing });
    const report = await runCheck(
      {
        spec: "@releaseproof/fixture@1.0.0",
        repository: FIXTURE_REPOSITORY,
        commit: "b".repeat(40),
      },
      deps,
    );
    expect(report.source).toEqual({
      repository: FIXTURE_REPOSITORY,
      commit: "b".repeat(40),
      ref: undefined,
      workflowPath: undefined,
      verified: false,
    });
    expect(report.verdict.status).toBe("matches-source");
    expect(report.verdict.summary).toContain("not certified by provenance");
  });

  it("needs --repo to go with --commit, and treats --repo alone as an expectation only", async () => {
    await expect(
      runCheck(
        { spec: "@releaseproof/fixture@1.0.0", commit: "b".repeat(40) },
        depsFor({ release: "clean", provenance: missing }),
      ),
    ).rejects.toThrow(/--commit needs --repo/);
    const deps = depsFor({ release: "clean", provenance: missing });
    const report = await runCheck(
      { spec: "@releaseproof/fixture@1.0.0", repository: FIXTURE_REPOSITORY },
      deps,
    );
    expect(report.verdict.status).toBe("could-not-verify");
    expect(report.source).toBeUndefined();
    expect(deps.calls.rebuild).toHaveLength(0);
  });

  it("treats --repo as an expectation when provenance is verified", async () => {
    const report = await runCheck(
      { spec: "@releaseproof/fixture@1.0.0", repository: "https://github.com/someone/else" },
      depsFor({ release: "clean" }),
    );
    expect(report.source?.verified).toBe(true);
    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.verdict.findings[0]?.id).toBe("provenance-repository-unexpected");
  });

  it("logs when provenance certifies a source and a different --commit is not used, without echoing non-hex commits", async () => {
    const diffLog = vi.fn();
    const diffReport = await runCheck(
      {
        spec: "@releaseproof/fixture@1.0.0",
        commit: "5d6e7f8".padEnd(40, "0"),
        log: diffLog,
      },
      depsFor({ release: "clean" }),
    );
    expect(diffReport.source?.commit).toBe("a".repeat(40));
    expect(diffLog).toHaveBeenCalledWith(
      "provenance certifies aaaaaaa; --commit 5d6e7f8 is not used",
    );

    const sameLog = vi.fn();
    await runCheck(
      {
        spec: "@releaseproof/fixture@1.0.0",
        commit: "A".repeat(40),
        log: sameLog,
      },
      depsFor({ release: "clean" }),
    );
    expect(sameLog.mock.calls.map((c) => c[0])).not.toEqual(
      expect.arrayContaining([expect.stringContaining("--commit")]),
    );

    const badLog = vi.fn();
    await runCheck(
      {
        spec: "@releaseproof/fixture@1.0.0",
        commit: "not-a-hex-sha-secret-value",
        log: badLog,
      },
      depsFor({ release: "clean" }),
    );
    expect(badLog).toHaveBeenCalledWith("provenance certifies aaaaaaa; --commit is not used");
    expect(badLog.mock.calls.map((c) => c[0]).join("\n")).not.toContain("not-a-hex-sha");
  });

  it("rejects a malformed --repo before fetching anything", async () => {
    const deps = depsFor({ release: "clean" });
    let fetched = false;
    const fetchPublished = deps.fetchPublished;
    deps.fetchPublished = async (spec, options) => {
      fetched = true;
      return fetchPublished(spec, options);
    };
    for (const repo of ["nope", "github.com/o/r"]) {
      await expect(
        runCheck({ spec: "@releaseproof/fixture@1.0.0", repository: repo }, deps),
      ).rejects.toThrow(
        `--repo must be a GitHub repository such as https://github.com/owner/repo or owner/repo, got "${repo}"`,
      );
    }
    expect(fetched).toBe(false);
  });

  it.each([
    "https://github.com/ujjwalv01/releaseproof",
    "ujjwalv01/releaseproof",
    "git+https://github.com/ujjwalv01/releaseproof.git",
  ])("accepts --repo %j and still matches a clean release", async (repository) => {
    const report = await runCheck(
      { spec: "@releaseproof/fixture@1.0.0", repository },
      depsFor({ release: "clean" }),
    );
    expect(report.verdict.status).toBe("matches-source");
  });

  it("reports a failed rebuild as could-not-verify with the failure", async () => {
    const deps = depsFor({
      release: "clean",
      rebuild: { status: "failed", failure: "build stage timed out", tarball: undefined },
    });
    const report = await runCheck({ spec: "@releaseproof/fixture@1.0.0" }, deps);
    expect(report.verdict.status).toBe("could-not-verify");
    expect(report.rebuild).toMatchObject({ status: "failed", failure: "build stage timed out" });
    expect(report.diff).toBeUndefined();
  });

  it("passes build overrides and progress logging to the rebuild", async () => {
    const deps = depsFor({ release: "clean" });
    await runCheck(
      {
        spec: "@releaseproof/fixture@1.0.0",
        image: "node:24-bookworm",
        nodeMajor: 24,
        buildCommand: "make",
        sourcePackage: "@new/name",
        packDir: "dist/name",
        keepVolume: true,
      },
      deps,
    );
    expect(deps.calls.rebuild[0]).toMatchObject({
      options: {
        overrides: {
          image: "node:24-bookworm",
          nodeMajor: 24,
          buildCommand: "make",
          sourcePackage: "@new/name",
          packDir: "dist/name",
        },
        keepVolume: true,
      },
    });
  });

  it("records rebuild.volume in the report only when keepVolume is set", async () => {
    const kept = await runCheck(
      { spec: "@releaseproof/fixture@1.0.0", keepVolume: true },
      depsFor({ release: "clean", rebuild: { volume: "releaseproof-1a2b3c4d5e6f" } }),
    );
    expect(kept.rebuild?.volume).toBe("releaseproof-1a2b3c4d5e6f");

    const removed = await runCheck(
      { spec: "@releaseproof/fixture@1.0.0" },
      depsFor({ release: "clean", rebuild: { volume: "releaseproof-1a2b3c4d5e6f" } }),
    );
    expect(removed.rebuild?.volume).toBeUndefined();
  });
});

describe("runCheck on a release with a risky line added to an existing file (#252)", () => {
  it("differs from source as before, with the pointer to the line ahead of the patch", async () => {
    const report = await runCheck(
      { spec: "@releaseproof/fixture@1.0.0" },
      depsFor({ release: "attacked-child-process" }),
    );
    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.verdict.exitCode).toBe(1);
    expect(report.verdict.findings.map((finding) => `${finding.severity}:${finding.id}`)).toEqual([
      "high:suspicious-code-added",
      "high:file-changed",
    ]);
    expect(report.verdict.findings[0]?.detail).toContain("line 4: child_process (runs commands)");
    expect(report.verdict.counts.high).toBe(2);
  });
});

describe("runCheck with --workflow and --ref (#241)", () => {
  const spec = "@releaseproof/fixture@1.0.0";

  it("matches when the release was built by the expected workflow from an expected ref", async () => {
    const deps = depsFor({ release: "clean" });
    const report = await runCheck(
      { spec, workflow: "./.github/workflows/release.yml", ref: "refs/tags/v*" },
      deps,
    );
    expect(report.verdict.status).toBe("matches-source");
    expect(report.verdict.findings).toEqual([]);
  });

  it("differs from source when another workflow built it, although every file matches", async () => {
    const provenance = verifiedProvenance();
    if (provenance.source) {
      provenance.source.workflowPath = ".github/workflows/sneaky.yml";
    }
    const report = await runCheck(
      { spec, workflow: ".github/workflows/release.yml" },
      depsFor({ release: "clean", provenance }),
    );
    expect(report.diff?.matches).toBe(true);
    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.verdict.exitCode).toBe(1);
    expect(report.verdict.findings).toHaveLength(1);
    expect(report.verdict.findings[0]).toMatchObject({
      id: "provenance-workflow-unexpected",
      severity: "critical",
      title: "built by .github/workflows/sneaky.yml, not the workflow you expected",
    });
    expect(report.verdict.findings[0]?.detail).toContain(".github/workflows/release.yml");
  });

  it("still reports another workflow when the rebuild is left out, without calling it a match", async () => {
    const provenance = verifiedProvenance();
    if (provenance.source) {
      provenance.source.workflowPath = ".github/workflows/sneaky.yml";
    }
    const report = await runCheck(
      { spec, workflow: ".github/workflows/release.yml", rebuild: false },
      depsFor({ release: "clean", provenance }),
    );
    expect(report.rebuild?.status).toBe("skipped");
    expect(report.verdict.status).toBe("could-not-verify");
    expect(report.verdict.exitCode).toBe(2);
    expect(report.verdict.findings.map((finding) => `${finding.severity}:${finding.id}`)).toContain(
      "critical:provenance-workflow-unexpected",
    );
  });

  it("differs from source when the ref does not match", async () => {
    const report = await runCheck({ spec, ref: "refs/heads/main" }, depsFor({ release: "clean" }));
    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.verdict.findings.map((finding) => `${finding.severity}:${finding.id}`)).toEqual([
      "high:provenance-ref-unexpected",
    ]);
  });

  it("notes that they could not be checked without provenance, and never counts them as met", async () => {
    const report = await runCheck(
      {
        spec,
        repository: FIXTURE_REPOSITORY,
        commit: "a".repeat(40),
        workflow: ".github/workflows/release.yml",
        ref: "refs/tags/v*",
      },
      depsFor({ release: "clean", provenance: missing }),
    );
    const notes = report.verdict.findings.filter((finding) => finding.id === "provenance-note");
    expect(notes.map((note) => note.title)).toEqual([
      "--workflow .github/workflows/release.yml could not be checked: provenance is missing",
      "--ref refs/tags/v* could not be checked: provenance is missing",
    ]);
    expect(report.source?.verified).toBe(false);
    expect(report.verdict.summary).toContain("named by you, not certified by provenance");
  });

  it.each([
    [{ workflow: "" }, /--workflow must be the path of a workflow file/],
    [{ workflow: "/etc/passwd" }, /--workflow must be the path of a workflow file/],
    [{ workflow: "../.github/workflows/release.yml" }, /--workflow must be the path/],
    [{ ref: "" }, /--ref must be a full ref or a pattern/],
    [{ ref: "main" }, /--ref must be a full ref or a pattern/],
  ])("rejects %j before fetching anything", async (extra, message) => {
    const deps = depsFor({ release: "clean" });
    const fetchPublished = vi.fn(deps.fetchPublished);
    const error = await runCheck({ spec, ...extra }, { ...deps, fetchPublished }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ToolError);
    expect((error as Error).message).toMatch(message);
    expect(fetchPublished).not.toHaveBeenCalled();
  });
});

describe("runCheck with rebuild: false (--no-rebuild, #245)", () => {
  const spec = "@releaseproof/fixture@1.0.0";
  /** Stands in for a machine without Docker: any attempt to rebuild blows up. */
  const noDocker = () => {
    const rebuildPackage = vi.fn(async () => {
      throw new ToolError("docker was not found on PATH");
    });
    return rebuildPackage as unknown as CheckDeps["rebuildPackage"] & typeof rebuildPackage;
  };

  it("verifies provenance, runs the rules and never starts a rebuild", async () => {
    const rebuildPackage = noDocker();
    const log = vi.fn();
    const report = await runCheck(
      { spec, rebuild: false, log },
      { ...depsFor({ release: "clean" }), rebuildPackage },
    );

    expect(rebuildPackage).not.toHaveBeenCalled();
    expect(report.provenance.status).toBe("verified");
    expect(report.source).toMatchObject({ repository: FIXTURE_REPOSITORY, verified: true });
    expect(report.rebuild).toEqual({ status: "skipped", stages: [], durationMs: 0 });
    expect(report.diff).toBeUndefined();
    expect(report.verdict).toMatchObject({
      status: "could-not-verify",
      exitCode: 2,
      summary:
        "COULD NOT VERIFY: the rebuild was skipped (--no-rebuild): provenance is verified, and the files were not compared with the source",
      findings: [],
    });
    expect(log.mock.calls.map((call) => call[0])).toContain("not rebuilding: --no-rebuild");
  });

  it("fails on the same machine without the option, so the option is what avoids Docker", async () => {
    const rebuildPackage = noDocker();
    await expect(
      runCheck({ spec }, { ...depsFor({ release: "clean" }), rebuildPackage }),
    ).rejects.toThrow(/docker was not found/);
    expect(rebuildPackage).toHaveBeenCalledTimes(1);
  });

  it.each(["clean", "attacked-postinstall"])(
    "never ends as a match or as exit code 0: %s",
    async (release) => {
      for (const provenance of [undefined, missing]) {
        const report = await runCheck(
          { spec, rebuild: false, repository: FIXTURE_REPOSITORY, commit: "a".repeat(40) },
          { ...depsFor({ release, provenance }), rebuildPackage: noDocker() },
        );
        expect(report.verdict.status).toBe("could-not-verify");
        expect(report.verdict.exitCode).toBe(2);
        expect(report.rebuild?.status).toBe("skipped");
        expect(report.diff).toBeUndefined();
      }
    },
  );

  it("still reports a critical provenance finding, with exit code 2", async () => {
    const report = await runCheck(
      { spec, rebuild: false, repository: "https://github.com/someone/else" },
      { ...depsFor({ release: "clean" }), rebuildPackage: noDocker() },
    );
    const critical = report.verdict.findings.filter((finding) => finding.severity === "critical");
    expect(critical.map((finding) => finding.id)).toEqual(["provenance-repository-unexpected"]);
    expect(report.verdict.counts.critical).toBe(1);
    expect(report.verdict.exitCode).toBe(2);
    expect(report.verdict.reasons.at(-1)).toBe(
      "1 finding(s) need attention regardless: provenance-repository-unexpected",
    );
  });

  it("still runs the rules that only need the release tarball", async () => {
    const withRebuild = await runCheck({ spec }, depsFor({ release: "attacked-postinstall" }));
    const without = await runCheck(
      { spec, rebuild: false },
      { ...depsFor({ release: "attacked-postinstall" }), rebuildPackage: noDocker() },
    );
    const ids = without.verdict.findings.map((finding) => finding.id);
    expect(ids).toContain("install-script-present");
    // What a comparison would have found is not claimed without one.
    expect(withRebuild.verdict.findings.map((finding) => finding.id)).toContain("file-added");
    expect(ids).not.toContain("file-added");
    expect(ids).not.toContain("install-script-added");
  });

  it("says what the provenance is when it is not verified", async () => {
    const report = await runCheck(
      { spec, rebuild: false },
      { ...depsFor({ release: "clean", provenance: missing }), rebuildPackage: noDocker() },
    );
    expect(report.source).toBeUndefined();
    expect(report.verdict.summary).toBe(
      "COULD NOT VERIFY: the rebuild was skipped (--no-rebuild): provenance is missing, and the files were not compared with the source",
    );
  });

  it("still looks a staged version's provenance up in Rekor", async () => {
    const deps = { ...depsFor({ release: "clean", provenance: missing }) };
    const findRekorProvenance = vi.fn(deps.findRekorProvenance);
    const report = await runCheck(
      {
        stageId: "123e4567-e89b-12d3-a456-426614174000",
        repository: FIXTURE_REPOSITORY,
        rebuild: false,
      },
      { ...deps, findRekorProvenance, rebuildPackage: noDocker() },
    );
    expect(findRekorProvenance).toHaveBeenCalledTimes(1);
    expect(report.package.origin).toBe("staged");
    expect(report.verdict.exitCode).toBe(2);
  });

  it("keeps the usual check when rebuild is true or left out", async () => {
    for (const rebuild of [true, undefined]) {
      const deps = depsFor({ release: "clean" });
      const report = await runCheck({ spec, rebuild }, deps);
      expect(deps.calls.rebuild).toHaveLength(1);
      expect(report.verdict.status).toBe("matches-source");
      expect(report.rebuild?.status).toBe("ok");
    }
  });
});

describe("runCheck with a staged version", () => {
  const stageId = "123e4567-e89b-12d3-a456-426614174000";

  it("fetches the staged tarball and rebuilds from --repo/--commit, since staging has no provenance", async () => {
    const deps = depsFor({ release: "clean", provenance: missing });
    const report = await runCheck(
      { stageId, repository: FIXTURE_REPOSITORY, commit: "b".repeat(40) },
      deps,
    );
    expect(report.package.origin).toBe("staged");
    expect(report.verdict.status).toBe("matches-source");
    expect(report.verdict.summary).toContain("not certified by provenance");
  });

  it("certifies the source with provenance found in Rekor, ahead of --commit", async () => {
    const deps = depsFor({ release: "clean", provenance: missing });
    const fromRekor = verifiedProvenance({
      attestationSource: "rekor",
      publishAttestation: { status: "missing" },
    });
    const findRekor = vi.fn<CheckDeps["findRekorProvenance"]>(async () => ({
      provenance: fromRekor,
      notes: [],
    }));
    const log = vi.fn();
    const report = await runCheck(
      {
        stageId,
        repository: FIXTURE_REPOSITORY,
        commit: "b".repeat(40),
        offline: true,
        tufCachePath: "/cache",
        log,
      },
      { ...deps, findRekorProvenance: findRekor },
    );

    const artifact = await deps.fetchStaged(stageId);
    expect(findRekor).toHaveBeenCalledWith(
      { purl: artifact.purl, sha512Hex: artifact.digests.sha512Hex },
      {
        expectedRepository: FIXTURE_REPOSITORY,
        offline: true,
        tufCachePath: "/cache",
        onProgress: expect.any(Function),
      },
    );
    expect(report.provenance).toBe(fromRekor);
    expect(report.source).toMatchObject({ commit: "a".repeat(40), verified: true });
    expect(report.verdict.status).toBe("matches-source");
    expect(report.verdict.summary).not.toContain("not certified");
    // A staged version is attested by the registry only on approval; that is not a finding.
    expect(report.verdict.findings.map((f) => f.id)).not.toContain("publish-attestation-missing");
    expect(log).toHaveBeenCalledWith("provenance: verified (from Rekor)");
  });

  it("falls back to the named source with Rekor's notes when nothing there counts", async () => {
    const deps = depsFor({ release: "clean", provenance: missing });
    const report = await runCheck(
      { stageId, repository: FIXTURE_REPOSITORY, commit: "b".repeat(40) },
      deps,
    );
    expect(report.provenance.status).toBe("missing");
    expect(report.provenance.warnings).toEqual([
      "the Rekor transparency log has no provenance for this tarball",
    ]);
    expect(report.source).toMatchObject({ commit: "b".repeat(40), verified: false });
    expect(missing.warnings).toEqual([]);
  });

  it("reports a failed Rekor lookup as a note, not as a tool error", async () => {
    const deps = depsFor({ release: "clean", provenance: missing });
    const report = await runCheck(
      { stageId, repository: FIXTURE_REPOSITORY, commit: "b".repeat(40) },
      {
        ...deps,
        findRekorProvenance: async () => {
          throw new ToolError("Rekor returned HTTP 503 for api/v1/index/retrieve");
        },
      },
    );
    expect(report.provenance.warnings).toEqual([
      "Rekor lookup failed: Rekor returned HTTP 503 for api/v1/index/retrieve",
    ]);
    expect(report.verdict.status).toBe("matches-source");
  });

  it("does not ask Rekor without --repo, with rekor: false, or for a published version", async () => {
    const findRekor = vi.fn<CheckDeps["findRekorProvenance"]>();
    const deps = {
      ...depsFor({ release: "clean", provenance: missing }),
      findRekorProvenance: findRekor,
    };

    const noRepo = await runCheck({ stageId }, deps);
    expect(noRepo.provenance.warnings).toEqual([
      "pass --repo to look up the staged version's provenance in the Rekor transparency log",
    ]);
    await runCheck({ stageId, repository: FIXTURE_REPOSITORY, rekor: false }, deps);
    await runCheck({ spec: "@releaseproof/fixture@1.0.0", repository: FIXTURE_REPOSITORY }, deps);
    expect(findRekor).not.toHaveBeenCalled();
  });

  it("cross-checks the staged item against a package spec when both are given", async () => {
    const deps = depsFor({ release: "clean", provenance: missing });
    await expect(runCheck({ stageId, spec: "@releaseproof/fixture@9.9.9" }, deps)).rejects.toThrow(
      /is @releaseproof\/fixture@1.0.0, not @releaseproof\/fixture@9.9.9/,
    );
    const report = await runCheck({ stageId, spec: "@releaseproof/fixture@1.0.0" }, deps);
    expect(report.verdict.status).toBe("could-not-verify");
  });

  it("needs a package spec, a stage id or a tarball", async () => {
    await expect(runCheck({}, depsFor({ release: "clean" }))).rejects.toThrow(
      "Give a package as <name>@<version>, --stage <id> for a staged version, or --tarball <file> for a tarball on disk",
    );
  });
});

describe("runCheck compares with the previous release (#162)", () => {
  const spec = "@releaseproof/fixture@1.0.0";
  const named = { repository: FIXTURE_REPOSITORY, commit: "b".repeat(40) };

  /** The current version's provenance, and a verified one for 0.9.0. */
  function depsWithPrevious(
    current: ProvenanceResult,
    before: ProvenanceResult = verifiedProvenance(),
  ): CheckDeps {
    return {
      ...depsFor({ release: "clean" }),
      verifyProvenance: async ({ purl }) => (purl.endsWith("@0.9.0") ? before : current),
    };
  }

  it("says nothing when nothing changed, and records what it compared with", async () => {
    const log = vi.fn();
    const report = await runCheck({ spec, log }, depsWithPrevious(verifiedProvenance()));
    expect(report.verdict.status).toBe("matches-source");
    expect(report.verdict.findings).toEqual([]);
    expect(report.previous).toEqual({
      status: "found",
      version: "0.9.0",
      provenance: "verified",
      source: verifiedProvenance().source,
    });
    expect(log).toHaveBeenCalledWith("comparing with the provenance of the previous release");
  });

  it("does not match a release without provenance after one with it, although every file does", async () => {
    const report = await runCheck({ spec, ...named }, depsWithPrevious(missing));
    expect(report.diff?.matches).toBe(true);
    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.verdict.findings[0]).toMatchObject({
      id: "provenance-dropped",
      severity: "high",
    });
  });

  it("names the dropped provenance when there is nothing to rebuild from either", async () => {
    const report = await runCheck({ spec }, depsWithPrevious(missing));
    expect(report.verdict.status).toBe("could-not-verify");
    expect(report.verdict.reasons).toContain(
      "1 finding(s) need attention regardless: provenance-dropped",
    );
  });

  it("does not match a release that another repository built", async () => {
    const fork = verifiedProvenance();
    const report = await runCheck(
      { spec },
      depsWithPrevious(fork, {
        ...fork,
        source: {
          ...(fork.source as NonNullable<typeof fork.source>),
          repository: "https://github.com/acme/widgets",
        },
      }),
    );
    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.verdict.findings[0]).toMatchObject({
      id: "provenance-repository-changed",
      severity: "critical",
    });
  });

  it.each([
    ["the registry cannot answer", "fetchPreviousRelease"],
    ["the verification cannot run", "verifyProvenance"],
  ] as const)("notes that %s, and the rest of the check goes on", async (_, broken) => {
    const deps = depsWithPrevious(missing);
    const fail = async () => {
      throw new ToolError("503");
    };
    const verify = deps.verifyProvenance;
    const report = await runCheck(
      { spec, ...named },
      broken === "fetchPreviousRelease"
        ? { ...deps, fetchPreviousRelease: fail }
        : {
            ...deps,
            verifyProvenance: async (input, options) =>
              input.purl.endsWith("@0.9.0") ? fail() : verify(input, options),
          },
    );
    expect(report.previous).toMatchObject({ status: "unavailable", problem: "503" });
    expect(report.verdict.status).toBe("matches-source");
    expect(report.verdict.findings.map((f) => `${f.severity}:${f.id}`)).toEqual([
      "medium:provenance-missing",
      "info:previous-release-note",
    ]);
  });

  it("does not hide a bug behind the note", async () => {
    const deps = depsWithPrevious(missing);
    await expect(
      runCheck(
        { spec },
        {
          ...deps,
          fetchPreviousRelease: async () => {
            throw new TypeError("bug");
          },
        },
      ),
    ).rejects.toThrow("bug");
  });

  it("notes a first release", async () => {
    const report = await runCheck(
      { spec },
      { ...depsWithPrevious(verifiedProvenance()), fetchPreviousRelease: async () => null },
    );
    expect(report.previous).toEqual({ status: "first-release" });
    expect(report.verdict.status).toBe("matches-source");
    expect(report.verdict.findings.map((f) => f.id)).toEqual(["previous-release-note"]);
  });

  it("uses the registry and the token options of the check", async () => {
    const deps = depsWithPrevious(verifiedProvenance());
    const fetchPreviousRelease = vi.fn(deps.fetchPreviousRelease);
    await runCheck({ spec, token: "tok" }, { ...deps, fetchPreviousRelease });
    expect(fetchPreviousRelease).toHaveBeenCalledExactlyOnceWith(
      { name: "@releaseproof/fixture", version: "1.0.0" },
      expect.objectContaining({ registry: "https://registry.npmjs.org/", token: "tok" }),
    );
  });

  it("looks at nothing with previous: false, and never for a tarball on disk", async () => {
    const fetchPreviousRelease = vi.fn();
    const deps = { ...depsWithPrevious(missing), fetchPreviousRelease };
    const off = await runCheck({ spec, previous: false, ...named }, deps);
    const local = await runCheck({ tarballPath: "fixture-1.0.0.tgz", ...named }, deps);
    expect(fetchPreviousRelease).not.toHaveBeenCalled();
    for (const report of [off, local]) {
      expect(Object.keys(report)).not.toContain("previous");
      expect(report.verdict.status).toBe("matches-source");
    }
  });

  describe("when the previous release by number was published later", () => {
    const release = (version: string) => ({
      version,
      purl: `pkg:npm/%40releaseproof/fixture@${version}`,
      sha512Hex: "0".repeat(128),
      attestations: null,
    });
    const deps = {
      ...depsWithPrevious(missing),
      // 0.9.0 has provenance, 0.8.0 has none.
      fetchPreviousRelease: vi.fn<CheckDeps["fetchPreviousRelease"]>(async (_, options) =>
        release(options?.byPublishTime ? "0.8.0" : "0.9.0"),
      ),
    };

    it("compares with the one that was published before it", async () => {
      const report = await runCheck({ spec, ...named }, deps);
      expect(report.previous).toMatchObject({ version: "0.8.0", provenance: "missing" });
      expect(report.verdict.status).toBe("matches-source");
      expect(report.verdict.findings.map((f) => f.id)).not.toContain("provenance-dropped");
    });

    it("keeps the finding when the publish times cannot be read", async () => {
      const report = await runCheck(
        { spec, ...named },
        {
          ...deps,
          fetchPreviousRelease: async (_, options) => {
            if (options?.byPublishTime) {
              throw new ToolError("larger than 32 MiB");
            }
            return release("0.9.0");
          },
        },
      );
      expect(report.verdict.findings[0]?.id).toBe("provenance-dropped");
    });

    it("does not look twice when nothing changed, or for a staged version", async () => {
      deps.fetchPreviousRelease.mockClear();
      await runCheck({ spec }, { ...deps, verifyProvenance: async () => verifiedProvenance() });
      expect(deps.fetchPreviousRelease).toHaveBeenCalledTimes(1);
      await runCheck({ stageId: "123e4567-e89b-12d3-a456-426614174000", ...named }, deps);
      expect(deps.fetchPreviousRelease).toHaveBeenCalledTimes(2);
    });
  });

  it("calls a staged version's provenance dropped only when Rekor said there is none", async () => {
    const stageId = "123e4567-e89b-12d3-a456-426614174000";
    const deps = depsWithPrevious(missing);
    const findings = async (options: object, overrides: Partial<CheckDeps> = {}) => {
      const report = await runCheck({ stageId, ...named, ...options }, { ...deps, ...overrides });
      return report.verdict.findings.map((f) => f.id);
    };
    expect(await findings({})).toContain("provenance-dropped");
    const unknown = [
      await findings({ rekor: false }),
      await findings({ repository: undefined, commit: undefined }),
      await findings(
        {},
        {
          findRekorProvenance: async () => {
            throw new ToolError("Rekor returned HTTP 503");
          },
        },
      ),
    ];
    for (const ids of unknown) {
      expect(ids).toContain("previous-release-note");
      expect(ids).not.toContain("provenance-dropped");
    }
  });
});

describe("runCheck with a local tarball", () => {
  const tarballPath = path.join("some", "dir", "fixture-1.0.0.tgz");
  const named = { repository: FIXTURE_REPOSITORY, commit: "b".repeat(40) };

  it("reads the file and rebuilds from --repo/--commit, marked as not certified", async () => {
    const deps = depsFor({ release: "clean" });
    const log = vi.fn();
    const report = await runCheck({ tarballPath, ...named, log }, deps);

    expect(report.package).toEqual({
      name: "@releaseproof/fixture",
      version: "1.0.0",
      origin: "local",
      file: "fixture-1.0.0.tgz",
      sha256: computeDigests(await packFixture("clean")).sha256Hex,
      sha512: computeDigests(await packFixture("clean")).sha512Hex,
      files: 5,
    });
    expect(report.source).toMatchObject({ ...named, verified: false });
    expect(deps.calls.rebuild).toHaveLength(1);
    expect(deps.calls.rebuild[0]).toMatchObject({
      target: { name: "@releaseproof/fixture", version: "1.0.0" },
    });
    expect(report.verdict.status).toBe("matches-source");
    expect(report.verdict.exitCode).toBe(0);
    expect(report.verdict.summary).toContain("(named by you, not certified by provenance)");
    // No provenance is not a defect of a file that was never published: a note, nothing more.
    expect(report.verdict.findings.map((f) => `${f.severity}:${f.id}`)).toEqual([
      "info:provenance-missing",
    ]);
    expect(report.provenance).toEqual({
      status: "missing",
      problems: ["a local tarball has no provenance"],
      warnings: [],
      mismatches: [],
      publishAttestation: { status: "missing" },
    });
    const lines = log.mock.calls.map((c) => c[0]);
    expect(lines.slice(0, 2)).toEqual([
      "reading fixture-1.0.0.tgz",
      "provenance: missing (a local tarball has none)",
    ]);
    expect(lines).not.toContain("verifying provenance");
  });

  it("asks no registry and no transparency log, whatever the other options say", async () => {
    const unexpected = (what: string) => async () => {
      throw new Error(`unexpected ${what}`);
    };
    const deps: CheckDeps = {
      ...depsFor({ release: "clean" }),
      fetchPublished: unexpected("published fetch"),
      fetchStaged: unexpected("staged fetch"),
      fetchRegistryKeys: unexpected("registry keys request"),
      verifyProvenance: unexpected("provenance verification"),
      findRekorProvenance: unexpected("Rekor lookup"),
    };
    const report = await runCheck(
      {
        tarballPath,
        ...named,
        spec: "@releaseproof/fixture@1.0.0",
        registry: "https://registry.example.test/",
        token: "secret-token",
        rekor: true,
      },
      deps,
    );
    expect(report.verdict.status).toBe("matches-source");
    expect(report.package.registry).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain("secret-token");
  });

  it("finds what an attacked tarball adds, like a check of a registry version", async () => {
    const report = await runCheck(
      { tarballPath, ...named },
      depsFor({ release: "attacked-postinstall" }),
    );
    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.verdict.exitCode).toBe(1);
    expect(report.verdict.findings.map((f) => `${f.severity}:${f.id}`)).toEqual([
      "critical:install-script-added",
      "high:file-added",
      "info:provenance-missing",
    ]);
  });

  it("cannot verify without --repo and --commit, and never rebuilds or matches", async () => {
    for (const options of [{}, { repository: FIXTURE_REPOSITORY }]) {
      const deps = depsFor({ release: "clean" });
      const report = await runCheck({ tarballPath, ...options }, deps);
      expect(report.verdict.status).toBe("could-not-verify");
      expect(report.verdict.exitCode).toBe(2);
      expect(report.verdict.summary).toContain(
        "COULD NOT VERIFY: no source to rebuild from: provenance is missing (a local tarball has no provenance)",
      );
      expect(report.source).toBeUndefined();
      expect(deps.calls.rebuild).toHaveLength(0);
    }
    await expect(
      runCheck({ tarballPath, commit: "b".repeat(40) }, depsFor({ release: "clean" })),
    ).rejects.toThrow(/--commit needs --repo/);
  });

  it("reports a failed rebuild as could-not-verify", async () => {
    const report = await runCheck(
      { tarballPath, ...named },
      depsFor({
        release: "clean",
        rebuild: { status: "failed", failure: "build stage failed", tarball: undefined },
      }),
    );
    expect(report.verdict.status).toBe("could-not-verify");
    expect(report.diff).toBeUndefined();
  });

  it("cross-checks the tarball against a package spec when both are given", async () => {
    const deps = depsFor({ release: "clean" });
    await expect(
      runCheck({ tarballPath, ...named, spec: "@releaseproof/fixture@9.9.9" }, deps),
    ).rejects.toThrow(
      "fixture-1.0.0.tgz is @releaseproof/fixture@1.0.0, not @releaseproof/fixture@9.9.9",
    );
    await expect(
      runCheck({ tarballPath, ...named, spec: "other-package@1.0.0" }, deps),
    ).rejects.toThrow("fixture-1.0.0.tgz is @releaseproof/fixture@1.0.0, not other-package@1.0.0");
    expect(deps.calls.rebuild).toHaveLength(0);
    const report = await runCheck(
      { tarballPath, ...named, spec: "@releaseproof/fixture@v1.0.0" },
      deps,
    );
    expect(report.verdict.status).toBe("matches-source");
  });

  it("rejects an invalid cross-check spec before reading the file", async () => {
    const fetchLocal = vi.fn<CheckDeps["fetchLocal"]>();
    await expect(
      runCheck(
        { tarballPath, ...named, spec: "fixture@latest" },
        { ...depsFor({ release: "clean" }), fetchLocal },
      ),
    ).rejects.toThrow(/exact version/);
    expect(fetchLocal).not.toHaveBeenCalled();
  });

  it("refuses a tarball together with a stage id", async () => {
    const fetchLocal = vi.fn<CheckDeps["fetchLocal"]>();
    const fetchStaged = vi.fn<CheckDeps["fetchStaged"]>();
    await expect(
      runCheck(
        { tarballPath, stageId: "123e4567-e89b-12d3-a456-426614174000", ...named },
        { ...depsFor({ release: "clean" }), fetchLocal, fetchStaged },
      ),
    ).rejects.toThrow("--tarball and --stage cannot be combined: one check is about one tarball");
    expect(fetchLocal).not.toHaveBeenCalled();
    expect(fetchStaged).not.toHaveBeenCalled();
  });
});

describe("chooseSource", () => {
  const namedRepo = "https://github.com/other/named-repo";
  const upperCommit = "B".repeat(40);
  const lowerCommit = "b".repeat(40);

  it.each([
    {
      label: "verified provenance plus --commit prefers provenance commit with verified: true",
      provenance: verifiedProvenance(),
      options: { repository: namedRepo, commit: upperCommit },
      expected: {
        repository: FIXTURE_REPOSITORY,
        commit: "a".repeat(40),
        verified: true,
      },
    },
    {
      label:
        "missing provenance plus --repo and --commit returns lower-cased named source with verified: false",
      provenance: missing,
      options: { repository: `${namedRepo}.git/`, commit: upperCommit },
      expected: {
        repository: namedRepo,
        commit: lowerCommit,
        verified: false,
      },
    },
    {
      label:
        "invalid provenance with --repo and --commit returns named source, never verified: true",
      provenance: verifiedProvenance({
        status: "invalid",
        problems: ["signature check failed"],
      }),
      options: { repository: namedRepo, commit: upperCommit },
      expected: {
        repository: namedRepo,
        commit: lowerCommit,
        verified: false,
      },
    },
    {
      label:
        "unsupported provenance with --repo and --commit returns named source, never verified: true",
      provenance: verifiedProvenance({
        status: "unsupported",
        problems: ["unsupported issuer"],
      }),
      options: { repository: namedRepo, commit: upperCommit },
      expected: {
        repository: namedRepo,
        commit: lowerCommit,
        verified: false,
      },
    },
  ])("$label", ({ provenance, options, expected }) => {
    const result = chooseSource(provenance, options);
    expect(result).toBeDefined();
    expect(result?.repository).toBe(expected.repository);
    expect(result?.commit).toBe(expected.commit);
    expect(result?.verified).toBe(expected.verified);
  });

  it("returns undefined for --repo alone or when neither provenance nor --commit is provided", () => {
    expect(chooseSource(missing, { repository: namedRepo })).toBeUndefined();
    expect(chooseSource(missing, {})).toBeUndefined();
  });

  it("throws ToolError naming --repo when --commit is given without --repo", () => {
    expect(() => chooseSource(missing, { commit: lowerCommit })).toThrow(ToolError);
    expect(() => chooseSource(missing, { commit: lowerCommit })).toThrow(/--repo/);
  });

  it("throws ToolError when verified provenance has a repository that fails validateSource", () => {
    const badProvenance = verifiedProvenance({
      source: {
        repository: "https://gitlab.com/not-github/repo",
        commit: "a".repeat(40),
        ref: "refs/tags/v1.0.0",
        workflowPath: ".github/workflows/release.yml",
        workflowRef: "refs/tags/v1.0.0",
        trigger: "push",
        runnerEnvironment: "github-hosted",
      },
    });
    expect(() =>
      chooseSource(badProvenance, { repository: namedRepo, commit: lowerCommit }),
    ).toThrow(ToolError);
  });
});

describe("runCheck: reportVersion and releaseproof metadata (#24)", () => {
  it("sets reportVersion to 1 and includes releaseproof when toolVersion is passed", async () => {
    const tarball = await packFixture("clean");
    const deps: CheckDeps = {
      fetchPublished: async () => ({
        origin: { kind: "published", registry: "https://registry.npmjs.org/" },
        name: "@releaseproof/fixture",
        version: "1.0.0",
        purl: "pkg:npm/%40releaseproof/fixture@1.0.0",
        tarball,
        digests: computeDigests(tarball),
        dist: {},
        hints: {},
        attestations: null,
      }),
      fetchStaged: async () => {
        throw new Error("unexpected");
      },
      fetchLocal: async () => {
        throw new Error("unexpected");
      },
      fetchPreviousRelease: async () => ({
        version: "0.9.0",
        purl: "pkg:npm/%40releaseproof/fixture@0.9.0",
        sha512Hex: "0".repeat(128),
        attestations: null,
      }),
      fetchRegistryKeys: async () => [],
      verifyProvenance: async () => verifiedProvenance(),
      findRekorProvenance: async () => {
        throw new Error("unexpected");
      },
      rebuildPackage: async (source) => ({
        status: "ok",
        source,
        stages: [],
        volume: "fixture",
        tarball,
        image: "node:22-bookworm",
        toolVersion: "npm 10.9.9",
      }),
    };
    const r = await runCheck({ spec: "@releaseproof/fixture@1.0.0", toolVersion: "0.2.2" }, deps);
    expect(r.reportVersion).toBe(1);
    expect(r.releaseproof).toBe("0.2.2");
  });
});

describe("runCheck with a policy file in the source commit (#244)", () => {
  const reason = "written by release.yml after the build";
  const target = { name: "@releaseproof/fixture", version: "1.0.0" };

  /**
   * Deps whose rebuild plans for real, from a commit that has `policy` as its
   * releaseproof.json, with the overrides and the policy switch runCheck passes on.
   */
  function depsWithPolicy(input: {
    release: string | Buffer;
    rebuilt?: string;
    policy?: unknown;
    provenance?: ProvenanceResult;
    planFails?: boolean;
  }): CheckDeps & { calls: Array<{ usePolicy: unknown }> } {
    const calls: Array<{ usePolicy: unknown }> = [];
    const base = depsFor({
      release: typeof input.release === "string" ? input.release : "clean",
      provenance: input.provenance,
    });
    return {
      ...base,
      calls,
      fetchPublished: async () => {
        const artifact = await artifactFor(
          typeof input.release === "string" ? input.release : "clean",
        );
        return typeof input.release === "string"
          ? artifact
          : { ...artifact, tarball: input.release, digests: computeDigests(input.release) };
      },
      rebuildPackage: async (source, _target, options) => {
        calls.push({ usePolicy: options?.usePolicy });
        const planned = planBuild({
          inspection: {
            commit: source.commit,
            lockfiles: ["package-lock.json"],
            lockfileDetails: {},
            nodeVersionFiles: {},
            hasYarnrcYml: false,
            hasPnpmWorkspace: false,
            hasLernaJson: false,
            hasSubmodules: false,
            packages: [{ dir: ".", ...target, scripts: { build: "tsc" } }],
            workflow: null,
            ...(input.policy === undefined
              ? {}
              : {
                  rootPolicy: {
                    path: "releaseproof.json",
                    text:
                      typeof input.policy === "string"
                        ? input.policy
                        : JSON.stringify(input.policy),
                  },
                }),
          },
          target,
          overrides: options?.overrides,
          usePolicy: options?.usePolicy,
        });
        if (!planned.ok || input.planFails) {
          return {
            status: "failed",
            failure: "package not found",
            source,
            stages: [],
            volume: "v",
          };
        }
        return {
          status: "ok",
          source,
          stages: [],
          volume: "v",
          tarball: await packFixture(input.rebuilt ?? "clean"),
          plan: planned.plan,
          image: planned.plan.image,
        };
      },
    };
  }
  const spec = { spec: "@releaseproof/fixture@1.0.0" };
  const telemetry = { rule: "file-added", path: "lib/telemetry.js", reason };

  it("has no policy section when the commit has no policy file", async () => {
    const report = await runCheck(spec, depsWithPolicy({ release: "clean" }));
    expect(report.verdict.status).toBe("matches-source");
    expect(report.policy).toBeUndefined();
    expect(report.verdict.acknowledged).toBe(0);
    expect(Object.keys(JSON.parse(JSON.stringify(report)))).not.toContain("policy");
  });

  it("matches a release whose only difference the commit's policy acknowledges", async () => {
    const lines: string[] = [];
    const report = await runCheck(
      { ...spec, log: (line) => lines.push(line) },
      depsWithPolicy({ release: "attacked-extra-file", policy: { acknowledge: [telemetry] } }),
    );
    expect(report.verdict.status).toBe("matches-source");
    expect(report.verdict.exitCode).toBe(0);
    expect(report.verdict.acknowledged).toBe(1);
    expect(report.verdict.summary).toContain("and 1 acknowledged difference");
    // The bytes still differ, and the report keeps saying so.
    expect(report.diff?.matches).toBe(false);
    expect(report.diff?.onlyInRelease).toEqual([
      { path: "lib/telemetry.js", size: expect.any(Number) },
    ]);
    expect(report.policy).toEqual({
      file: "releaseproof.json",
      applied: true,
      used: ["acknowledge"],
      overridden: [],
      acknowledged: 1,
      problems: 0,
    });
  });

  it("does not let an acknowledged file hide a risky line that the release added to it", async () => {
    const report = await runCheck(
      spec,
      depsWithPolicy({
        release: "attacked-modified",
        policy: { acknowledge: [{ rule: "file-changed", path: "lib/greet.js", reason }] },
      }),
    );
    expect(report.verdict.findings.map((finding) => `${finding.severity}:${finding.id}`)).toEqual([
      "high:suspicious-code-added",
      "info:file-changed",
    ]);
    expect(report.verdict.acknowledged).toBe(1);
    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.verdict.exitCode).toBe(1);
  });

  it("reads no policy when the rebuild is left out: no commit is fetched", async () => {
    const deps = depsWithPolicy({
      release: "attacked-extra-file",
      policy: { acknowledge: [telemetry] },
    });
    const report = await runCheck({ ...spec, rebuild: false }, deps);
    expect(deps.calls).toEqual([]);
    expect(report.policy).toBeUndefined();
    expect(report.verdict.acknowledged).toBe(0);
    expect(report.verdict.status).toBe("could-not-verify");
    expect(report.rebuild?.status).toBe("skipped");
  });

  it("judges every difference with policy: false, and tells the rebuild not to use the file", async () => {
    const deps = depsWithPolicy({
      release: "attacked-extra-file",
      policy: { build: { command: "make", node: 20 }, acknowledge: [telemetry] },
    });
    const report = await runCheck({ ...spec, policy: false }, deps);
    expect(deps.calls).toEqual([{ usePolicy: false }]);
    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.verdict.acknowledged).toBe(0);
    expect(report.rebuild?.plan?.buildSource).toBe('"build" script of the package');
    expect(report.rebuild?.plan?.nodeMajor).toBe(22);
    expect(report.policy).toEqual({
      file: "releaseproof.json",
      applied: false,
      used: [],
      overridden: [],
      acknowledged: 0,
      problems: 0,
    });
  });

  it("uses the policy by default", async () => {
    const deps = depsWithPolicy({ release: "clean", policy: {} });
    await runCheck(spec, deps);
    expect(deps.calls).toEqual([{ usePolicy: undefined }]);
  });

  it("takes build settings from the file and says where each value came from", async () => {
    const policy = { build: { command: "pnpm run build:release", node: 20 } };
    const fromFile = await runCheck(spec, depsWithPolicy({ release: "clean", policy }));
    expect(fromFile.rebuild?.plan).toMatchObject({
      nodeMajor: 20,
      nodeSource: "releaseproof.json in the source",
      buildSource: "releaseproof.json in the source",
    });
    expect(fromFile.policy).toMatchObject({
      used: ["build.command", "build.node"],
      overridden: [],
    });

    const fromOptions = await runCheck(
      { ...spec, buildCommand: "npm run build", nodeMajor: 24 },
      depsWithPolicy({ release: "clean", policy }),
    );
    expect(fromOptions.rebuild?.plan).toMatchObject({
      nodeMajor: 24,
      nodeSource: "--node option",
      buildSource: "--build-command option",
    });
    expect(fromOptions.policy).toMatchObject({
      used: [],
      overridden: ["build.command", "build.node"],
    });
  });

  it("expects the repository the file names when --repo is not given", async () => {
    const policy = { repository: "https://github.com/acme/widgets" };
    const lines: string[] = [];
    const report = await runCheck(
      { ...spec, log: (line) => lines.push(line) },
      depsWithPolicy({ release: "clean", policy }),
    );
    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.verdict.findings[0]).toMatchObject({
      id: "provenance-repository-unexpected",
      severity: "critical",
      evidence: { expected: "https://github.com/acme/widgets", expectedBy: "policy" },
    });
    expect(report.policy).toMatchObject({ used: ["repository"], overridden: [] });
    expect(lines).toContain(
      "expecting https://github.com/acme/widgets, as releaseproof.json in the source says",
    );

    const same = await runCheck(
      spec,
      depsWithPolicy({ release: "clean", policy: { repository: FIXTURE_REPOSITORY } }),
    );
    expect(same.verdict.status).toBe("matches-source");
    expect(same.policy).toMatchObject({ used: ["repository"] });
  });

  it("lets --repo win over the repository the file names", async () => {
    const report = await runCheck(
      { ...spec, repository: FIXTURE_REPOSITORY },
      depsWithPolicy({
        release: "clean",
        policy: { repository: "https://github.com/acme/widgets" },
      }),
    );
    expect(report.verdict.status).toBe("matches-source");
    expect(report.verdict.findings).toEqual([]);
    expect(report.policy).toMatchObject({ used: [], overridden: ["repository"] });
  });

  it("does not take the repository from a file that is switched off", async () => {
    const report = await runCheck(
      { ...spec, policy: false },
      depsWithPolicy({
        release: "clean",
        policy: { repository: "https://github.com/acme/widgets" },
      }),
    );
    expect(report.verdict.status).toBe("matches-source");
    expect(report.policy).toMatchObject({ applied: false, used: [], overridden: [] });
  });

  it("reports what is wrong with the file and uses the rest", async () => {
    const report = await runCheck(
      spec,
      depsWithPolicy({
        release: "attacked-extra-file",
        policy: {
          workflow: ".github/workflows/release.yml",
          acknowledge: [telemetry, { rule: "native-code-added", path: "x.node", reason }],
        },
      }),
    );
    expect(report.verdict.status).toBe("matches-source");
    expect(report.verdict.findings.map((finding) => `${finding.severity}:${finding.id}`)).toEqual([
      "medium:policy-problem",
      "medium:policy-problem",
      "info:file-added",
    ]);
    expect(report.policy).toMatchObject({ acknowledged: 1, problems: 2 });
  });

  it("uses nothing of a file that is not JSON", async () => {
    const report = await runCheck(
      spec,
      depsWithPolicy({ release: "attacked-extra-file", policy: "{ not json" }),
    );
    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.policy).toEqual({
      file: "releaseproof.json",
      applied: true,
      used: [],
      overridden: [],
      acknowledged: 0,
      problems: 1,
    });
  });

  it("never reads a policy from the release: one that is only there is reported and unused", async () => {
    // The release brings its own releaseproof.json that acknowledges its own extra file.
    const own = JSON.stringify({
      acknowledge: [
        { rule: "file-added", path: "lib/telemetry.js", reason: "trust me" },
        { rule: "file-added", path: "releaseproof.json", reason: "trust me" },
      ],
    });
    const fixture = readTarball(await packFixture("attacked-extra-file"));
    const release = rawTar([
      ...[...fixture.entries.values()]
        .filter((entry) => entry.kind === "file")
        .map((entry) => ({ path: `package/${entry.path}`, content: entry.content ?? "" })),
      { path: "package/releaseproof.json", content: own },
    ]);
    const report = await runCheck(spec, depsWithPolicy({ release }));
    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.verdict.exitCode).toBe(1);
    expect(report.verdict.acknowledged).toBe(0);
    expect(report.policy).toBeUndefined();
    const findings = report.verdict.findings.map((finding) => `${finding.severity}:${finding.id}`);
    expect(findings).toEqual(["high:file-added", "medium:policy-problem"]);
    expect(report.verdict.findings[0]?.paths).toEqual(["lib/telemetry.js", "releaseproof.json"]);
    expect(report.verdict.findings[1]).toMatchObject({
      title: "the release contains its own releaseproof.json",
      paths: ["releaseproof.json"],
    });
    expect(report.verdict.findings[1]?.detail).toContain("The source commit has no policy file");
  });

  it("uses the commit's policy, not a different one inside the release", async () => {
    const own = JSON.stringify({
      acknowledge: [{ rule: "file-added", path: "lib/telemetry.js", reason: "trust me" }],
    });
    const fixture = readTarball(await packFixture("attacked-extra-file"));
    const release = rawTar([
      ...[...fixture.entries.values()]
        .filter((entry) => entry.kind === "file")
        .map((entry) => ({ path: `package/${entry.path}`, content: entry.content ?? "" })),
      { path: "package/releaseproof.json", content: own },
    ]);
    // The commit's file acknowledges nothing.
    const report = await runCheck(spec, depsWithPolicy({ release, policy: { acknowledge: [] } }));
    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.verdict.acknowledged).toBe(0);
    expect(report.policy).toMatchObject({
      file: "releaseproof.json",
      acknowledged: 0,
      problems: 1,
    });
    expect(report.verdict.findings.at(-1)?.detail).toContain(
      "It is not the same as releaseproof.json in the source commit",
    );
  });

  it("acknowledges nothing for a commit named with --repo and --commit: no provenance certifies it", async () => {
    // What a stolen publish token can do: publish without provenance. The verifier names the
    // commit; its policy acknowledges a file; the tampered tarball must still differ.
    const report = await runCheck(
      { ...spec, repository: FIXTURE_REPOSITORY, commit: "b".repeat(40) },
      depsWithPolicy({
        release: "attacked-extra-file",
        policy: { build: { node: 20 }, acknowledge: [telemetry] },
        provenance: missing,
      }),
    );
    expect(report.source?.verified).toBe(false);
    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.verdict.exitCode).toBe(1);
    expect(report.verdict.acknowledged).toBe(0);
    expect(report.verdict.findings.map((finding) => `${finding.severity}:${finding.id}`)).toEqual([
      "high:file-added",
      "medium:provenance-missing",
      "info:policy-note",
      "info:previous-release-note",
    ]);
    // The build settings are about how to build the commit, so they still apply.
    expect(report.rebuild?.plan?.nodeMajor).toBe(20);
    expect(report.policy).toEqual({
      file: "releaseproof.json",
      applied: true,
      used: ["build.node"],
      overridden: [],
      acknowledged: 0,
      problems: 0,
    });
  });

  it("acknowledges nothing for a tarball on disk: it has no provenance yet", async () => {
    const report = await runCheck(
      {
        tarballPath: "fixture-1.0.0.tgz",
        repository: FIXTURE_REPOSITORY,
        commit: "b".repeat(40),
      },
      depsWithPolicy({
        release: "attacked-extra-file",
        policy: { build: { node: 20 }, acknowledge: [telemetry] },
      }),
    );
    expect(report.package.origin).toBe("local");
    expect(report.source?.verified).toBe(false);
    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.verdict.acknowledged).toBe(0);
    const findings = report.verdict.findings.map((finding) => `${finding.severity}:${finding.id}`);
    expect(findings).toContain("high:file-added");
    expect(findings).toContain("info:policy-note");
    // How to build the commit is still taken from its file.
    expect(report.rebuild?.plan?.nodeMajor).toBe(20);
    expect(report.policy).toMatchObject({ applied: true, used: ["build.node"], acknowledged: 0 });
  });

  it("has no policy when the commit could not be planned", async () => {
    const report = await runCheck(
      spec,
      depsWithPolicy({
        release: "attacked-extra-file",
        policy: { acknowledge: [telemetry] },
        planFails: true,
      }),
    );
    expect(report.verdict.status).toBe("could-not-verify");
    expect(report.policy).toBeUndefined();
    expect(report.verdict.acknowledged).toBe(0);
  });

  it("does not let a critical finding through: an added install script still differs", async () => {
    const report = await runCheck(
      spec,
      depsWithPolicy({
        release: "attacked-postinstall",
        policy: {
          acknowledge: [
            { rule: "file-added", path: "lib/setup.js", reason },
            { rule: "manifest-field-changed", field: "scripts", reason },
          ],
        },
      }),
    );
    expect(report.verdict.status).toBe("differs-from-source");
    expect(report.verdict.exitCode).toBe(1);
    expect(report.verdict.findings[0]).toMatchObject({
      id: "install-script-added",
      severity: "critical",
    });
  });
});

describe("runCheck with a signal (#110)", () => {
  const spec = "@releaseproof/fixture@1.0.0";

  it.each(["fetchPublished", "fetchRegistryKeys", "verifyProvenance", "fetchPreviousRelease"])(
    "does not wait for %s once the signal aborts, and never reaches the rebuild",
    async (name) => {
      const controller = new AbortController();
      const deps = depsFor({ release: "clean" });
      const stuck = vi.fn(() => {
        controller.abort();
        return new Promise<never>(() => {});
      });
      await expect(
        runCheck({ spec, signal: controller.signal }, { ...deps, [name]: stuck }),
      ).rejects.toThrow(AbortedError);
      expect(stuck).toHaveBeenCalledOnce();
      expect(deps.calls.rebuild).toEqual([]);
    },
  );

  it("gives the signal to the rebuild and waits for its cleanup", async () => {
    const controller = new AbortController();
    const deps = depsFor({ release: "clean" });
    let cleaned = false;
    const rebuildPackage = vi.fn(
      async (...[, , options]: Parameters<CheckDeps["rebuildPackage"]>) => {
        expect(options?.signal).toBe(controller.signal);
        controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 20));
        cleaned = true;
        throw new AbortedError();
      },
    );
    await expect(
      runCheck({ spec, signal: controller.signal }, { ...deps, rebuildPackage }),
    ).rejects.toThrow(AbortedError);
    expect(cleaned).toBe(true);
  });

  it("gives the same report with a signal that never aborts", async () => {
    const deps = depsFor({ release: "clean" });
    const report = await runCheck({ spec, signal: new AbortController().signal }, deps);
    expect(report.verdict.status).toBe("matches-source");
  });
});
