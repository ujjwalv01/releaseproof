import { describe, expect, it } from "vitest";
import { parseSpec } from "../../packages/core/src/registry/spec.ts";
import {
  cell,
  MAX_PACKAGES,
  main,
  planChecks,
  readResult,
  readSpec,
  renderTable,
} from "./batch-check.mjs";

const check = { id: 1, name: "@scope/pkg", version: "1.2.3" };
const report = (over = {}) => ({
  package: { name: "@scope/pkg", version: "1.2.3" },
  provenance: { status: "verified" },
  source: { repository: "https://github.com/owner/repo", commit: "a".repeat(40) },
  durationMs: 90_000,
  verdict: {
    status: "matches-source",
    summary: "MATCHES SOURCE: 3 files identical",
    counts: { critical: 0, high: 0, medium: 0, low: 1, info: 0 },
  },
  ...over,
});
const record = { verdict: "matches-source", summary: "MATCHES SOURCE: 3 files identical" };

describe("readSpec", () => {
  it.each([
    "sigstore@5.0.0",
    "@scope/pkg@1.2.3-rc.1",
    "JSONStream@1.3.5",
    "pkg@v1.2.3",
    "pkg",
    "pkg@",
    "@scope/pkg",
    "pkg@latest",
    "pkg@^1.2.3",
    "pkg@1.2.3+build",
    "../pkg@1.2.3",
    "$(id)@1.2.3",
    "a@b@1.2.3",
    `${"a".repeat(215)}@1.2.3`,
  ])("agrees with the tool's own parser on %s", (entry) => {
    let expected;
    try {
      const { name, version } = parseSpec(entry);
      expected = { name, version };
    } catch {
      expected = undefined;
    }
    expect(readSpec(entry)).toEqual(expected);
  });
});

describe("planChecks", () => {
  it("accepts spaces, commas and new lines, keeps the order and drops duplicates", () => {
    expect(planChecks(" b@1.0.0, @s/a@2.0.0\r\nb@1.0.0\n")).toEqual([
      { id: 1, name: "b", version: "1.0.0" },
      { id: 2, name: "@s/a", version: "2.0.0" },
    ]);
  });

  it("refuses the whole list when one entry is not an exact version", () => {
    expect(() => planChecks("a@1.0.0 b@latest")).toThrow(/1 of 2 entries.*"b@latest"/);
  });

  it("refuses an empty list and one that is too long", () => {
    expect(() => planChecks(" , \n")).toThrow(/empty/);
    const many = Array.from({ length: MAX_PACKAGES + 1 }, (_, i) => `p${i}@1.0.0`);
    expect(() => planChecks(many.join(" "))).toThrow(/too many/);
    expect(planChecks(many.slice(1).join(" "))).toHaveLength(MAX_PACKAGES);
  });
});

describe("readResult", () => {
  it("takes a verdict that the job and its report agree on", () => {
    expect(readResult(check, record, report())).toMatchObject({ verdict: "matches-source" });
  });

  it.each([
    ["no record", undefined, report()],
    ["no report", record, undefined],
    [
      "a report about another version",
      record,
      report({ package: { name: "@scope/pkg", version: "1.2.4" } }),
    ],
    [
      "another verdict in the report",
      record,
      report({ verdict: { status: "differs-from-source" } }),
    ],
    ["an unknown verdict", { verdict: "toString" }, report({ verdict: { status: "toString" } })],
    ["a report without a verdict", { verdict: "" }, report({ verdict: undefined })],
  ])("could not verify with %s", (_, given, givenReport) => {
    expect(readResult(check, given, givenReport)).toMatchObject({ verdict: "could-not-verify" });
  });

  it("shows why the check itself failed", () => {
    const failed = { verdict: "could-not-verify", summary: "registry unreachable" };
    expect(readResult(check, failed, undefined).reason).toBe("registry unreachable");
  });
});

describe("renderTable", () => {
  it("writes one row per check and counts the verdicts", () => {
    const table = renderTable([
      readResult(check, record, report()),
      readResult({ id: 2, name: "b", version: "1.0.0" }, undefined, undefined),
    ]);
    expect(table).toContain("## 2 releases checked");
    expect(table).toContain("matches source: **1**");
    expect(table).toContain("could not verify: **1**");
    expect(table).toContain("1 low | 1&#46;5 min");
    expect(
      table.split("\n").filter((line) => line.startsWith("| ") && !line.includes("---")),
    ).toHaveLength(3);
  });

  it("keeps text from outside as text", () => {
    const text = cell("a | b\n<img src=x> [x](https://evil.example) `c` @user");
    expect(text).not.toMatch(/[|<>[\]()`@:/\n]/);
    expect(cell("x".repeat(500)).length).toBe(241);
  });
});

describe("main", () => {
  const io = (files = {}) => {
    const seen = { logs: [], outputs: {}, summary: "", written: {} };
    return {
      seen,
      read: (file) => {
        const text = files[file.replaceAll("\\", "/")];
        if (text === undefined) throw new Error("ENOENT");
        return text;
      },
      write: (file, text) => {
        seen.written[file] = text;
      },
      log: (line) => seen.logs.push(line),
      output: (key, value) => {
        seen.outputs[key] = value;
      },
      summary: (markdown) => {
        seen.summary = markdown;
      },
    };
  };

  it("carries a list through plan, record and summary", () => {
    const plan = io();
    expect(main(["plan"], { PACKAGES: "@scope/pkg@1.2.3 b@1.0.0" }, plan)).toBe(0);
    const job = io();
    expect(main(["record", "r"], { VERDICT: record.verdict, SUMMARY: "x" }, job)).toBe(0);
    const end = io({
      "out/result-1.json": job.seen.written.r,
      "out/report-1.json": JSON.stringify(report()),
      "out/result-2.json": "{ not json",
    });
    expect(main(["summary", "out"], { CHECKS: plan.seen.outputs.checks }, end)).toBe(0);
    expect(end.seen.summary).toContain("matches source: **1**");
    expect(end.seen.summary).toContain("could not verify: **1**");
    // The log shows the same table.
    expect(end.seen.logs).toEqual([end.seen.summary]);
  });

  it("fails without a matrix on a bad list and on an unknown command", () => {
    const bad = io();
    expect(main(["plan"], { PACKAGES: "x" }, bad)).toBe(1);
    expect(bad.seen.outputs).toEqual({});
    expect(bad.seen.logs[0]).toMatch(/^::error::/);
    expect(main(["nope"], {}, io())).toBe(1);
  });
});
