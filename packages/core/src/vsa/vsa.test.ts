import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FIXTURE_REPOSITORY, verifiedProvenance } from "../../test/context.js";
import { packFixture } from "../../test/tarballs.js";
import { type CheckDeps, type CheckOptions, type CheckReport, runCheck } from "../check/run.js";
import { computeDigests } from "../fetch/digests.js";
import type { ProvenanceResult } from "../provenance/types.js";
import {
  buildVerificationSummary,
  formatVerificationSummary,
  IN_TOTO_STATEMENT_TYPE,
  VSA_LEVEL_MATCHES_SOURCE,
  VSA_LEVEL_PROVENANCE_VERIFIED,
  VSA_PREDICATE_TYPE,
  VSA_VERIFIER_ID,
} from "./vsa.js";

const root = new URL("../../../../", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, root), "utf8");
const schema = JSON.parse(read("docs/vsa.schema.json"));
const timeVerified = new Date("2026-12-29T00:10:52.345Z");
const statementSha256 = "5b".repeat(32);

/**
 * The part of JSON Schema that docs/vsa.schema.json uses, and nothing more: type, const,
 * enum, required, properties, additionalProperties: false, items, minItems, maxItems and
 * pattern. A keyword it does not know makes it throw, so the schema cannot grow past it.
 */
function schemaProblems(value: unknown, node: Record<string, unknown>, at = "$"): string[] {
  const known = new Set([
    "$schema",
    "title",
    "description",
    "type",
    "const",
    "enum",
    "required",
    "properties",
    "additionalProperties",
    "items",
    "minItems",
    "maxItems",
    "pattern",
  ]);
  for (const keyword of Object.keys(node)) {
    if (!known.has(keyword)) {
      throw new Error(`the test validator does not know "${keyword}" (at ${at})`);
    }
  }
  const problems: string[] = [];
  if ("const" in node && value !== node.const) {
    problems.push(`${at}: expected ${JSON.stringify(node.const)}`);
  }
  if (Array.isArray(node.enum) && !node.enum.includes(value)) {
    problems.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(node.enum)}`);
  }
  const isObject = typeof value === "object" && value !== null && !Array.isArray(value);
  const typeOk: Record<string, boolean> = {
    object: isObject,
    array: Array.isArray(value),
    string: typeof value === "string",
    integer: Number.isInteger(value),
    boolean: typeof value === "boolean",
  };
  if (typeof node.type === "string") {
    if (!(node.type in typeOk)) {
      throw new Error(`the test validator does not know type "${node.type}"`);
    }
    if (!typeOk[node.type]) {
      return [...problems, `${at}: not of type ${node.type}`];
    }
  }
  if (typeof node.pattern === "string" && typeof value === "string") {
    if (!new RegExp(node.pattern).test(value)) {
      problems.push(`${at}: ${JSON.stringify(value)} does not match ${node.pattern}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof node.minItems === "number" && value.length < node.minItems) {
      problems.push(`${at}: fewer than ${node.minItems} items`);
    }
    if (typeof node.maxItems === "number" && value.length > node.maxItems) {
      problems.push(`${at}: more than ${node.maxItems} items`);
    }
    if (node.items) {
      value.forEach((item, index) => {
        problems.push(
          ...schemaProblems(item, node.items as Record<string, unknown>, `${at}[${index}]`),
        );
      });
    }
  }
  if (isObject) {
    const object = value as Record<string, unknown>;
    const properties = (node.properties ?? {}) as Record<string, Record<string, unknown>>;
    for (const key of (node.required ?? []) as string[]) {
      if (!(key in object)) {
        problems.push(`${at}: "${key}" is missing`);
      }
    }
    for (const [key, entry] of Object.entries(object)) {
      const child = properties[key];
      if (child) {
        problems.push(...schemaProblems(entry, child, `${at}.${key}`));
      } else if (node.additionalProperties === false) {
        problems.push(`${at}: "${key}" is not allowed`);
      }
    }
  }
  return problems;
}

