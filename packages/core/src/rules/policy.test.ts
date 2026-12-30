import { describe, expect, it } from "vitest";
import { fixtureContext, ruleContext } from "../../test/context.js";
import { rawTar } from "../../test/tarballs.js";
import { readTarball } from "../diff/tarball.js";
import { runRules } from "./index.js";
import { policyProblem, policyRules } from "./policy.js";
import { provenanceRules } from "./provenance.js";
import type { PolicyContext } from "./types.js";

function policy(overrides: Partial<PolicyContext> = {}): PolicyContext {
  return {
    file: "releaseproof.json",
    applied: true,
    certified: true,
    text: "{}",
    problems: [],
    acknowledge: [],
    ...overrides,
  };
}

function pack(files: Array<{ path: string; content: string }>) {
  return readTarball(rawTar(files.map((file) => ({ ...file, path: `package/${file.path}` }))));
}

const manifest = { path: "package.json", content: '{"name":"x","version":"1.0.0"}' };

describe("policyRules", () => {
  it("says nothing when no commit was inspected, or the file is fine", async () => {
    expect(policyRules(await fixtureContext("clean"))).toEqual([]);
    expect(policyRules(await fixtureContext("clean", "clean", { policy: policy() }))).toEqual([]);
    expect(
      policyRules(await fixtureContext("clean", "clean", { policy: policy({ file: undefined }) })),
    ).toEqual([]);
  });

  it("reports each problem of the file as a medium finding", async () => {
    const context = await fixtureContext("clean", "clean", {
      policy: policy({
        file: "packages/x/releaseproof.json",
        problems: ['unknown key "workflow"; this version of releaseproof does not use it', "b"],
      }),
    });
    const findings = policyRules(context);
    expect(findings).toEqual([
      policyProblem(
        "packages/x/releaseproof.json",
        'unknown key "workflow"; this version of releaseproof does not use it',
      ),
      policyProblem("packages/x/releaseproof.json", "b"),
    ]);
    expect(findings[0]).toMatchObject({
      id: "policy-problem",
      severity: "medium",
      title: 'policy file: unknown key "workflow"; this version of releaseproof does not use it',
    });
    expect(findings[0]?.detail).toContain("packages/x/releaseproof.json in the source commit");
    expect(findings[0]?.detail).toContain("can never make a release pass");
    // Medium does not block: a problem in the file is shown, and decides nothing by itself.
    expect(runRules(context).map((finding) => finding.severity)).toEqual(["medium", "medium"]);
  });

  describe("acknowledgements without verified provenance", () => {
    const acknowledge = [
      { rule: "file-added", kind: "path" as const, target: "a.js", reason: "r", index: 0 },
      { rule: "file-added", kind: "path" as const, target: "b.js", reason: "r", index: 1 },
    ];

    it("says that they were not used, as an info finding", async () => {
      const findings = policyRules(
        await fixtureContext("clean", "clean", {
          policy: policy({ certified: false, acknowledge }),
        }),
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        id: "policy-note",
        severity: "info",
        title: "the policy's acknowledged differences were not used: no verified provenance",
      });
      expect(findings[0]?.detail).toContain(
        "releaseproof.json in the source acknowledges 2 differences",
      );
      expect(findings[0]?.detail).toContain("named with --repo and --commit");
    });

    it("says nothing when the commit is certified, the list is empty, or the file is off", async () => {
      for (const overrides of [
        { certified: true, acknowledge },
        { certified: false, acknowledge: [] },
        { certified: false, acknowledge, applied: false },
        { certified: false, acknowledge, file: undefined },
      ]) {
        expect(
          policyRules(await fixtureContext("clean", "clean", { policy: policy(overrides) })),
        ).toEqual([]);
      }
    });
  });

  describe("a releaseproof.json inside the release", () => {
    const text = '{"acknowledge":[]}';
    const shipped = (content: string) => pack([manifest, { path: "releaseproof.json", content }]);

    it("is reported when the source commit has no policy file", () => {
      const release = shipped(text);
      const findings = policyRules(
        ruleContext(release, pack([manifest]), {
          policy: policy({ file: undefined, text: undefined }),
        }),
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        id: "policy-problem",
        severity: "medium",
        title: "the release contains its own releaseproof.json",
        paths: ["releaseproof.json"],
      });
      expect(findings[0]?.detail).toContain("The source commit has no policy file");
      expect(findings[0]?.detail).toContain("never read");
    });

    it("is reported when it is not the commit's file", () => {
      const release = shipped('{"acknowledge":[{"rule":"file-added","path":"x","reason":"r"}]}');
      const findings = policyRules(
        ruleContext(release, shipped(text), { policy: policy({ text }) }),
      );
      expect(findings.map((finding) => finding.title)).toEqual([
        "the release contains its own releaseproof.json",
      ]);
      expect(findings[0]?.detail).toContain(
        "It is not the same as releaseproof.json in the source commit. Only the commit's file is used.",
      );
    });

    it("is not reported when it is byte for byte the commit's file", () => {
      const release = shipped(text);
      expect(policyRules(ruleContext(release, release, { policy: policy({ text }) }))).toEqual([]);
    });

    it("is reported when policy files are switched off, too", () => {
      const release = shipped(text);
      const findings = policyRules(
        ruleContext(release, pack([manifest]), {
          policy: policy({ applied: false, file: undefined, text: undefined }),
        }),
      );
      expect(findings).toHaveLength(1);
    });

    it("is not looked for when no commit was inspected", () => {
      expect(policyRules(ruleContext(shipped(text), undefined))).toEqual([]);
    });
  });
});

describe("provenance-repository-unexpected from the policy file", () => {
  it("says that the source's own file names another repository", async () => {
    const findings = provenanceRules(
      await fixtureContext("clean", "clean", {
        expectations: { repository: "https://github.com/acme/widgets", repositoryFrom: "policy" },
        policy: policy({ file: "packages/x/releaseproof.json" }),
      }),
    );
    expect(findings.map((finding) => `${finding.severity}:${finding.id}`)).toEqual([
      "critical:provenance-repository-unexpected",
    ]);
    expect(findings[0]?.title).toBe(
      "built from https://github.com/ujjwalv01/releaseproof, not the repository its own policy file names",
    );
    expect(findings[0]?.detail).toContain(
      "packages/x/releaseproof.json in the source commit says releases are built from https://github.com/acme/widgets",
    );
    expect(findings[0]?.evidence).toEqual({
      certified: "https://github.com/ujjwalv01/releaseproof",
      expected: "https://github.com/acme/widgets",
      expectedBy: "policy",
    });
  });

  it("keeps the wording and the evidence for --repo as they were", async () => {
    const findings = provenanceRules(
      await fixtureContext("clean", "clean", {
        expectations: { repository: "https://github.com/acme/widgets" },
      }),
    );
    expect(findings[0]?.title).toBe(
      "built from https://github.com/ujjwalv01/releaseproof, not the repository you expected",
    );
    expect(findings[0]?.evidence).toEqual({
      certified: "https://github.com/ujjwalv01/releaseproof",
      expected: "https://github.com/acme/widgets",
    });
  });

  it("says nothing when the policy names the repository the release was built from", async () => {
    expect(
      provenanceRules(
        await fixtureContext("clean", "clean", {
          expectations: { repository: "ujjwalv01/releaseproof", repositoryFrom: "policy" },
          policy: policy(),
        }),
      ),
    ).toEqual([]);
  });
});
