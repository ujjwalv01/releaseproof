import { describe, expect, it } from "vitest";
import type { CheckReport } from "../check/run.js";
import type { SourceHistory } from "../rebuild/history.js";
import { formatReport } from "./text.js";

const commit = "7d2900eca1c22b3f87c13987c8d4b7c9a29b733a";

function report(overrides: Partial<CheckReport> = {}): CheckReport {
  return {
    reportVersion: 1,
    package: {
      name: "sigstore",
      version: "5.0.0",
      origin: "published",
      registry: "https://registry.npmjs.org/",
      sha256: "5e7b6a1c0d2f4e8a9b3c5d7f1a2b4c6d8e0f1a3b5c7d9e1f2a4b6c8d0e2f4a6b",
      sha512:
        "849a897e81bf7b8a8541a6ae40bd3473a27a16b1cb0462ad905bd6dc96d34881053a12eb4a375233f81677fc9439f628fe0b0445e8535c60b5559597fbd5f80e",
      files: 9,
    },
    provenance: {
      status: "verified",
      problems: [],
      warnings: [],
      mismatches: [],
      publishAttestation: { status: "verified" },
      source: {
        repository: "https://github.com/sigstore/sigstore-js",
        commit,
        ref: "refs/heads/main",
        workflowPath: ".github/workflows/release.yml",
        trigger: "push",
        runnerEnvironment: "github-hosted",
      },
    },
    source: { repository: "https://github.com/sigstore/sigstore-js", commit, verified: true },
    rebuild: {
      status: "ok",
      image: "node:22-bookworm",
      toolVersion: "npm 10.9.9",
      plan: {
        packageDir: "packages/client",
        manager: "npm",
        nodeMajor: 22,
        nodeSource: "default",
        buildSource: 'root "build" script',
        warnings: [],
      },
      stages: [],
      durationMs: 134_000,
    },
    diff: {
      matches: true,
      identical: 9,
      changed: [],
      onlyInRelease: [],
      onlyInRebuild: [],
      permissionDifferences: 0,
      problems: { release: [], rebuild: [] },
    },
    verdict: {
      status: "matches-source",
      exitCode: 0,
      summary: "MATCHES SOURCE: 9 files identical to a clean build of sigstore/sigstore-js@7d2900e",
      reasons: ["9 files identical to a clean build of sigstore/sigstore-js@7d2900e"],
      findings: [],
      counts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
    },
    durationMs: 150_000,
    ...overrides,
  };
}

describe("formatReport: the previous release (#162)", () => {
  const source = report().provenance.source as NonNullable<CheckReport["provenance"]["source"]>;

  it("has no Previous row when the previous release was not looked at", () => {
    expect(formatReport(report())).not.toContain("Previous");
  });

  it("says what built the previous release, between the provenance and the rebuild", () => {
    const text = formatReport(
      report({
        previous: { status: "found", version: "4.1.1", provenance: "verified", source },
      }),
    );
    expect(text).toContain(
      "Previous     4.1.1, built from sigstore/sigstore-js (workflow .github/workflows/release.yml, trigger push)\n",
    );
    expect(text.indexOf("Provenance")).toBeLessThan(text.indexOf("Previous"));
    expect(text.indexOf("Previous")).toBeLessThan(text.indexOf("Rebuild"));
  });

  it.each([
    [{ status: "first-release" }, "none, this is the first release"],
    [
      { status: "unavailable", problem: "HTTP 503" },
      "not compared; see previous-release-note below",
    ],
    [{ status: "found", version: "4.1.1", provenance: "missing" }, "4.1.1, provenance missing"],
    [
      {
        status: "found",
        version: "4.1.1",
        provenance: "verified",
        source: { ...source, workflowPath: undefined, trigger: undefined },
      },
      "4.1.1, built from sigstore/sigstore-js",
    ],
  ] as Array<[NonNullable<CheckReport["previous"]>, string]>)(
    "describes %j",
    (previous, expected) => {
      expect(formatReport(report({ previous }))).toContain(`Previous     ${expected}\n`);
    },
  );
});