async function check(
  input: {
    release: string;
    rebuilt?: string;
    provenance?: ProvenanceResult;
    registry?: string;
    name?: string;
  },
  options: Partial<CheckOptions> = {},
): Promise<CheckReport> {
  const tarball = await packFixture(input.release);
  const name = input.name ?? "@releaseproof/fixture";
  const registry = input.registry ?? "https://registry.npmjs.org/";
  const deps: CheckDeps = {
    fetchPublished: async () => ({
      origin: { kind: "published", registry },
      name,
      version: "1.0.0",
      purl: `pkg:npm/${name.replace(/^@/, "%40")}@1.0.0`,
      tarball,
      digests: computeDigests(tarball),
      dist: {},
      hints: {},
      attestations: null,
    }),
    fetchStaged: async () => {
      throw new Error("unexpected staged fetch");
    },
    fetchLocal: async () => ({
      origin: { kind: "local", file: "fixture-1.0.0.tgz" },
      name,
      version: "1.0.0",
      purl: `pkg:npm/${name.replace(/^@/, "%40")}@1.0.0`,
      tarball,
      digests: computeDigests(tarball),
      dist: null,
      hints: {},
      attestations: null,
    }),
    fetchPreviousRelease: async () => ({
      version: "0.9.0",
      purl: "pkg:npm/%40releaseproof/fixture@0.9.0",
      sha512Hex: "0".repeat(128),
      attestations: null,
    }),
    fetchRegistryKeys: async () => [],
    verifyProvenance: async () =>
      input.provenance ??
      verifiedProvenance({
        statementSha256,
        transparencyLog: { logIndex: "1697019812", integratedTime: "1780347770" },
      }),
    findRekorProvenance: async () => {
      throw new Error("unexpected Rekor lookup");
    },
    rebuildPackage: async (source) => ({
      status: "ok",
      source,
      stages: [],
      volume: "v",
      tarball: await packFixture(input.rebuilt ?? "clean"),
    }),
  };
  return runCheck({ spec: `${name}@1.0.0`, toolVersion: "0.3.0", ...options }, deps);
}

const missing = verifiedProvenance({
  status: "missing",
  problems: ["no attestations"],
  source: undefined,
});

