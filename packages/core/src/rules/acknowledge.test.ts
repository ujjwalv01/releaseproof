import { describe, expect, it } from "vitest";
import { fixtureContext, ruleContext } from "../../test/context.js";
import { rawTar } from "../../test/tarballs.js";
import { readTarball } from "../diff/tarball.js";
import { ACKNOWLEDGEABLE_RULES, parsePolicy } from "../policy/policy.js";
import { acknowledgeKeys, applyAcknowledgements } from "./acknowledge.js";
import { runRules } from "./index.js";
import { type Finding, type PolicyContext, type RuleContext, sortFindings } from "./types.js";

const FILE = "releaseproof.json";

/** A policy context with the given `acknowledge` list, parsed the way a real file is. */
function policyWith(acknowledge: unknown[], overrides: Partial<PolicyContext> = {}): PolicyContext {
  const read = parsePolicy(JSON.stringify({ acknowledge }));
  expect(read.problems).toEqual([]);
  return {
    file: FILE,
    applied: true,
    certified: true,
    text: undefined,
    problems: [],
    acknowledge: read.policy.acknowledge,
    ...overrides,
  };
}

/** The rules and then the acknowledgements, sorted the way the verdict sorts them. */
function run(context: RuleContext, policy: PolicyContext | undefined) {
  const result = applyAcknowledgements(runRules({ ...context, policy }), {
    policy,
    diff: context.diff,
    release: context.release,
    rebuilt: context.rebuild,
  });
  return { ...result, findings: sortFindings(result.findings) };
}

function ids(findings: Finding[]): string[] {
  return findings.map((finding) => `${finding.severity}:${finding.id}`);
}

function pack(files: Array<{ path: string; content: string }>) {
  return readTarball(rawTar(files.map((file) => ({ ...file, path: `package/${file.path}` }))));
}

const reason = "written by release.yml after the build";