describe("formatReport: the policy file of the source (#244)", () => {
  const policy = {
    file: "releaseproof.json",
    applied: true,
    used: [] as string[],
    overridden: [] as string[],
    acknowledged: 0,
    problems: 0,
  };

  it("has no Policy row when the commit has no policy file", () => {
    expect(formatReport(report())).not.toContain("Policy");
  });

  it("says what was taken from the file, between the rebuild and the files", () => {
    const text = formatReport(
      report({
        policy: {
          ...policy,
          used: ["repository", "build.command", "build.node", "acknowledge"],
          acknowledged: 2,
        },
      }),
    );
    expect(text).toContain(
      "Policy       releaseproof.json in the source: sets the expected repository, build command, Node.js version; acknowledges 2 findings\n",
    );
    expect(text.indexOf("Rebuild")).toBeLessThan(text.indexOf("Policy"));
    expect(text.indexOf("Policy")).toBeLessThan(text.indexOf("Files"));
  });

  it("says when options replaced its settings, and when it has problems", () => {
    const text = formatReport(
      report({
        policy: {
          ...policy,
          file: "packages/client/releaseproof.json",
          overridden: ["build.command", "build.node"],
          acknowledged: 1,
          problems: 2,
        },
      }),
    );
    expect(text).toContain(
      "Policy       packages/client/releaseproof.json in the source: sets nothing; acknowledges 1 finding\n" +
        "             your options replace its build command, Node.js version\n" +
        "             2 problems with the file; see policy-problem below\n",
    );
  });

  it("says when the file was found and not used", () => {
    expect(formatReport(report({ policy: { ...policy, applied: false } }))).toContain(
      "Policy       releaseproof.json in the source, not used (--no-policy)\n",
    );
  });

  it("marks an acknowledged finding with what it was", () => {
    const text = formatReport(
      report({
        verdict: {
          status: "matches-source",
          exitCode: 0,
          summary: "MATCHES SOURCE: 9 files identical, and 1 acknowledged difference",
          reasons: ["9 files identical"],
          findings: [
            {
              id: "file-added",
              severity: "info",
              title: "1 file not produced by the source",
              detail:
                "These files are in the release. Acknowledged by releaseproof.json in the source (was high): dist/build-info.json (written by release.yml).",
              paths: ["dist/build-info.json"],
              acknowledged: {
                severity: "high",
                reasons: { "dist/build-info.json": "written by release.yml" },
              },
            },
            { id: "rebuild-note", severity: "info", title: "a note", detail: "a note" },
          ],
          counts: { critical: 0, high: 0, medium: 0, low: 0, info: 2 },
          acknowledged: 1,
        },
      }),
    );
    expect(text).toContain("  INFO      file-added (acknowledged, was high)\n");
    expect(text).toContain("(was high): dist/build-info.json (written by release.yml).\n");
    // A finding that was not acknowledged keeps its plain heading.
    expect(text).toContain("  INFO      rebuild-note\n");
  });
});