describe("buildVerificationSummary", () => {
  it("writes a PASSED statement for a release that matches its certified source", async () => {
    const report = await check({ release: "clean" });
    expect(report.verdict.status).toBe("matches-source");
    const tarball = await packFixture("clean");
    expect(buildVerificationSummary(report, { timeVerified })).toEqual({
      _type: "https://in-toto.io/Statement/v1",
      subject: [
        {
          name: "pkg:npm/%40releaseproof/fixture@1.0.0",
          digest: {
            sha256: computeDigests(tarball).sha256Hex,
            sha512: computeDigests(tarball).sha512Hex,
          },
        },
      ],
      predicateType: "https://slsa.dev/verification_summary/v1",
      predicate: {
        verifier: {
          id: "https://github.com/ujjwalv01/releaseproof",
          version: { releaseproof: "0.3.0" },
        },
        timeVerified: "2026-12-29T00:10:52Z",
        resourceUri: "pkg:npm/%40releaseproof/fixture@1.0.0",
        policy: { uri: "https://github.com/ujjwalv01/releaseproof/blob/v0.3.0/docs/rules.md" },
        inputAttestations: [
          {
            uri: "https://rekor.sigstore.dev/api/v1/log/entries?logIndex=1697019812",
            digest: { sha256: statementSha256 },
          },
        ],
        verificationResult: "PASSED",
        verifiedLevels: ["RELEASEPROOF_MATCHES_SOURCE", "RELEASEPROOF_PROVENANCE_VERIFIED"],
        releaseproof_verdict: "matches-source",
        releaseproof_reportVersion: 1,
        releaseproof_findings: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
        releaseproof_acknowledged: 0,
        releaseproof_source: {
          repository: FIXTURE_REPOSITORY,
          commit: "a".repeat(40),
          certifiedByProvenance: true,
        },
      },
    });
    expect(IN_TOTO_STATEMENT_TYPE).toBe("https://in-toto.io/Statement/v1");
    expect(VSA_PREDICATE_TYPE).toBe("https://slsa.dev/verification_summary/v1");
    expect(VSA_VERIFIER_ID).toBe("https://github.com/ujjwalv01/releaseproof");
  });

  // The mapping the issue asks for: PASSED only for MATCHES SOURCE.
  it("maps each of the three verdicts to a result, and never passes what could not be verified", async () => {
    const matches = await check({ release: "clean" });
    const differs = await check({ release: "attacked-postinstall" });
    const unverifiable = await check({ release: "clean", provenance: missing });
    expect([matches, differs, unverifiable].map((report) => report.verdict.status)).toEqual([
      "matches-source",
      "differs-from-source",
      "could-not-verify",
    ]);
    const summary = (report: CheckReport) => {
      const { predicate } = buildVerificationSummary(report, { timeVerified });
      return [
        predicate.verificationResult,
        predicate.verifiedLevels,
        predicate.releaseproof_verdict,
      ];
    };
    expect(summary(matches)).toEqual([
      "PASSED",
      [VSA_LEVEL_MATCHES_SOURCE, VSA_LEVEL_PROVENANCE_VERIFIED],
      "matches-source",
    ]);
    expect(summary(differs)).toEqual(["FAILED", ["FAILED"], "differs-from-source"]);
    expect(summary(unverifiable)).toEqual(["FAILED", ["FAILED"], "could-not-verify"]);
  });

  it("fails every verdict status but matches-source, whatever else the report says", async () => {
    const report = await check({ release: "clean" });
    for (const status of ["differs-from-source", "could-not-verify"] as const) {
      const forged = { ...report, verdict: { ...report.verdict, status } };
      const { predicate } = buildVerificationSummary(forged, { timeVerified });
      expect(predicate.verificationResult).toBe("FAILED");
      expect(predicate.verifiedLevels).toEqual(["FAILED"]);
    }
  });

  it("passes a match against a source that was only named, without the provenance level", async () => {
    const report = await check(
      { release: "clean", provenance: missing },
      { repository: FIXTURE_REPOSITORY, commit: "b".repeat(40) },
    );
    expect(report.verdict.status).toBe("matches-source");
    const { predicate } = buildVerificationSummary(report, { timeVerified });
    expect(predicate.verificationResult).toBe("PASSED");
    expect(predicate.verifiedLevels).toEqual([VSA_LEVEL_MATCHES_SOURCE]);
    expect(predicate.inputAttestations).toEqual([]);
    expect(predicate.releaseproof_source).toEqual({
      repository: FIXTURE_REPOSITORY,
      commit: "b".repeat(40),
      certifiedByProvenance: false,
    });
  });

  it("summarises a tarball on disk: no registry, no provenance, the source that was named", async () => {
    const report = await check(
      { release: "clean" },
      { tarballPath: "fixture-1.0.0.tgz", repository: FIXTURE_REPOSITORY, commit: "b".repeat(40) },
    );
    expect(report.package.origin).toBe("local");
    expect(report.package.registry).toBeUndefined();
    expect(report.verdict.status).toBe("matches-source");
    const tarball = await packFixture("clean");
    const statement = buildVerificationSummary(report, { timeVerified });
    expect(statement.subject).toEqual([
      {
        name: "pkg:npm/%40releaseproof/fixture@1.0.0",
        digest: {
          sha256: computeDigests(tarball).sha256Hex,
          sha512: computeDigests(tarball).sha512Hex,
        },
      },
    ]);
    expect(statement.predicate.resourceUri).toBe("pkg:npm/%40releaseproof/fixture@1.0.0");
    expect(statement.predicate.verificationResult).toBe("PASSED");
    // Nothing certifies the source of a file on disk, so it never gets the provenance level.
    expect(statement.predicate.verifiedLevels).toEqual([VSA_LEVEL_MATCHES_SOURCE]);
    expect(statement.predicate.inputAttestations).toEqual([]);
    expect(statement.predicate.releaseproof_source).toEqual({
      repository: FIXTURE_REPOSITORY,
      commit: "b".repeat(40),
      certifiedByProvenance: false,
    });
    expect(schemaProblems(JSON.parse(JSON.stringify(statement)), schema)).toEqual([]);
  });

  it("says how many differences the source's policy file acknowledged", async () => {
    const report = await check({ release: "clean" });
    expect(
      buildVerificationSummary(report, { timeVerified }).predicate.releaseproof_acknowledged,
    ).toBe(0);
    // A match that rests on acknowledged differences still passes, and says that it does.
    const acknowledged = { ...report, verdict: { ...report.verdict, acknowledged: 2 } };
    const statement = buildVerificationSummary(acknowledged, { timeVerified });
    expect(statement.predicate.verificationResult).toBe("PASSED");
    expect(statement.predicate.releaseproof_acknowledged).toBe(2);
    expect(schemaProblems(JSON.parse(JSON.stringify(statement)), schema)).toEqual([]);
    // Reports written before the policy file existed have no count: none was acknowledged.
    const older = { ...report, verdict: { ...report.verdict, acknowledged: undefined } };
    expect(
      buildVerificationSummary(older, { timeVerified }).predicate.releaseproof_acknowledged,
    ).toBe(0);
  });

  it("names the source and counts the findings of a release that differs", async () => {
    const report = await check({ release: "attacked-postinstall" });
    const { predicate } = buildVerificationSummary(report, { timeVerified });
    expect(predicate.releaseproof_findings).toEqual({
      critical: 1,
      high: 1,
      medium: 0,
      low: 0,
      info: 0,
    });
    expect(predicate.releaseproof_source?.certifiedByProvenance).toBe(true);
    // The provenance did verify; that is recorded even though the result is FAILED.
    expect(predicate.inputAttestations).toHaveLength(1);
  });

  it("has no source and no input attestation when there was nothing to rebuild from", async () => {
    const report = await check({ release: "clean", provenance: missing });
    const { predicate } = buildVerificationSummary(report, { timeVerified });
    expect(predicate.inputAttestations).toEqual([]);
    expect("releaseproof_source" in predicate).toBe(false);
  });

  it("lists the provenance only when it verified, with the log address only when it is a number", async () => {
    const report = await check({ release: "clean" });
    const withLog = (
      logIndex: string | undefined,
      status: ProvenanceResult["status"] = "verified",
    ) =>
      buildVerificationSummary(
        {
          ...report,
          provenance: {
            ...report.provenance,
            status,
            transparencyLog: logIndex === undefined ? undefined : { logIndex, integratedTime: "1" },
          },
        },
        { timeVerified },
      ).predicate.inputAttestations;
    expect(withLog(undefined)).toEqual([{ digest: { sha256: statementSha256 } }]);
    expect(withLog("12&x=1")).toEqual([{ digest: { sha256: statementSha256 } }]);
    expect(withLog("12")[0]?.uri).toBe("https://rekor.sigstore.dev/api/v1/log/entries?logIndex=12");
    expect(withLog("12", "invalid")).toEqual([]);
    const noDigest = buildVerificationSummary(
      { ...report, provenance: { ...report.provenance, statementSha256: undefined } },
      { timeVerified },
    );
    expect(noDigest.predicate.inputAttestations).toEqual([]);
  });

  it("names another registry in the resource, and keeps the subject a plain package URL", async () => {
    const report = await check({
      release: "clean",
      registry: "https://npm.example.com/team/",
      name: "plain-name",
    });
    const statement = buildVerificationSummary(report, { timeVerified });
    expect(statement.subject[0]?.name).toBe("pkg:npm/plain-name@1.0.0");
    expect(statement.predicate.resourceUri).toBe(
      "pkg:npm/plain-name@1.0.0?repository_url=https://npm.example.com/team/",
    );
    const usual = await check({ release: "clean", registry: "https://registry.npmjs.org" });
    expect(buildVerificationSummary(usual, { timeVerified }).predicate.resourceUri).toBe(
      "pkg:npm/%40releaseproof/fixture@1.0.0",
    );
  });

  it("points the policy at the rules of the version that ran, or at main without one", async () => {
    const report = await check({ release: "clean" });
    const uri = (releaseproof: string | undefined) =>
      buildVerificationSummary({ ...report, releaseproof }, { timeVerified }).predicate;
    expect(uri("1.2.3").policy.uri).toBe(`${VSA_VERIFIER_ID}/blob/v1.2.3/docs/rules.md`);
    expect(uri("1.2.3-rc.1").policy.uri).toBe(`${VSA_VERIFIER_ID}/blob/v1.2.3-rc.1/docs/rules.md`);
    expect(uri(undefined).policy.uri).toBe(`${VSA_VERIFIER_ID}/blob/main/docs/rules.md`);
    expect(uri(undefined).verifier).toEqual({ id: VSA_VERIFIER_ID });
    // A version that is not a version never ends up in a URL.
    expect(uri("../../evil").policy.uri).toBe(`${VSA_VERIFIER_ID}/blob/main/docs/rules.md`);
    expect(uri("1.0.0/../../x").policy.uri).toBe(`${VSA_VERIFIER_ID}/blob/main/docs/rules.md`);
  });

  it("is the same text for the same report and time, and differs only in the time otherwise", async () => {
    const report = await check({ release: "attacked-extra-file" });
    const first = formatVerificationSummary(buildVerificationSummary(report, { timeVerified }));
    expect(formatVerificationSummary(buildVerificationSummary(report, { timeVerified }))).toBe(
      first,
    );
    expect(first.endsWith("}\n")).toBe(true);
    expect(JSON.parse(first)).toEqual(buildVerificationSummary(report, { timeVerified }));
    const later = formatVerificationSummary(
      buildVerificationSummary(report, { timeVerified: new Date("2027-01-01T00:00:00Z") }),
    );
    const differing = first.split("\n").filter((line, index) => line !== later.split("\n")[index]);
    expect(differing).toEqual(['    "timeVerified": "2026-12-29T00:10:52Z",']);
    // Nothing about how long the check took, and nothing from the machine.
    expect(first).not.toMatch(/durationMs|\/home\/|\/tmp\//);
  });
});

describe("docs/vsa.schema.json", () => {
  it("accepts the statement for every verdict", async () => {
    const reports = [
      await check({ release: "clean" }),
      await check({ release: "attacked-postinstall" }),
      await check({ release: "clean", provenance: missing }),
      await check(
        { release: "clean", provenance: missing },
        { repository: FIXTURE_REPOSITORY, commit: "b".repeat(40) },
      ),
      await check({ release: "clean", registry: "https://npm.example.com/" }),
    ];
    for (const report of reports) {
      const written = JSON.parse(
        formatVerificationSummary(buildVerificationSummary(report, { timeVerified })),
      );
      expect(schemaProblems(written, schema), report.verdict.status).toEqual([]);
    }
    const unversioned = { ...(reports[0] as CheckReport), releaseproof: undefined };
    expect(
      schemaProblems(
        JSON.parse(JSON.stringify(buildVerificationSummary(unversioned, { timeVerified }))),
        schema,
      ),
    ).toEqual([]);
  });

  it("refuses a statement that is not what releaseproof writes", async () => {
    const good = buildVerificationSummary(await check({ release: "clean" }), { timeVerified });
    const REMOVE = Symbol("remove");
    /** Sets, or removes, the value at a path of keys and indexes in a parsed JSON value. */
    const change = (value: unknown, path: Array<string | number>, to: unknown): void => {
      let node = value as Record<string | number, unknown>;
      for (const key of path.slice(0, -1)) {
        node = node[key] as Record<string | number, unknown>;
      }
      const last = path.at(-1) as string | number;
      if (to === REMOVE) {
        delete node[last];
      } else {
        node[last] = to;
      }
    };
    const subject = good.subject[0];
    const broken: Array<[string, Array<string | number>, unknown]> = [
      ["an extra key", ["extra"], 1],
      ["another predicate type", ["predicateType"], "https://slsa.dev/provenance/v1"],
      ["a result that is not PASSED or FAILED", ["predicate", "verificationResult"], "OK"],
      ["a SLSA level", ["predicate", "verifiedLevels"], ["SLSA_BUILD_LEVEL_3"]],
      ["no levels", ["predicate", "verifiedLevels"], []],
      ["another verifier", ["predicate", "verifier", "id"], "https://example.com/other"],
      ["a digest that is not hex", ["subject", 0, "digest", "sha256"], "zz"],
      ["a missing digest", ["subject", 0, "digest", "sha512"], REMOVE],
      ["a time with milliseconds", ["predicate", "timeVerified"], "2026-12-29T00:10:52.345Z"],
      ["no result", ["predicate", "verificationResult"], REMOVE],
      ["two subjects", ["subject"], [subject, subject]],
    ];
    for (const [what, path, to] of broken) {
      const copy: unknown = structuredClone(good);
      change(copy, path, to);
      expect(schemaProblems(copy, schema), what).not.toEqual([]);
    }
    expect(schemaProblems(structuredClone(good), schema)).toEqual([]);
  });
});

describe("docs/vsa.md", () => {
  const doc = read("docs/vsa.md");

  /** Every key path of a value, with array items as `[]`. */
  function keyPaths(value: unknown, at = ""): string[] {
    if (Array.isArray(value)) {
      return value.flatMap((item) => keyPaths(item, `${at}[]`));
    }
    if (typeof value === "object" && value !== null) {
      return Object.entries(value).flatMap(([key, entry]) => [
        `${at}.${key}`,
        ...keyPaths(entry, `${at}.${key}`),
      ]);
    }
    return [];
  }

  it("shows a statement with exactly the fields a real one has", async () => {
    const example = JSON.parse(/```json\n([\s\S]*?)```/.exec(doc)?.[1] ?? "");
    const real = buildVerificationSummary(await check({ release: "clean" }), { timeVerified });
    expect([...new Set(keyPaths(example))]).toEqual([...new Set(keyPaths(real))]);
    expect(example.predicateType).toBe(VSA_PREDICATE_TYPE);
    expect(example.predicate.verifier.id).toBe(VSA_VERIFIER_ID);
    expect(example.predicate.verifiedLevels).toEqual(real.predicate.verifiedLevels);
  });

  it("describes every field of the predicate and both levels", async () => {
    const real = buildVerificationSummary(await check({ release: "clean" }), { timeVerified });
    for (const field of Object.keys(real.predicate)) {
      const name = field === "verifier" ? "verifier.id" : field === "policy" ? "policy.uri" : field;
      expect(doc, `docs/vsa.md has no row for ${name}`).toContain(`| \`${name}\` |`);
    }
    expect(doc).toContain(VSA_LEVEL_MATCHES_SOURCE);
    expect(doc).toContain(VSA_LEVEL_PROVENANCE_VERIFIED);
    expect(doc).toContain("| `COULD NOT VERIFY` | `FAILED` | `FAILED` |");
    expect(doc).toContain("| `DIFFERS FROM SOURCE` | `FAILED` | `FAILED` |");
  });

  it("shows how to sign and how to verify, with the predicate type", () => {
    expect(doc).toContain(`--predicate-type ${VSA_PREDICATE_TYPE}`);
    expect(doc).toContain("gh attestation verify");
    expect(doc).toMatch(/uses: actions\/attest@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
    for (const output of ["vsa-subject-name", "vsa-subject-digest", "vsa-predicate"]) {
      expect(doc).toContain(`steps.check.outputs.${output}`);
      expect(read("README.md")).toContain(`steps.check.outputs.${output}`);
    }
    // The job that runs the check must not be the one that holds the signing permissions.
    const verifyJob = doc.slice(doc.indexOf("  verify:"), doc.indexOf("  attest:"));
    expect(verifyJob).not.toContain("id-token");
    expect(verifyJob).not.toContain("attestations: write");
  });
});
