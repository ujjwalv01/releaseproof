import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifiedProvenance } from "../../test/context.js";
import { packFixture } from "../../test/tarballs.js";
import { computeDigests } from "../fetch/digests.js";
import { parseHistory } from "../rebuild/history.js";
import { planBuild } from "../rebuild/plan.js";
import { type CheckDeps, type CheckReport, runCheck } from "./run.js";

const doc = new URL("../../../../docs/json-report.md", import.meta.url);
const sections = [
  "top-level",
  "package",
  "provenance",
  "previous",
  "source",
  "rebuild",
  "policy",
  "diff",
  "verdict",
];

/** Only the first Field table under each report heading, not status/entry tables or examples. */
function documentedFields(markdown: string): Map<string, Set<string>> {
  const fields = new Map<string, Set<string>>();
  let section = "";
  let inTable = false;
  let fenced = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (line.startsWith("```")) fenced = !fenced;
    if (fenced) continue;
    if (line.startsWith("#")) {
      section =
        line === "## Top-level fields" ? "top-level" : (/^### `([^`]+)`$/.exec(line)?.[1] ?? "");
      inTable = false;
    }
    if (!sections.includes(section)) continue;
    const first = line.split("|")[1]?.trim();
    if (line.startsWith("|") && first === "Field" && !fields.has(section)) {
      fields.set(section, new Set());
      inTable = true;
    } else if (!line.startsWith("|")) {
      inTable = false;
    } else if (inTable) {
      for (const match of (first ?? "").matchAll(/`([^`]+)`/g)) {
        fields.get(section)?.add(match[1] as string);
      }
    }
  }
  return fields;
}

function assertDocumented(fields: Map<string, string[]>, markdown: string): void {
  const docs = documentedFields(markdown);
  const missing = [...fields].flatMap(([section, keys]) =>
    keys.filter((key) => !docs.get(section)?.has(key)).map((key) => `${section}.${key}`),
  );
  expect(missing, `fields missing from docs/json-report.md: ${missing.join(", ")}`).toEqual([]);
}

function samplePlan(commit: string) {
  const planned = planBuild({
    inspection: {
      commit,
      lockfiles: ["package-lock.json"],
      lockfileDetails: {},
      nodeVersionFiles: {},
      hasYarnrcYml: false,
      hasPnpmWorkspace: false,
      hasLernaJson: false,
      hasSubmodules: false,
      packages: [{ dir: ".", name: "@releaseproof/fixture", version: "1.0.0" }],
      workflow: null,
      rootPolicy: { path: "releaseproof.json", text: '{"build":{"node":22}}' },
    },
    target: { name: "@releaseproof/fixture", version: "1.0.0" },
  });
  if (!planned.ok) {
    throw new Error(planned.reason);
  }
  return planned.plan;
}

describe("docs/json-report.md", () => {
  async function sampleDeps(): Promise<CheckDeps> {
    const tarball = await packFixture("attacked-postinstall");
    const artifact = {
      name: "@releaseproof/fixture",
      version: "1.0.0",
      purl: "pkg:npm/%40releaseproof/fixture@1.0.0",
      tarball,
      digests: computeDigests(tarball),
      hints: {},
      attestations: null,
    };
    return {
      fetchPublished: async () => ({
        ...artifact,
        origin: { kind: "published", registry: "https://registry.npmjs.org/" },
        dist: {},
      }),
      fetchStaged: async () => {
        throw new Error("unexpected staged fetch");
      },
      fetchLocal: async () => ({
        ...artifact,
        origin: { kind: "local", file: "fixture-1.0.0.tgz" },
        dist: null,
      }),
      fetchPreviousRelease: async () => ({
        version: "0.9.0",
        purl: "pkg:npm/%40releaseproof/fixture@0.9.0",
        sha512Hex: "0".repeat(128),
        attestations: null,
      }),
      fetchRegistryKeys: async () => [],
      verifyProvenance: async () => verifiedProvenance(),
      findRekorProvenance: async () => {
        throw new Error("unexpected Rekor lookup");
      },
      rebuildPackage: async (source) => ({
        status: "ok",
        source,
        stages: [],
        volume: "fixture",
        tarball: await packFixture("clean"),
        image: "node:22-bookworm",
        toolVersion: "npm 10.9.9",
        history: parseHistory('{"onDefaultBranch":true,"tags":["v1.0.0"]}', source.commit),
        // A commit with a policy file, so that the report has its `policy` section.
        plan: samplePlan(source.commit),
      }),
    };
  }

  function fieldsOf(report: CheckReport): Map<string, string[]> {
    const fields = new Map([["top-level", Object.keys(report)]]);
    for (const section of sections.slice(1)) {
      const object = report[section as keyof CheckReport];
      if (section === "previous" && report.package.origin === "local") {
        // No registry is asked about a tarball on disk, so there is nothing to compare with.
        expect(object).toBeUndefined();
        continue;
      }
      expect(object, `${section} must be present in the sample report`).toBeDefined();
      fields.set(section, Object.keys(object as object));
    }
    return fields;
  }

  it("documents every field in a full runCheck report under its own heading", async () => {
    const report = await runCheck({ spec: "@releaseproof/fixture@1.0.0" }, await sampleDeps());
    expect(report.provenance.status).toBe("verified");
    expect(report.rebuild?.status).toBe("ok");
    expect(report.diff?.matches).toBe(false);
    assertDocumented(fieldsOf(report), readFileSync(doc, "utf8"));
    // The fields a finding gains when the policy acknowledges it.
    expect(readFileSync(doc, "utf8")).toMatch(/^\| `acknowledged` \| object, optional \|/m);
  });

  it("documents every field in the report of a local tarball", async () => {
    const report = await runCheck(
      {
        tarballPath: "fixture-1.0.0.tgz",
        repository: "https://github.com/ujjwalv01/releaseproof",
        commit: "b".repeat(40),
      },
      await sampleDeps(),
    );
    expect(report.package).toMatchObject({ origin: "local", file: "fixture-1.0.0.tgz" });
    expect(Object.keys(report.package)).not.toContain("registry");
    assertDocumented(fieldsOf(report), readFileSync(doc, "utf8"));
  });

  it("documents the report of a run without a rebuild, and its status", async () => {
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
        throw new Error("unexpected staged fetch");
      },
      fetchLocal: async () => {
        throw new Error("unexpected local fetch");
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
        throw new Error("unexpected Rekor lookup");
      },
      rebuildPackage: async () => {
        throw new Error("unexpected rebuild");
      },
    };
    const report = await runCheck({ spec: "@releaseproof/fixture@1.0.0", rebuild: false }, deps);
    expect(report.rebuild?.status).toBe("skipped");
    const markdown = readFileSync(doc, "utf8");
    assertDocumented(
      new Map([
        ["top-level", Object.keys(report)],
        ["rebuild", Object.keys(report.rebuild ?? {})],
        ["verdict", Object.keys(report.verdict)],
      ]),
      markdown,
    );
    const statusRow = markdown
      .split(/\r?\n/)
      .find((line) => line.startsWith('| `status` | `"ok"`'));
    expect(statusRow, "the rebuild status row").toContain('`"skipped"`');
  });

  it("ignores other columns, later tables, prose, examples and unrelated headings", () => {
    const markdown = [
      "### `source`",
      "| Field | Meaning |",
      "| --- | --- |",
      "| `repository` | `commit` |",
      "",
      "Prose with `commit`.",
      "",
      "| Field | Meaning |",
      "| --- | --- |",
      "| `commit` | Nested entry |",
      "",
      "### `other`",
      "| Field | Meaning |",
      "| --- | --- |",
      "| `commit` | Wrong section |",
      "```md",
      "### `source`",
      "| Field | Meaning |",
      "| `commit` | Example |",
      "```",
    ].join("\r\n");
    expect(documentedFields(markdown)).toEqual(new Map([["source", new Set(["repository"])]]));
    expect(() => assertDocumented(new Map([["source", ["commit"]]]), markdown)).toThrow(
      "source.commit",
    );
  });

  it("allows documented optional fields absent from the sample", () => {
    assertDocumented(
      new Map([["source", ["repository"]]]),
      "### `source`\n| Field | Type |\n| --- | --- |\n| `repository` | string |\n| `ref` | optional |\n",
    );
  });
});