describe("formatReport", () => {
  it("prints the risky lines of a changed file before the patches of file-changed", () => {
    const text = formatReport(
      report({
        verdict: {
          status: "differs-from-source",
          exitCode: 1,
          summary: "DIFFERS FROM SOURCE: files differ",
          reasons: ["files differ"],
          findings: [
            {
              id: "suspicious-code-added",
              severity: "high",
              title: "risky code added to lib/index.js: runs commands",
              detail:
                "line 42: child_process (runs commands). These lines are in the release but not in a clean build of the source.",
              paths: ["lib/index.js"],
            },
            {
              id: "file-changed",
              severity: "high",
              title: "1 file differ from the source",
              detail: "The content is not what a clean build of the source produces.",
              paths: ["lib/index.js"],
              evidence: { patches: { "lib/index.js": "---\n+++\n@@ -1 +1,2 @@\n one\n+two\n" } },
            },
          ],
          counts: { critical: 0, high: 2, medium: 0, low: 0, info: 0 },
        },
      }),
    );
    const pointer = text.indexOf("HIGH      suspicious-code-added");
    const patch = text.indexOf("--- lib/index.js");
    expect(pointer).toBeGreaterThan(-1);
    expect(patch).toBeGreaterThan(pointer);
    expect(text).toContain("            line 42: child_process (runs commands).");
    // The path is in the title, so it is not listed a second time under that finding.
    const ownLines = text.slice(pointer, text.indexOf("HIGH      file-changed"));
    expect(ownLines).not.toMatch(/^ {14}lib\/index\.js$/m);
  });

  it("says that a skipped rebuild was not run and that nothing was compared", () => {
    const text = formatReport(
      report({
        rebuild: { status: "skipped", stages: [], durationMs: 0 },
        diff: undefined,
        verdict: {
          status: "could-not-verify",
          exitCode: 2,
          summary:
            "COULD NOT VERIFY: the rebuild was skipped (--no-rebuild): provenance is verified, and the files were not compared with the source",
          reasons: [
            "the rebuild was skipped (--no-rebuild): provenance is verified, and the files were not compared with the source",
          ],
          findings: [],
          counts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
        },
      }),
    );
    expect(text).toContain("Provenance   VERIFIED  sigstore/sigstore-js@7d2900e");
    expect(text).toContain("Rebuild      not run (--no-rebuild)\n");
    expect(text).toContain("Files        9 in the release; nothing to compare with\n");
    expect(text).toContain("Verdict: COULD NOT VERIFY: the rebuild was skipped (--no-rebuild)");
    expect(text).not.toMatch(/FAILED|MATCHES SOURCE|identical/);
  });

  it.each(["ok", "failed"] as const)("shows the image digest for a %s rebuild", (status) => {
    const imageDigest = `node@sha256:${"0123456789abcdef".repeat(4)}`;
    const input = report({
      rebuild: { ...report().rebuild, status, stages: [], imageDigest, durationMs: 1_000 },
    });
    const text = formatReport(input);
    expect(text).toContain("             image digest node@sha256:0123456789abcdef…\n");
    expect(text).not.toContain(imageDigest);
    expect(input.rebuild?.imageDigest).toBe(imageDigest);
    expect(JSON.parse(JSON.stringify(input)).rebuild.imageDigest).toBe(imageDigest);
  });

  it("omits the digest when Docker did not provide one", () => {
    expect(formatReport(report())).not.toContain("image digest");
    expect(formatReport(report({ rebuild: undefined }))).not.toContain("image digest");
  });

  it.each([
    [59_000, "(59s)"],
    [60_000, "(1m 0s)"],
    [3_599_000, "(59m 59s)"],
    [3_600_000, "(1h 0m 0s)"],
    [4_503_000, "(1h 15m 3s)"],
  ] as const)("formats a rebuild duration of %i ms as %s", (durationMs, expected) => {
    const rebuild = report().rebuild;
    if (!rebuild) {
      throw new Error("Test fixture must include a rebuild");
    }
    const input = report({
      rebuild: { ...rebuild, durationMs },
    });
    expect(formatReport(input)).toContain(`OK ${expected}`);
  });

  it("rounds across the hour boundary before formatting", () => {
    const rebuild = report().rebuild;
    if (!rebuild) {
      throw new Error("Test fixture must include a rebuild");
    }
    const input = report({ rebuild: { ...rebuild, durationMs: 3_599_600 } });

    expect(formatReport(input)).toContain("OK (1h 0m 0s)");
  });

  it("formats durations on failed rebuild rows", () => {
    const rebuild = report().rebuild;
    if (!rebuild) {
      throw new Error("Test fixture must include a rebuild");
    }
    const input = report({
      rebuild: { ...rebuild, status: "failed", durationMs: 4_503_000, failure: "build failed" },
    });

    expect(formatReport(input)).toContain("FAILED (1h 15m 3s)  build failed");
  });

  it("links the Rekor transparency log entry of a verified provenance", () => {
    const input = report();
    input.provenance.transparencyLog = { logIndex: "3310501741", integratedTime: "1792323552" };
    const text = formatReport(input);
    expect(text).toContain(
      "             log https://search.sigstore.dev/?logIndex=3310501741, integrated 2026-10-18T11:39:12.000Z\n",
    );
  });

  it("says when the provenance was found in Rekor rather than served by the registry", () => {
    const input = report();
    input.provenance.attestationSource = "rekor";
    expect(formatReport(input)).toContain(
      "             found in the Rekor transparency log; the registry hides it until approval\n",
    );
    expect(formatReport(report())).not.toContain("found in the Rekor");
  });

  it("prints no log line without a transparency log entry or with a malformed index", () => {
    expect(formatReport(report())).not.toContain("search.sigstore.dev");
    const odd = report();
    odd.provenance.transparencyLog = { logIndex: "12 OR 1=1", integratedTime: "1792323552" };
    expect(formatReport(odd)).not.toContain("search.sigstore.dev");
    const noTime = report();
    noTime.provenance.transparencyLog = { logIndex: "7", integratedTime: "soon" };
    expect(formatReport(noTime)).toContain("log https://search.sigstore.dev/?logIndex=7\n");
  });

  it("prints a compact, readable report for a match", () => {
    const text = formatReport(report());
    expect(text).toBe(`releaseproof check sigstore@5.0.0

Package      sigstore@5.0.0 (registry.npmjs.org), 9 files, sha512 849a897e81bf…
Provenance   VERIFIED  sigstore/sigstore-js@7d2900e on refs/heads/main
             workflow .github/workflows/release.yml, trigger push, github-hosted runner
Rebuild      OK (2m 14s)  node:22-bookworm, npm 10.9.9, build: root "build" script
Files        9 identical, 0 changed, 0 only in release, 0 only in rebuild

Findings     none

Verdict: MATCHES SOURCE: 9 files identical to a clean build of sigstore/sigstore-js@7d2900e
`);
  });

  it("names where the tarball came from: a registry host, a staged version or a local file", () => {
    const packageLine = (pkg: Partial<CheckReport["package"]>) =>
      formatReport(report({ package: { ...report().package, ...pkg } })).split("\n")[2];
    expect(packageLine({})).toBe(
      "Package      sigstore@5.0.0 (registry.npmjs.org), 9 files, sha512 849a897e81bf…",
    );
    expect(packageLine({ origin: "staged" })).toBe(
      "Package      sigstore@5.0.0 (registry.npmjs.org, staged), 9 files, sha512 849a897e81bf…",
    );
    expect(packageLine({ origin: "local", registry: undefined, file: "sigstore-5.0.0.tgz" })).toBe(
      "Package      sigstore@5.0.0 (local file sigstore-5.0.0.tgz), 9 files, sha512 849a897e81bf…",
    );
    expect(packageLine({ origin: "local", registry: undefined })).toBe(
      "Package      sigstore@5.0.0 (local file), 9 files, sha512 849a897e81bf…",
    );
  });

  it("prints the report of a local tarball: no provenance, a named source, one note", () => {
    const base = report();
    const sourceText = "sigstore/sigstore-js@7d2900e (named by you, not certified by provenance)";
    const text = formatReport(
      report({
        package: {
          name: "sigstore",
          version: "5.0.0",
          origin: "local",
          file: "sigstore-5.0.0.tgz",
          sha256: base.package.sha256,
          sha512: base.package.sha512,
          files: 9,
        },
        provenance: {
          status: "missing",
          problems: ["a local tarball has no provenance"],
          warnings: [],
          mismatches: [],
          publishAttestation: { status: "missing" },
        },
        source: { repository: "https://github.com/sigstore/sigstore-js", commit, verified: false },
        verdict: {
          status: "matches-source",
          exitCode: 0,
          summary: `MATCHES SOURCE: 9 files identical to a clean build of ${sourceText}`,
          reasons: [
            `9 files identical to a clean build of ${sourceText}`,
            "1 lower-severity note(s) to read",
          ],
          findings: [
            {
              id: "provenance-missing",
              severity: "info",
              title: "no provenance",
              detail:
                "A tarball on disk has no provenance: it is created when the package is published.",
            },
          ],
          counts: { critical: 0, high: 0, medium: 0, low: 0, info: 1 },
        },
      }),
    );
    expect(text).toBe(`releaseproof check sigstore@5.0.0

Package      sigstore@5.0.0 (local file sigstore-5.0.0.tgz), 9 files, sha512 849a897e81bf…
Provenance   MISSING  a local tarball has no provenance
Rebuild      OK (2m 14s)  node:22-bookworm, npm 10.9.9, build: root "build" script
             from sigstore/sigstore-js@7d2900e as given by --repo/--commit
Files        9 identical, 0 changed, 0 only in release, 0 only in rebuild

Findings     1 (1 info)
  INFO      provenance-missing
            no provenance
            A tarball on disk has no provenance: it is created when the package is published.

Verdict: MATCHES SOURCE: 9 files identical to a clean build of ${sourceText}
         1 lower-severity note(s) to read
`);
  });

  it("lists findings with paths and truncated patches, most severe first", () => {
    const patch = [
      "--- rebuild/lib/greet.js",
      "+++ release/lib/greet.js",
      "@@ -1,3 +1,4 @@",
      " a",
      "+  const beacon = 1;",
      " b",
    ].join("\n");
    const text = formatReport(
      report({
        diff: {
          matches: false,
          identical: 4,
          changed: [{ path: "lib/greet.js", kind: "content" }],
          onlyInRelease: [{ path: "lib/setup.js", size: 42 }],
          onlyInRebuild: [],
          permissionDifferences: 1,
          problems: { release: [], rebuild: [] },
        },
        verdict: {
          status: "differs-from-source",
          exitCode: 1,
          summary:
            "DIFFERS FROM SOURCE: files differ from a clean build of sigstore/sigstore-js@7d2900e: 1 changed, 1 only in the release",
          reasons: [
            "files differ…",
            "1 critical and 2 high finding(s): install-script-added, file-added, file-changed",
          ],
          counts: { critical: 1, high: 2, medium: 0, low: 0, info: 0 },
          findings: [
            {
              id: "install-script-added",
              severity: "critical",
              title: 'install script added: "postinstall"',
              detail: "The release runs it on install.",
              paths: ["package.json"],
            },
            {
              id: "file-added",
              severity: "high",
              title: "1 file not produced by the source",
              detail: "In the release, not in a clean build.",
              paths: ["lib/setup.js"],
            },
            {
              id: "file-changed",
              severity: "high",
              title: "1 file differs from the source",
              detail: "Not what a clean build produces.",
              paths: ["lib/greet.js"],
              evidence: { patches: { "lib/greet.js": patch } },
            },
          ],
        },
      }),
      { maxPatchLines: 2 },
    );
    expect(text).toContain(
      "Files        4 identical, 1 changed, 1 only in release, 0 only in rebuild, 1 with different permissions (ignored)",
    );
    expect(text).toContain("Findings     3 (1 critical, 2 high)");
    expect(text).toContain(
      '  CRITICAL  install-script-added\n            install script added: "postinstall"\n            The release runs it on install.\n',
    );
    expect(text).toContain(
      "  HIGH      file-added\n            1 file not produced by the source\n            In the release, not in a clean build.\n              lib/setup.js\n",
    );
    expect(text).toContain(
      "            --- lib/greet.js\n            @@ -1,3 +1,4 @@\n             a\n            … 2 more lines (see --json)\n",
    );
    expect(text).toContain("\nVerdict: DIFFERS FROM SOURCE: files differ");
    expect(text).toContain("\n         1 critical and 2 high finding(s)");
  });

  it("omits diff body lines when maxPatchLines is 0 and omits truncation when maxPatchLines covers the patch", () => {
    const patch = [
      "--- rebuild/lib/greet.js",
      "+++ release/lib/greet.js",
      "@@ -1,3 +1,4 @@",
      " a",
      "+  const beacon = 1;",
      " b",
    ].join("\n");
    const sample = report({
      verdict: {
        status: "differs-from-source",
        exitCode: 1,
        summary: "DIFFERS FROM SOURCE",
        reasons: ["files differ"],
        counts: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
        findings: [
          {
            id: "file-changed",
            severity: "high",
            title: "1 file differs from the source",
            detail: "Not what a clean build produces.",
            paths: ["lib/greet.js"],
            evidence: { patches: { "lib/greet.js": patch } },
          },
        ],
      },
    });

    const zero = formatReport(sample, { maxPatchLines: 0 });
    expect(zero).toContain("            --- lib/greet.js\n            … 4 lines (see --json)\n");
    expect(zero).not.toContain("@@ -1,3 +1,4 @@");

    const full = formatReport(sample, { maxPatchLines: 100 });
    expect(full).toContain(
      "            --- lib/greet.js\n            @@ -1,3 +1,4 @@\n             a\n            +  const beacon = 1;\n             b\n",
    );
    expect(full).not.toContain("more lines");
    expect(full).not.toContain("see --json");
  });

  it("explains a could-not-verify with the failing stage's output", () => {
    const text = formatReport(
      report({
        provenance: {
          status: "missing",
          problems: ["the registry has no attestations for this version"],
          warnings: [],
          mismatches: [],
          publishAttestation: { status: "missing" },
        },
        source: { repository: "https://github.com/o/r", commit: "b".repeat(40), verified: false },
        rebuild: {
          status: "failed",
          failure: "install stage exited with code 1",
          stages: [
            {
              stage: "install",
              image: "node:22-bookworm",
              network: "bridge",
              exitCode: 1,
              timedOut: false,
              durationMs: 5000,
              output: "npm ERR! code ERESOLVE\nnpm ERR! could not resolve",
            },
          ],
          durationMs: 9000,
        },
        diff: undefined,
        verdict: {
          status: "could-not-verify",
          exitCode: 2,
          summary: "COULD NOT VERIFY: the rebuild failed: install stage exited with code 1",
          reasons: ["the rebuild failed: install stage exited with code 1"],
          findings: [],
          counts: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
        },
      }),
    );
    expect(text).toContain(
      "Provenance   MISSING  the registry has no attestations for this version",
    );
    expect(text).toContain(
      "Rebuild      FAILED (9s)  install stage exited with code 1\n             last output of the install stage:\n               npm ERR! code ERESOLVE\n               npm ERR! could not resolve\n",
    );
    expect(text).toContain("Files        9 in the release; nothing to compare with");
    expect(text).toContain("Verdict: COULD NOT VERIFY");
  });

  it("prints the kept Docker volume under Rebuild when rebuild.volume is set", () => {
    const text = formatReport(
      report({
        rebuild: {
          status: "ok",
          image: "node:22-bookworm",
          stages: [],
          durationMs: 1200,
          volume: "releaseproof-1a2b3c4d5e6f",
        },
      }),
    );
    expect(text).toContain(
      "volume releaseproof-1a2b3c4d5e6f kept; inspect: docker run --rm -it -v releaseproof-1a2b3c4d5e6f:/work node:22-bookworm bash; remove: docker volume rm releaseproof-1a2b3c4d5e6f",
    );

    const withoutVol = formatReport(report());
    expect(withoutVol).not.toContain("docker volume rm");
  });

  describe("History row", () => {
    const history = { commit: "b".repeat(40), defaultBranch: "main", branches: [], problems: [] };
    const textWith = (overrides: Partial<SourceHistory>) =>
      formatReport(
        report({
          rebuild: {
            status: "ok",
            stages: [],
            durationMs: 0,
            history: { ...history, tags: [], ...overrides },
          },
        }),
      );

    it("says where the commit is, naming the tag of this version first", () => {
      expect(textWith({ onDefaultBranch: true, tags: ["a@5.0.0", "sigstore@5.0.0"] })).toContain(
        "\nHistory      the commit is on main, tag sigstore@5.0.0\nRebuild ",
      );
      expect(textWith({ onDefaultBranch: false, branches: ["release/v1"] })).toContain(
        "\nHistory      the commit is not on main, no tag, on release/v1\n",
      );
      expect(
        textWith({
          onDefaultBranch: undefined,
          defaultBranch: undefined,
          problems: ["refs-unreadable", "default-branch-unreadable"],
        }),
      ).toContain("\nHistory      not known whether the commit is on the default branch\n");
    });

    it("is absent when nobody looked", () => {
      expect(formatReport(report())).not.toContain("History");
    });
  });

  it("does not blame the history stage for a failed rebuild", () => {
    const stage = { image: "node:22-bookworm", network: "bridge" as const, timedOut: false };
    const text = formatReport(
      report({
        rebuild: {
          status: "failed",
          failure: "package x was not found in the repository at this commit",
          stages: [
            { ...stage, stage: "clone", exitCode: 0, durationMs: 1, output: "" },
            { ...stage, stage: "history", exitCode: 1, durationMs: 1, output: "fatal: no" },
          ],
          durationMs: 0,
        },
      }),
    );
    expect(text).not.toContain("last output");
  });
});