describe("applyAcknowledgements on the fixture packages", () => {
  it("turns an acknowledged finding into info and keeps what it was", async () => {
    const context = await fixtureContext("attacked-extra-file");
    const result = run(
      context,
      policyWith([{ rule: "file-added", path: "lib/telemetry.js", reason }]),
    );
    expect(ids(result.findings)).toEqual(["info:file-added"]);
    expect(result.findings[0]).toMatchObject({
      paths: ["lib/telemetry.js"],
      acknowledged: { severity: "high", reasons: { "lib/telemetry.js": reason } },
    });
    expect(result.findings[0]?.detail).toContain(
      `Acknowledged by ${FILE} in the source (was high): lib/telemetry.js (${reason}).`,
    );
    expect(result.acknowledged).toBe(1);
    expect(result.differences).toEqual({ acknowledged: 1, unexplained: 0 });
  });

  it("changes nothing without a policy, with an unused one, or with an empty list", async () => {
    const context = await fixtureContext("attacked-extra-file");
    const entry = { rule: "file-added", path: "lib/telemetry.js", reason };
    for (const policy of [
      undefined,
      policyWith([entry], { applied: false }),
      policyWith([entry], { file: undefined }),
      policyWith([]),
    ]) {
      const result = run(context, policy);
      expect(ids(result.findings)).toEqual(["high:file-added"]);
      expect(result.findings[0]?.acknowledged).toBeUndefined();
      expect(result.acknowledged).toBe(0);
      expect(result.differences).toEqual({ acknowledged: 0, unexplained: 1 });
    }
  });

  it("acknowledges nothing when no verified provenance certifies the commit", async () => {
    // A tarball published with a stolen token has no provenance. It must not profit from
    // what the policy of a commit someone merely named acknowledges.
    const context = await fixtureContext("attacked-extra-file");
    const result = run(
      context,
      policyWith([{ rule: "file-added", path: "lib/telemetry.js", reason }], { certified: false }),
    );
    expect(ids(result.findings)).toEqual(["high:file-added", "info:policy-note"]);
    expect(result.findings[0]?.acknowledged).toBeUndefined();
    expect(result.acknowledged).toBe(0);
    expect(result.differences).toEqual({ acknowledged: 0, unexplained: 1 });
  });

  // #244: "Critical findings cannot be acknowledged (test with the attacked fixtures)".
  it("leaves an added install script critical, whatever is acknowledged around it", async () => {
    const context = await fixtureContext("attacked-postinstall");
    const result = run(
      context,
      policyWith([
        { rule: "file-added", path: "lib/setup.js", reason },
        { rule: "script-changed", field: "scripts.postinstall", reason },
        { rule: "manifest-field-changed", field: "scripts", reason },
        { rule: "lifecycle-script-added", field: "scripts.postinstall", reason },
      ]),
    );
    expect(ids(result.findings)).toEqual([
      "critical:install-script-added",
      "medium:policy-problem",
      "medium:policy-problem",
      "medium:policy-problem",
      "info:file-added",
    ]);
    // package.json still differs in a way nothing can acknowledge.
    expect(result.differences).toEqual({ acknowledged: 1, unexplained: 1 });
  });

  it("leaves added native code critical when its file is acknowledged", async () => {
    const context = await fixtureContext("attacked-binary");
    const result = run(
      context,
      policyWith([{ rule: "file-added", path: "build/Release/native.node", reason }]),
    );
    expect(ids(result.findings)).toEqual(["critical:native-code-added", "info:file-added"]);
  });

  it("leaves a swapped native addon and a build definition critical", async () => {
    const swapped = await fixtureContext("attacked-native-swapped", "native-source");
    expect(
      ids(
        run(swapped, policyWith([{ rule: "file-changed", path: "build/Release/*", reason }]))
          .findings,
      ),
    ).toEqual(["critical:native-code-added", "info:file-changed"]);
    const gyp = await fixtureContext("attacked-binding-gyp");
    expect(
      ids(run(gyp, policyWith([{ rule: "file-added", path: "binding.gyp", reason }])).findings),
    ).toEqual(["critical:native-code-added", "info:file-added"]);
  });

  it("leaves obfuscated code critical when its file is acknowledged", async () => {
    const context = await fixtureContext("attacked-obfuscated");
    const result = run(
      context,
      policyWith([{ rule: "file-added", path: "lib/loader.js", reason }]),
    );
    expect(ids(result.findings)).toEqual(["critical:obfuscated-code-added", "info:file-added"]);
  });

  it("needs an entry for each finding about a file, not one for the file", async () => {
    const context = await fixtureContext("attacked-minified");
    const one = run(
      context,
      policyWith([{ rule: "file-added", path: "lib/vendor.min.js", reason }]),
    );
    expect(ids(one.findings)).toEqual(["high:minified-code-added", "info:file-added"]);
    const both = run(
      context,
      policyWith([
        { rule: "file-added", path: "lib/vendor.min.js", reason },
        { rule: "minified-code-added", path: "lib/*", reason: "vendored bundle" },
      ]),
    );
    expect(ids(both.findings)).toEqual(["info:file-added", "info:minified-code-added"]);
    expect(both.acknowledged).toBe(2);
  });

  it("acknowledges a changed file and a missing file by their own rules", async () => {
    const changed = await fixtureContext("attacked-modified");
    const covered = run(
      changed,
      policyWith([{ rule: "file-changed", path: "lib/greet.js", reason }]),
    );
    expect(covered).toMatchObject({
      acknowledged: 1,
      differences: { acknowledged: 1, unexplained: 0 },
    });
    // The change to the file is acknowledged; the risky line it added is not, and stays high.
    expect(ids(covered.findings)).toEqual(["high:suspicious-code-added", "info:file-changed"]);
    // The wrong rule for the same file covers nothing, and says so.
    const wrong = run(changed, policyWith([{ rule: "file-added", path: "lib/greet.js", reason }]));
    expect(ids(wrong.findings)).toEqual([
      "high:suspicious-code-added",
      "high:file-changed",
      "medium:policy-problem",
    ]);
    expect(wrong.differences).toEqual({ acknowledged: 0, unexplained: 1 });

    const missing = await fixtureContext("clean", "attacked-extra-file");
    expect(
      ids(
        run(missing, policyWith([{ rule: "file-missing", path: "lib/telemetry.js", reason }]))
          .findings,
      ),
    ).toEqual(["info:file-missing"]);
  });

  it("acknowledges package.json differences field by field", async () => {
    const added = await fixtureContext("attacked-dependency");
    const result = run(
      added,
      policyWith([{ rule: "dependency-added", field: "dependencies.left-pad", reason }]),
    );
    expect(ids(result.findings)).toEqual(["info:dependency-added"]);
    expect(result.findings[0]?.acknowledged).toEqual({
      severity: "high",
      reasons: { "dependencies.left-pad": reason },
    });
    expect(result.differences).toEqual({ acknowledged: 1, unexplained: 0 });

    const ranged = await fixtureContext("attacked-dependency-range", "attacked-dependency");
    expect(
      run(
        ranged,
        policyWith([{ rule: "dependency-changed", field: "dependencies.left-pad", reason }]),
      ),
    ).toMatchObject({ acknowledged: 1, differences: { acknowledged: 1, unexplained: 0 } });
    // The name of another dependency, or the whole field, covers nothing.
    for (const field of ["dependencies.right-pad", "dependencies", "left-pad"]) {
      const other = run(ranged, policyWith([{ rule: "dependency-changed", field, reason }]));
      expect(ids(other.findings)).toEqual(["medium:dependency-changed", "medium:policy-problem"]);
      expect(other.differences).toEqual({ acknowledged: 0, unexplained: 1 });
    }

    const script = await fixtureContext("attacked-lifecycle-script");
    expect(
      ids(
        run(
          script,
          policyWith([{ rule: "lifecycle-script-added", field: "scripts.prepare", reason }]),
        ).findings,
      ),
    ).toEqual(["info:lifecycle-script-added"]);
  });
});

