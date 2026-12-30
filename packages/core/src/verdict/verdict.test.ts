import { describe, expect, it } from "vitest";
import { FIXTURE_REPOSITORY, verifiedProvenance } from "../../test/context.js";
import { packFixture } from "../../test/tarballs.js";
import { compareTarballs } from "../diff/compare.js";
import { readTarball } from "../diff/tarball.js";
import { parsePolicy } from "../policy/policy.js";
import type { RebuildResult } from "../rebuild/run.js";
import type { SourceRef } from "../rebuild/source.js";
import type { PolicyContext } from "../rules/types.js";
import { buildVerdict, type VerdictInput } from "./verdict.js";

const source: SourceRef = {
  repository: FIXTURE_REPOSITORY,
  commit: "a".repeat(40),
  verified: true,
};
const artifact = {
  name: "@releaseproof/fixture",
  version: "1.0.0",
  origin: { kind: "published" as const, registry: "https://registry.npmjs.org/" },
  hints: {},
};

function okRebuild(overrides: Partial<RebuildResult> = {}): RebuildResult {
  return { status: "ok", source, stages: [], volume: "v", ...overrides };
}

async function inputFor(
  release: string,
  rebuilt: string | null,
  overrides: Partial<VerdictInput> = {},
): Promise<VerdictInput> {
  const releaseTarball = readTarball(await packFixture(release));
  const rebuiltTarball = rebuilt ? readTarball(await packFixture(rebuilt)) : undefined;
  return {
    artifact,
    provenance: verifiedProvenance(),
    source,
    rebuild: rebuilt ? okRebuild() : undefined,
    release: releaseTarball,
    rebuilt: rebuiltTarball,
    diff: rebuiltTarball ? compareTarballs(releaseTarball, rebuiltTarball) : undefined,
    expectations: {},
    ...overrides,
  };
}