describe("applyAcknowledgements on crafted packages", () => {
  const rebuilt = pack([
    { path: "package.json", content: '{"name":"x","version":"1.0.0"}' },
    { path: "lib/a.js", content: "exports.a = 1;\n" },
  ]);

  it("keeps a finding blocking when only some of its files are acknowledged", () => {
    const release = pack([
      { path: "package.json", content: '{"name":"x","version":"1.0.0"}' },
      { path: "lib/a.js", content: "exports.a = 1;\n" },
      { path: "dist/build-info.json", content: "{}" },
      { path: "dist/extra.js", content: "exports.x = 1;\n" },
    ]);
    const result = run(
      ruleContext(release, rebuilt),
      policyWith([{ rule: "file-added", path: "dist/build-info.json", reason }]),
    );
    expect(ids(result.findings)).toEqual(["high:file-added"]);
    expect(result.findings[0]?.acknowledged).toBeUndefined();
    expect(result.findings[0]?.detail).toContain(
      `${FILE} in the source acknowledges 1 of 2: dist/build-info.json (${reason}). Not acknowledged: dist/extra.js.`,
    );
    expect(result.acknowledged).toBe(0);
    expect(result.differences).toEqual({ acknowledged: 1, unexplained: 1 });
  });

  it("lets a trailing star cover hashed file names in one directory only", () => {
    const release = pack([
      { path: "package.json", content: '{"name":"x","version":"1.0.0"}' },
      { path: "lib/a.js", content: "exports.a = 1;\n" },
      { path: "dist/chunk-1a2b.js", content: "exports.c = 1;\n" },
      { path: "dist/chunk-3c4d.js", content: "exports.c = 2;\n" },
    ]);
    const context = ruleContext(release, rebuilt);
    const entry = { rule: "file-added", path: "dist/chunk-*", reason: "hashed chunk names" };
    expect(run(context, policyWith([entry]))).toMatchObject({
      acknowledged: 1,
      differences: { acknowledged: 2, unexplained: 0 },
    });

    const nested = pack([
      { path: "package.json", content: '{"name":"x","version":"1.0.0"}' },
      { path: "lib/a.js", content: "exports.a = 1;\n" },
      { path: "dist/chunk-1a2b.js", content: "exports.c = 1;\n" },
      { path: "dist/chunk-x/payload.js", content: "exports.c = 2;\n" },
    ]);
    const result = run(ruleContext(nested, rebuilt), policyWith([entry]));
    expect(ids(result.findings)).toEqual(["high:file-added"]);
    expect(result.differences).toEqual({ acknowledged: 1, unexplained: 1 });
  });

  it("reports an entry that covers nothing, once per entry", () => {
    const release = pack([
      { path: "package.json", content: '{"name":"x","version":"1.0.0"}' },
      { path: "lib/a.js", content: "exports.a = 1;\n" },
      { path: "extra.txt", content: "x" },
    ]);
    const result = run(
      ruleContext(release, rebuilt),
      policyWith([
        { rule: "file-added", path: "extra.txt", reason },
        { rule: "file-added", path: "gone.txt", reason },
        { rule: "manifest-field-changed", field: "gitHead", reason },
      ]),
    );
    const problems = result.findings.filter((finding) => finding.id === "policy-problem");
    expect(problems.map((finding) => finding.title)).toEqual([
      "policy file: acknowledge[1] (file-added gone.txt) covers nothing in this release; remove it if the difference is gone",
      "policy file: acknowledge[2] (manifest-field-changed gitHead) covers nothing in this release; remove it if the difference is gone",
    ]);
    expect(problems.every((finding) => finding.severity === "medium")).toBe(true);
  });

  it("does not report two entries for the same thing as stale", () => {
    const release = pack([
      { path: "package.json", content: '{"name":"x","version":"1.0.0"}' },
      { path: "lib/a.js", content: "exports.a = 1;\n" },
      { path: "extra.txt", content: "x" },
    ]);
    const result = run(
      ruleContext(release, rebuilt),
      policyWith([
        { rule: "file-added", path: "extra.txt", reason: "first" },
        { rule: "file-added", path: "extra*", reason: "second" },
      ]),
    );
    expect(ids(result.findings)).toEqual(["info:file-added"]);
    expect(result.findings[0]?.acknowledged?.reasons).toEqual({ "extra.txt": "first" });
  });

  it("explains package.json only when every differing field is acknowledged", () => {
    const release = pack([
      {
        path: "package.json",
        content: '{"name":"x","version":"1.0.0","gitHead":"abc","description":"changed"}',
      },
      { path: "lib/a.js", content: "exports.a = 1;\n" },
    ]);
    const context = ruleContext(release, rebuilt);
    const gitHead = { rule: "manifest-field-changed", field: "gitHead", reason: "npm publish" };
    const one = run(context, policyWith([gitHead]));
    expect(ids(one.findings)).toEqual(["medium:manifest-field-changed"]);
    expect(one.findings[0]?.detail).toContain("acknowledges 1 of 2: gitHead (npm publish)");
    expect(one.findings[0]?.detail).toContain("Not acknowledged: description.");
    expect(one.differences).toEqual({ acknowledged: 0, unexplained: 1 });

    const both = run(
      context,
      policyWith([gitHead, { rule: "manifest-field-changed", field: "description", reason }]),
    );
    expect(ids(both.findings)).toEqual(["info:manifest-field-changed"]);
    expect(both.differences).toEqual({ acknowledged: 1, unexplained: 0 });
  });

  it("explains a package.json that differs only in formatting by its path", () => {
    const release = pack([
      { path: "package.json", content: '{ "version": "1.0.0", "name": "x" }\n' },
      { path: "lib/a.js", content: "exports.a = 1;\n" },
    ]);
    const context = ruleContext(release, rebuilt);
    expect(ids(run(context, undefined).findings)).toEqual(["low:manifest-formatting-changed"]);
    const result = run(
      context,
      policyWith([{ rule: "manifest-formatting-changed", path: "package.json", reason }]),
    );
    expect(ids(result.findings)).toEqual(["info:manifest-formatting-changed"]);
    expect(result.differences).toEqual({ acknowledged: 1, unexplained: 0 });
  });

  it("cannot explain a package.json difference that no finding names", () => {
    // A lifecycle script the release dropped: no rule reports it, so nothing can cover it.
    const withScript = pack([
      {
        path: "package.json",
        content: '{"name":"x","version":"1.0.0","scripts":{"prepare":"node build.js"}}',
      },
      { path: "lib/a.js", content: "exports.a = 1;\n" },
    ]);
    const context = ruleContext(rebuilt, withScript);
    const result = run(
      context,
      policyWith([
        { rule: "lifecycle-script-changed", field: "scripts.prepare", reason },
        { rule: "script-changed", field: "scripts.prepare", reason },
        { rule: "manifest-field-changed", field: "scripts", reason },
      ]),
    );
    expect(result.acknowledged).toBe(0);
    expect(result.differences).toEqual({ acknowledged: 0, unexplained: 1 });
    expect(result.findings.filter((finding) => finding.id === "policy-problem")).toHaveLength(3);
  });

  it("does not let a top-level field with a dotted name stand in for a script or a dependency", () => {
    // The release adds a field literally called "scripts.test" and also changes the test
    // script. Acknowledging the odd field must not explain the script.
    const source = pack([
      { path: "package.json", content: '{"name":"x","version":"1.0.0","scripts":{"test":"a"}}' },
      { path: "lib/a.js", content: "exports.a = 1;\n" },
    ]);
    const release = pack([
      {
        path: "package.json",
        content:
          '{"name":"x","version":"1.0.0","scripts":{"test":"b"},"scripts.test":"x","dependencies.y":"1"}',
      },
      { path: "lib/a.js", content: "exports.a = 1;\n" },
    ]);
    const result = run(
      ruleContext(release, source),
      policyWith([
        { rule: "manifest-field-changed", field: "scripts.test", reason },
        { rule: "manifest-field-changed", field: "dependencies.y", reason },
      ]),
    );
    expect(ids(result.findings)).toEqual(["low:script-changed", "info:manifest-field-changed"]);
    expect(result.differences).toEqual({ acknowledged: 0, unexplained: 1 });

    // With the script acknowledged by its own rule, everything is explained.
    const complete = run(
      ruleContext(release, source),
      policyWith([
        { rule: "manifest-field-changed", field: "scripts.test", reason },
        { rule: "manifest-field-changed", field: "dependencies.y", reason },
        { rule: "script-changed", field: "scripts.test", reason },
      ]),
    );
    expect(complete.differences).toEqual({ acknowledged: 1, unexplained: 0 });
  });

  it("never explains an install script, a link or a changed entry type", () => {
    const release = pack([
      {
        path: "package.json",
        content: '{"name":"x","version":"1.0.0","scripts":{"preinstall":"node a.js"}}',
      },
      { path: "lib/a.js", content: "exports.a = 1;\n" },
    ]);
    const source = pack([
      {
        path: "package.json",
        content: '{"name":"x","version":"1.0.0","scripts":{"preinstall":"node b.js"}}',
      },
      { path: "lib/a.js", content: "exports.a = 1;\n" },
    ]);
    const result = run(
      ruleContext(release, source),
      policyWith([{ rule: "script-changed", field: "scripts.preinstall", reason }]),
    );
    expect(ids(result.findings)).toEqual([
      "critical:install-script-changed",
      "medium:policy-problem",
    ]);
    expect(result.differences).toEqual({ acknowledged: 0, unexplained: 1 });

    const asDirectory = readTarball(
      rawTar([
        { path: "package/package.json", content: '{"name":"x","version":"1.0.0"}' },
        { path: "package/lib/a.js", type: "Directory" },
      ]),
    );
    const typed = run(
      ruleContext(asDirectory, rebuilt),
      policyWith([{ rule: "file-changed", path: "lib/a.js", reason }]),
    );
    expect(ids(typed.findings)).toContain("critical:file-type-changed");
    expect(typed.differences?.unexplained).toBeGreaterThan(0);
    expect(typed.acknowledged).toBe(0);
  });

  it("needs the whitespace rule for a change that is only whitespace", () => {
    const release = pack([
      { path: "package.json", content: '{"name":"x","version":"1.0.0"}' },
      { path: "lib/a.js", content: "exports.a = 1;\r\n" },
    ]);
    const context = ruleContext(release, rebuilt);
    const wrong = run(context, policyWith([{ rule: "file-changed", path: "lib/a.js", reason }]));
    expect(ids(wrong.findings)).toEqual(["medium:policy-problem", "low:file-changed-whitespace"]);
    expect(wrong.differences).toEqual({ acknowledged: 0, unexplained: 1 });
    const right = run(
      context,
      policyWith([{ rule: "file-changed-whitespace", path: "lib/a.js", reason: "CRLF on CI" }]),
    );
    expect(ids(right.findings)).toEqual(["info:file-changed-whitespace"]);
    expect(right.differences).toEqual({ acknowledged: 1, unexplained: 0 });
  });

  it("acknowledges nothing, and calls nothing stale, when there was no comparison", () => {
    const release = pack([
      { path: "package.json", content: '{"name":"x","version":"1.0.0"}' },
      { path: ".npmrc", content: "registry=https://registry.example/\n" },
    ]);
    const context = ruleContext(release, undefined);
    const result = run(
      context,
      policyWith([
        { rule: "unexpected-path", path: ".npmrc", reason },
        { rule: "file-added", path: "gone.txt", reason },
      ]),
    );
    expect(ids(result.findings)).toEqual(["high:unexpected-path"]);
    expect(result).toMatchObject({ acknowledged: 0, differences: undefined });
  });

  it("never acknowledges a critical finding, even for a rule on the list", () => {
    const entries = policyWith([
      { rule: "dependency-changed", field: "dependencies.left-pad", reason },
    ]);
    const finding = (severity: Finding["severity"]): Finding => ({
      id: "dependency-changed",
      severity,
      title: "t",
      detail: "d",
      paths: ["package.json"],
      evidence: { field: "dependencies", name: "left-pad" },
    });
    const context = ruleContext(rebuilt, rebuilt);
    const apply = (severity: Finding["severity"]) =>
      applyAcknowledgements([finding(severity)], {
        policy: entries,
        diff: context.diff,
        release: rebuilt,
        rebuilt,
      });
    expect(apply("high").findings[0]?.severity).toBe("info");
    expect(apply("medium").findings[0]?.severity).toBe("info");
    expect(apply("low").findings[0]?.severity).toBe("info");
    expect(apply("critical").findings[0]).toEqual(finding("critical"));
    expect(apply("critical").acknowledged).toBe(0);
    // An info finding has nothing to acknowledge; it is left as it is.
    expect(apply("info").findings[0]).toEqual(finding("info"));
  });

  it("is deterministic and leaves its input untouched", async () => {
    const context = await fixtureContext("attacked-extra-file");
    const policy = policyWith([{ rule: "file-added", path: "lib/telemetry.js", reason }]);
    const findings = runRules(context);
    const before = structuredClone(findings);
    const input = {
      policy,
      diff: context.diff,
      release: context.release,
      rebuilt: context.rebuild,
    };
    const first = applyAcknowledgements(findings, input);
    expect(applyAcknowledgements(findings, input)).toEqual(first);
    expect(findings).toEqual(before);
  });
});

describe("acknowledgeKeys", () => {
  it("names nothing for a finding that is not on the list", () => {
    expect(
      acknowledgeKeys({
        id: "native-code-added",
        severity: "critical",
        title: "",
        detail: "",
        paths: ["a.node"],
      }),
    ).toEqual([]);
    expect(acknowledgeKeys({ id: "constructor", severity: "high", title: "", detail: "" })).toEqual(
      [],
    );
  });

  it("covers every rule on the list", async () => {
    // Each rule on the list must produce keys from a real finding of that rule, so that a
    // rule added to the list without a case here cannot be silently impossible to acknowledge.
    const contexts = [
      await fixtureContext("attacked-extra-file"),
      await fixtureContext("attacked-modified"),
      await fixtureContext("attacked-minified"),
      await fixtureContext("attacked-dependency"),
      await fixtureContext("attacked-dependency-range", "attacked-dependency"),
      await fixtureContext("attacked-lifecycle-script"),
      await fixtureContext("clean", "attacked-extra-file"),
      await fixtureContext("clean", "attacked-dependency"),
    ];
    const crafted = (
      release: string,
      source: string,
      extra: Array<{ path: string; content: string }> = [],
    ) =>
      ruleContext(
        pack([{ path: "package.json", content: release }, ...extra]),
        pack([{ path: "package.json", content: source }]),
      );
    contexts.push(
      crafted('{"name":"x","main":"a.js"}', '{"name":"x","main":"b.js"}'),
      crafted('{"name":"x","gitHead":"1"}', '{"name":"x"}'),
      crafted('{ "name": "x" }', '{"name":"x"}'),
      crafted(
        '{"name":"x","scripts":{"test":"a","prepare":"a"}}',
        '{"name":"x","scripts":{"test":"b","prepare":"b"}}',
      ),
      crafted('{"name":"x"}', '{"name":"x"}', [
        { path: "blob.bin", content: "\u0000\u0001\u0002" },
        { path: ".npmrc", content: "x" },
        { path: "a.txt", content: "a\r\n" },
      ]),
      ruleContext(
        pack([
          { path: "package.json", content: '{"name":"x"}' },
          { path: "a.txt", content: "a\r\n" },
        ]),
        pack([
          { path: "package.json", content: '{"name":"x"}' },
          { path: "a.txt", content: "a\n" },
        ]),
      ),
    );
    const seen = new Map<string, string[]>();
    for (const context of contexts) {
      for (const finding of runRules(context)) {
        const keys = acknowledgeKeys(finding);
        if (keys.length > 0) {
          seen.set(finding.id, keys);
        }
      }
    }
    expect([...seen.keys()].sort()).toEqual([...ACKNOWLEDGEABLE_RULES.keys()].sort());
    expect(seen.get("dependency-added")).toEqual(["dependencies.left-pad"]);
    expect(seen.get("entry-point-changed")).toEqual(["main"]);
    expect(seen.get("manifest-field-changed")).toEqual(["gitHead"]);
    expect(seen.get("script-changed")).toEqual(["scripts.test"]);
    expect(seen.get("lifecycle-script-changed")).toEqual(["scripts.prepare"]);
  });
});