describe("buildVerdict", () => {
  it("matches when the rebuild is identical and nothing is high or critical", async () => {
    const verdict = buildVerdict(await inputFor("clean", "clean"));
    expect(verdict.status).toBe("matches-source");
    expect(verdict.exitCode).toBe(0);
    expect(verdict.summary).toBe(
      "MATCHES SOURCE: 5 files identical to a clean build of ujjwalv01/releaseproof@aaaaaaa",
    );
    expect(verdict.findings).toEqual([]);
  });

  it("differs when files differ, with the findings explaining why", async () => {
    const verdict = buildVerdict(await inputFor("attacked-postinstall", "clean"));
    expect(verdict.status).toBe("differs-from-source");
    expect(verdict.exitCode).toBe(1);
    expect(verdict.summary).toMatch(
      /^DIFFERS FROM SOURCE: files differ from a clean build of ujjwalv01\/releaseproof@aaaaaaa: 1 changed, 1 only in the release/,
    );
    expect(verdict.reasons[1]).toMatch(
      /1 critical and 1 high finding\(s\): install-script-added, file-added/,
    );
    expect(verdict.counts).toMatchObject({ critical: 1, high: 1 });
  });

  it("differs on a blocking finding even when every file matches", async () => {
    const provenance = verifiedProvenance({
      mismatches: [{ field: "commit", certificate: "a".repeat(40), predicate: "0".repeat(40) }],
    });
    const verdict = buildVerdict(await inputFor("clean", "clean", { provenance }));
    expect(verdict.status).toBe("differs-from-source");
    expect(verdict.summary).toBe(
      "DIFFERS FROM SOURCE: 1 critical and 0 high finding(s): provenance-claim-mismatch",
    );
  });

  it("cannot verify without a source, and says what provenance said", async () => {
    const provenance = verifiedProvenance({
      status: "missing",
      problems: ["no attestations"],
      source: undefined,
    });
    const verdict = buildVerdict(
      await inputFor("attacked-postinstall", null, { provenance, source: undefined }),
    );
    expect(verdict.status).toBe("could-not-verify");
    expect(verdict.exitCode).toBe(2);
    expect(verdict.summary).toBe(
      "COULD NOT VERIFY: no source to rebuild from: provenance is missing (no attestations) and no --repo/--commit was given",
    );
    // Findings that need attention regardless are still listed.
    expect(verdict.findings.map((f) => f.id)).toEqual([
      "install-script-present",
      "provenance-missing",
    ]);
  });

  it("cannot verify when the rebuild failed or the release is unreadable", async () => {
    const failed = buildVerdict(
      await inputFor("clean", null, {
        rebuild: okRebuild({ status: "failed", failure: "install stage exited with code 1" }),
      }),
    );
    expect(failed.status).toBe("could-not-verify");
    expect(failed.summary).toBe(
      "COULD NOT VERIFY: the rebuild failed: install stage exited with code 1",
    );

    const garbage = buildVerdict({
      ...(await inputFor("clean", "clean")),
      release: readTarball(Buffer.from("not a tarball")),
    });
    expect(garbage.status).toBe("could-not-verify");
    expect(garbage.summary).toMatch(/^COULD NOT VERIFY: the release tarball could not be read/);
  });

  it("matches from a user-named source but says it was not certified", async () => {
    const provenance = verifiedProvenance({
      status: "missing",
      problems: ["no attestations"],
      source: undefined,
    });
    const named: SourceRef = { ...source, verified: false };
    const verdict = buildVerdict(
      await inputFor("clean", "clean", {
        provenance,
        source: named,
        rebuild: okRebuild({ source: named }),
      }),
    );
    expect(verdict.status).toBe("matches-source");
    expect(verdict.summary).toBe(
      "MATCHES SOURCE: 5 files identical to a clean build of ujjwalv01/releaseproof@aaaaaaa (named by you, not certified by provenance)",
    );
    expect(verdict.reasons).toContain("1 lower-severity note(s) to read");
    expect(verdict.findings.map((f) => `${f.severity}:${f.id}`)).toEqual([
      "medium:provenance-missing",
    ]);
  });
  describe("when the rebuild was skipped on request (--no-rebuild)", () => {
    it("cannot verify, and says what the provenance is", async () => {
      const verdict = buildVerdict(await inputFor("clean", null, { rebuildSkipped: true }));
      expect(verdict.status).toBe("could-not-verify");
      expect(verdict.exitCode).toBe(2);
      expect(verdict.reasons).toEqual([
        "the rebuild was skipped (--no-rebuild): provenance is verified, and the files were not compared with the source",
      ]);
    });

    it("cannot verify even if a matching rebuild and diff are handed in", async () => {
      const verdict = buildVerdict(await inputFor("clean", "clean", { rebuildSkipped: true }));
      expect(verdict.status).toBe("could-not-verify");
      expect(verdict.exitCode).toBe(2);
      expect(verdict.summary).toMatch(/^COULD NOT VERIFY: the rebuild was skipped/);
    });

    it("lists blocking findings as needing attention regardless", async () => {
      const verdict = buildVerdict(
        await inputFor("clean", null, {
          rebuildSkipped: true,
          expectations: { repository: "https://github.com/someone/else" },
        }),
      );
      expect(verdict.exitCode).toBe(2);
      expect(verdict.reasons).toEqual([
        "the rebuild was skipped (--no-rebuild): provenance is verified, and the files were not compared with the source",
        "1 finding(s) need attention regardless: provenance-repository-unexpected",
      ]);
    });

    it("puts an unreadable release tarball first", async () => {
      const input = await inputFor("clean", null, { rebuildSkipped: true });
      const verdict = buildVerdict({
        ...input,
        release: { ...input.release, entries: new Map(), problems: ["not a gzip archive"] },
      });
      expect(verdict.summary).toBe(
        "COULD NOT VERIFY: the release tarball could not be read: not a gzip archive",
      );
      expect(verdict.reasons[1]).toMatch(/^the rebuild was skipped/);
    });
  });
});

describe("buildVerdict with a policy file in the source (#244)", () => {
  const reason = "written by release.yml after the build";
  const policyWith = (acknowledge: unknown[], overrides: Partial<PolicyContext> = {}) => {
    const read = parsePolicy(JSON.stringify({ acknowledge }));
    expect(read.problems).toEqual([]);
    return {
      policy: {
        file: "releaseproof.json",
        applied: true,
        certified: true,
        text: undefined,
        problems: [],
        acknowledge: read.policy.acknowledge,
        ...overrides,
      } satisfies PolicyContext,
    };
  };
  const telemetry = { rule: "file-added", path: "lib/telemetry.js", reason };

  it("matches when the only difference is acknowledged, and says so", async () => {
    const verdict = buildVerdict(
      await inputFor("attacked-extra-file", "clean", policyWith([telemetry])),
    );
    expect(verdict.status).toBe("matches-source");
    expect(verdict.exitCode).toBe(0);
    expect(verdict.summary).toBe(
      "MATCHES SOURCE: 5 files identical to a clean build of ujjwalv01/releaseproof@aaaaaaa, and 1 acknowledged difference (releaseproof.json in the source)",
    );
    expect(verdict.acknowledged).toBe(1);
    expect(verdict.counts).toEqual({ critical: 0, high: 0, medium: 0, low: 0, info: 1 });
    expect(verdict.findings[0]).toMatchObject({
      id: "file-added",
      severity: "info",
      acknowledged: { severity: "high", reasons: { "lib/telemetry.js": reason } },
    });
    expect(verdict.reasons[1]).toBe("1 lower-severity note(s) to read");
  });

  it("does not acknowledge anything for a commit that provenance does not certify", async () => {
    const named = { ...source, verified: false };
    const verdict = buildVerdict(
      await inputFor("attacked-extra-file", "clean", {
        ...policyWith([telemetry], { certified: false }),
        source: named,
        rebuild: okRebuild({ source: named }),
        provenance: verifiedProvenance({
          status: "missing",
          problems: ["no attestations"],
          source: undefined,
        }),
      }),
    );
    expect(verdict.status).toBe("differs-from-source");
    expect(verdict.exitCode).toBe(1);
    expect(verdict.acknowledged).toBe(0);
    expect(verdict.findings.map((finding) => `${finding.severity}:${finding.id}`)).toEqual([
      "high:file-added",
      "medium:provenance-missing",
      "info:policy-note",
    ]);
  });

  it("differs as before without the policy, with it switched off, or with another path", async () => {
    for (const overrides of [
      {},
      policyWith([telemetry], { applied: false }),
      policyWith([{ ...telemetry, path: "lib/other.js" }]),
    ]) {
      const verdict = buildVerdict(await inputFor("attacked-extra-file", "clean", overrides));
      expect(verdict.status).toBe("differs-from-source");
      expect(verdict.exitCode).toBe(1);
      expect(verdict.acknowledged).toBe(0);
      expect(verdict.summary).toBe(
        "DIFFERS FROM SOURCE: files differ from a clean build of ujjwalv01/releaseproof@aaaaaaa: 1 only in the release",
      );
    }
  });

  // The acceptance criterion: critical findings cannot be acknowledged.
  it.each([
    ["attacked-postinstall", "clean", "install-script-added", "lib/setup.js"],
    ["attacked-binary", "clean", "native-code-added", "build/Release/native.node"],
    ["attacked-binding-gyp", "clean", "native-code-added", "binding.gyp"],
    ["attacked-obfuscated", "clean", "obfuscated-code-added", "lib/loader.js"],
  ])("still differs for %s: %s stays critical", async (release, rebuilt, critical, path) => {
    const verdict = buildVerdict(
      await inputFor(release, rebuilt, policyWith([{ rule: "file-added", path, reason }])),
    );
    expect(verdict.status).toBe("differs-from-source");
    expect(verdict.exitCode).toBe(1);
    expect(verdict.counts.critical).toBe(1);
    expect(verdict.findings[0]).toMatchObject({ id: critical, severity: "critical" });
    expect(verdict.findings[0]?.acknowledged).toBeUndefined();
    // The file itself was acknowledged; that changes nothing about the verdict.
    expect(verdict.acknowledged).toBe(1);
    expect(verdict.reasons.join(" ")).toContain(`1 critical and 0 high finding(s): ${critical}`);
  });

  it("still differs for a swapped native addon whose change is acknowledged", async () => {
    const verdict = buildVerdict(
      await inputFor(
        "attacked-native-swapped",
        "native-source",
        policyWith([{ rule: "file-changed", path: "build/Release/native.node", reason }]),
      ),
    );
    expect(verdict.status).toBe("differs-from-source");
    expect(verdict.summary).toBe(
      "DIFFERS FROM SOURCE: 1 critical and 0 high finding(s): native-code-added",
    );
  });

  it("differs when only some differences are acknowledged, and counts them", async () => {
    const release = readTarball(await packFixture("attacked-postinstall"));
    const rebuilt = readTarball(await packFixture("clean"));
    const verdict = buildVerdict({
      ...(await inputFor("attacked-postinstall", "clean")),
      release,
      rebuilt,
      diff: compareTarballs(release, rebuilt),
      ...policyWith([{ rule: "file-added", path: "lib/setup.js", reason }]),
    });
    expect(verdict.status).toBe("differs-from-source");
    expect(verdict.summary).toBe(
      "DIFFERS FROM SOURCE: files differ from a clean build of ujjwalv01/releaseproof@aaaaaaa: 1 changed, 1 only in the release (1 of them acknowledged by releaseproof.json in the source)",
    );
  });

  it("differs when another finding on an acknowledged file is still high", async () => {
    const verdict = buildVerdict(
      await inputFor(
        "attacked-minified",
        "clean",
        policyWith([{ rule: "file-added", path: "lib/vendor.min.js", reason }]),
      ),
    );
    expect(verdict.status).toBe("differs-from-source");
    expect(verdict.summary).toBe(
      "DIFFERS FROM SOURCE: 0 critical and 1 high finding(s): minified-code-added",
    );
  });

  it("cannot acknowledge a provenance finding into a match", async () => {
    const read = parsePolicy(
      JSON.stringify({
        acknowledge: [{ rule: "provenance-repository-unexpected", path: "package.json", reason }],
      }),
    );
    expect(read.policy.acknowledge).toEqual([]);
    const verdict = buildVerdict(
      await inputFor("clean", "clean", {
        expectations: { repository: "https://github.com/acme/widgets", repositoryFrom: "policy" },
        policy: {
          file: "releaseproof.json",
          applied: true,
          certified: true,
          text: undefined,
          problems: read.problems,
          acknowledge: read.policy.acknowledge,
        },
      }),
    );
    expect(verdict.status).toBe("differs-from-source");
    expect(verdict.findings.map((finding) => `${finding.severity}:${finding.id}`)).toEqual([
      "critical:provenance-repository-unexpected",
      "medium:policy-problem",
    ]);
  });

  it("reports problems with the file without letting them decide the verdict", async () => {
    const verdict = buildVerdict(
      await inputFor("clean", "clean", {
        policy: {
          file: "releaseproof.json",
          applied: true,
          certified: true,
          text: undefined,
          problems: ["is not valid JSON; nothing in it is used"],
          acknowledge: [],
        },
      }),
    );
    expect(verdict.status).toBe("matches-source");
    expect(verdict.counts.medium).toBe(1);
    expect(verdict.findings[0]?.id).toBe("policy-problem");
    expect(verdict.reasons[1]).toBe("1 lower-severity note(s) to read");
  });

  it("acknowledges nothing when the rebuild failed", async () => {
    const verdict = buildVerdict({
      ...(await inputFor("attacked-extra-file", null, policyWith([telemetry]))),
      rebuild: okRebuild({ status: "failed", failure: "build stage exited with code 1" }),
    });
    expect(verdict.status).toBe("could-not-verify");
    expect(verdict.acknowledged).toBe(0);
    expect(verdict.findings.map((finding) => finding.id)).not.toContain("policy-problem");
  });
});
