import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ACKNOWLEDGEABLE_RULES,
  MAX_ACKNOWLEDGEMENTS,
  MAX_POLICY_BYTES,
  MAX_REASON_LENGTH,
  POLICY_SCHEMA_URL,
  parsePolicy,
  pathMatches,
  pathPatternProblem,
} from "./policy.js";

const root = new URL("../../../../", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, root), "utf8");

function policy(value: unknown) {
  return parsePolicy(JSON.stringify(value));
}

const reason = "written by release.yml after the build";

describe("parsePolicy", () => {
  it("reads every key of a complete file", () => {
    expect(
      policy({
        $schema: POLICY_SCHEMA_URL,
        repository: "https://github.com/acme/widgets",
        build: { command: "pnpm run build", node: 22 },
        acknowledge: [
          { rule: "file-added", path: "dist/build-info.json", reason },
          { rule: "manifest-field-changed", field: "gitHead", reason: "added by npm publish" },
        ],
      }),
    ).toEqual({
      policy: {
        repository: "https://github.com/acme/widgets",
        build: { command: "pnpm run build", node: 22 },
        acknowledge: [
          { rule: "file-added", kind: "path", target: "dist/build-info.json", reason, index: 0 },
          {
            rule: "manifest-field-changed",
            kind: "field",
            target: "gitHead",
            reason: "added by npm publish",
            index: 1,
          },
        ],
      },
      problems: [],
    });
  });

  it("accepts an empty object: every key is optional", () => {
    expect(policy({})).toEqual({ policy: { build: {}, acknowledge: [] }, problems: [] });
  });

  it.each([
    ["not json {", "is not valid JSON; nothing in it is used"],
    ["[]", "must be a JSON object; nothing in it is used"],
    ['"text"', "must be a JSON object; nothing in it is used"],
    ["null", "must be a JSON object; nothing in it is used"],
    ["", "is not valid JSON; nothing in it is used"],
  ])("uses nothing of %j", (text, problem) => {
    expect(parsePolicy(text)).toEqual({
      policy: { build: {}, acknowledge: [] },
      problems: [problem],
    });
  });

  it("does not read a file over the size cap", () => {
    const big = JSON.stringify({ build: { command: "x".repeat(MAX_POLICY_BYTES) } });
    expect(parsePolicy(big)).toEqual({
      policy: { build: {}, acknowledge: [] },
      problems: ["is larger than 64 KiB and was not read"],
    });
  });

  it("reports unknown keys and still uses the rest", () => {
    const read = policy({
      workflow: ".github/workflows/release.yml",
      build: { node: 20, image: "node:20" },
    });
    expect(read.policy.build).toEqual({ node: 20 });
    expect(read.problems).toEqual([
      'unknown key "workflow"; this version of releaseproof does not use it',
      'unknown key "image" in "build"',
    ]);
  });

  it.each([
    [{ repository: "not a repository" }, '"repository" must be a GitHub repository'],
    [{ repository: 7 }, '"repository" must be a GitHub repository'],
    [{ repository: "https://gitlab.com/a/b" }, '"repository" must be a GitHub repository'],
    [{ build: "pnpm build" }, '"build" must be an object'],
    [{ build: { command: "" } }, '"build.command" must be one line of text'],
    [{ build: { command: "a\nb" } }, '"build.command" must be one line of text'],
    [{ build: { command: ["npm", "run"] } }, '"build.command" must be one line of text'],
    [{ build: { node: "22" } }, '"build.node" must be a Node.js major version as a number'],
    [{ build: { node: 22.5 } }, '"build.node" must be a Node.js major version as a number'],
    [{ build: { node: 9 } }, '"build.node" must be a Node.js major version as a number'],
    [{ build: { node: 41 } }, '"build.node" must be a Node.js major version as a number'],
    [{ acknowledge: {} }, '"acknowledge" must be a list'],
    [{ $schema: 1 }, '"$schema" must be a string'],
  ])("does not use %j", (value, problem) => {
    const read = policy(value);
    expect(read.policy).toEqual({ build: {}, acknowledge: [] });
    expect(read.problems).toHaveLength(1);
    expect(read.problems[0]).toContain(problem);
  });

  it("accepts the repository forms --repo accepts", () => {
    expect(policy({ repository: "acme/widgets" }).policy.repository).toBe("acme/widgets");
    expect(policy({ repository: " https://github.com/acme/widgets.git " }).problems).toEqual([]);
  });

  describe("acknowledge entries", () => {
    const entry = (value: unknown) => policy({ acknowledge: [value] });

    it.each([
      ["a string", "acknowledge[0] must be an object"],
      [{ rule: "file-added", path: "a.js", reason, extra: 1 }, 'has an unknown key "extra"'],
      [{ rule: "file-added", path: "a.js" }, 'needs a "reason"'],
      [{ rule: "file-added", path: "a.js", reason: "  " }, 'needs a "reason"'],
      [{ rule: "file-added", path: "a.js", reason: "two\nlines" }, 'needs a "reason"'],
      [{ rule: "file-added", path: "a.js", reason: "esc\u001b[31m" }, 'needs a "reason"'],
      [{ rule: "file-added", path: "a.js", reason: "flip\u202e" }, 'needs a "reason"'],
      [
        { rule: "file-added", path: "a.js", reason: "x".repeat(MAX_REASON_LENGTH + 1) },
        'needs a "reason"',
      ],
      [{ rule: "file-added", reason }, 'needs a "path"'],
      [{ rule: "file-added", field: "main", reason }, 'is acknowledged by "path", not by "field"'],
      [
        { rule: "file-added", path: "a.js", field: "main", reason },
        'is acknowledged by "path", not by "field"',
      ],
      [{ rule: "manifest-field-changed", reason }, 'needs a "field"'],
      [
        { rule: "manifest-field-changed", path: "package.json", reason },
        'is acknowledged by "field", not by "path"',
      ],
      [{ path: "a.js", reason }, "is not a finding that can be acknowledged"],
      [{ rule: 4, path: "a.js", reason }, "is not a finding that can be acknowledged"],
      [{ rule: "no-such-rule", path: "a.js", reason }, "is not a finding that can be acknowledged"],
      [{ rule: "constructor", path: "a.js", reason }, "is not a finding that can be acknowledged"],
      [{ rule: "__proto__", path: "a.js", reason }, "is not a finding that can be acknowledged"],
    ])("does not use %j", (value, problem) => {
      const read = entry(value);
      expect(read.policy.acknowledge).toEqual([]);
      expect(read.problems).toHaveLength(1);
      expect(read.problems[0]).toContain(problem);
    });

    // The acceptance criterion of #244: these can never be waved through.
    it.each([
      "install-script-added",
      "install-script-changed",
      "native-code-added",
      "obfuscated-code-added",
      "file-type-changed",
      "tarball-problem",
      "manifest-unreadable",
      "provenance-invalid",
      "provenance-claim-mismatch",
      "provenance-repository-unexpected",
      "provenance-repository-differs-from-manifest",
      "provenance-trigger-unusual",
      "provenance-ref-unusual",
      "provenance-workflow-unexpected",
      "provenance-ref-unexpected",
      "provenance-missing",
      "publish-attestation-invalid",
      "policy-problem",
      "rebuild-manifest-unreadable",
      // High, not critical, and still never acknowledged: it points at risky lines.
      "suspicious-code-added",
    ])("refuses an entry for %s", (rule) => {
      for (const target of [{ path: "package.json" }, { field: "scripts.postinstall" }]) {
        const read = entry({ rule, ...target, reason });
        expect(read.policy.acknowledge).toEqual([]);
        expect(read.problems[0]).toContain("is not a finding that can be acknowledged");
        expect(read.problems[0]).toContain("critical findings");
      }
    });

    it.each([
      ["*", 'a lone "*" would cover every file'],
      ["**", 'only one "*" is allowed'],
      ["dist/**", 'only one "*" is allowed'],
      ["dist/*.js", 'only one "*" is allowed, as the last character'],
      ["*/index.js", 'only one "*" is allowed, as the last character'],
      ["dist/*/a*", 'only one "*" is allowed'],
      ["/etc/passwd", "paths are relative to the package root"],
      ["./dist/a.js", "paths are relative to the package root"],
      ["dist/../x", 'paths cannot have empty, "." or ".." parts'],
      ["dist//x", 'paths cannot have empty, "." or ".." parts'],
      ["dist/./x", 'paths cannot have empty, "." or ".." parts'],
      ["dist/", 'paths cannot have empty, "." or ".." parts'],
      ["dist\\x.js", 'use "/" between directories'],
    ])("refuses the path %j", (path, problem) => {
      expect(pathPatternProblem(path)).toContain(problem);
      const read = entry({ rule: "file-added", path, reason });
      expect(read.policy.acknowledge).toEqual([]);
      expect(read.problems[0]).toContain(problem);
    });

    it.each(["a.js", "dist/build-info.json", "dist/chunk-*", "dist/*", "@scope/x.js", "a b.txt"])(
      "accepts the path %j",
      (path) => {
        expect(pathPatternProblem(path)).toBeUndefined();
        expect(entry({ rule: "file-added", path, reason }).problems).toEqual([]);
      },
    );

    it("keeps the valid entries when one is wrong, with their positions in the file", () => {
      const read = policy({
        acknowledge: [
          { rule: "file-added", path: "a.js", reason },
          { rule: "native-code-added", path: "b.node", reason },
          { rule: "file-missing", path: "c.js", reason },
        ],
      });
      expect(read.policy.acknowledge.map((item) => [item.index, item.rule])).toEqual([
        [0, "file-added"],
        [2, "file-missing"],
      ]);
      expect(read.problems).toHaveLength(1);
      expect(read.problems[0]).toMatch(/^acknowledge\[1\]/);
    });

    it("reads only the first entries of a very long list and says so", () => {
      const many = Array.from({ length: MAX_ACKNOWLEDGEMENTS + 5 }, (_, i) => ({
        rule: "file-added",
        path: `f${i}.js`,
        reason,
      }));
      const read = policy({ acknowledge: many });
      expect(read.policy.acknowledge).toHaveLength(MAX_ACKNOWLEDGEMENTS);
      expect(read.problems).toEqual([
        `"acknowledge" has ${MAX_ACKNOWLEDGEMENTS + 5} entries; only the first ${MAX_ACKNOWLEDGEMENTS} are read`,
      ]);
    });
  });

  it("never echoes control characters or long values from the file", () => {
    const read = policy({
      "bad\u001b[31mkey": 1,
      repository: `x\u009b31m${"y".repeat(500)}`,
      acknowledge: [{ rule: "evil\u2028rule\u202e", path: "a", reason }],
    });
    expect(read.problems).toHaveLength(3);
    for (const problem of read.problems) {
      expect(problem).not.toMatch(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u);
      expect(problem.length).toBeLessThan(300);
    }
  });

  it("never throws, whatever the text is", () => {
    const samples = [
      '{"acknowledge":[null,1,[],{}]}',
      '{"build":null,"repository":null,"acknowledge":null}',
      '{"__proto__":{"build":{"command":"x"}}}',
      '{"acknowledge":[{"rule":"file-added","path":{"toString":1},"reason":"r"}]}',
      "\u0000",
      "9".repeat(400),
    ];
    for (const sample of samples) {
      expect(() => parsePolicy(sample)).not.toThrow();
    }
    // A "__proto__" key is an unknown key like any other; it sets nothing.
    const polluted = parsePolicy('{"__proto__":{"build":{"command":"x"}}}');
    expect(polluted.policy).toEqual({ build: {}, acknowledge: [] });
    expect(polluted.problems).toHaveLength(1);
  });
});

describe("pathMatches", () => {
  it.each([
    ["dist/a.js", "dist/a.js", true],
    ["dist/a.js", "dist/a.jsx", false],
    ["dist/a.js", "DIST/a.js", false],
    ["dist/chunk-*", "dist/chunk-3fa9.js", true],
    ["dist/chunk-*", "dist/chunk-", true],
    ["dist/chunk-*", "dist/chunk-a/b.js", false],
    ["dist/chunk-*", "dist/other.js", false],
    ["dist/*", "dist/a.js", true],
    ["dist/*", "dist/sub/a.js", false],
    ["dist/*", "dist", false],
    ["dist/*", "distant/a.js", false],
    ["a?.js", "ab.js", false],
    ["a?.js", "a?.js", true],
  ])("%j against %j is %j", (pattern, path, expected) => {
    expect(pathMatches(pattern, path)).toBe(expected);
  });
});

describe("the published schema and the docs", () => {
  const schema = JSON.parse(read("website/schema/v1.json"));

  it("is published at the URL the docs name", () => {
    expect(schema.$id).toBe(POLICY_SCHEMA_URL);
    expect(read("docs/policy.md")).toContain(POLICY_SCHEMA_URL);
  });

  it("allows exactly the keys the parser reads", () => {
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties)).toEqual([
      "$schema",
      "repository",
      "build",
      "acknowledge",
    ]);
    expect(Object.keys(schema.properties.build.properties)).toEqual(["command", "node"]);
    expect(schema.properties.acknowledge.maxItems).toBe(MAX_ACKNOWLEDGEMENTS);
    expect(schema.$defs.reason.maxLength).toBe(MAX_REASON_LENGTH);
    const node = schema.properties.build.properties.node;
    expect([node.type, node.minimum, node.maximum]).toEqual(["integer", 10, 40]);
  });

  it("lists exactly the rules that can be acknowledged, by path or by field", () => {
    const [byPath, byField] = schema.properties.acknowledge.items.oneOf;
    const rules = (kind: string) =>
      [...ACKNOWLEDGEABLE_RULES].filter(([, value]) => value === kind).map(([rule]) => rule);
    expect(byPath.properties.rule.enum).toEqual(rules("path"));
    expect(byPath.required).toEqual(["rule", "path", "reason"]);
    expect(byField.properties.rule.enum).toEqual(rules("field"));
    expect(byField.required).toEqual(["rule", "field", "reason"]);
    for (const variant of [byPath, byField]) {
      expect(variant.additionalProperties).toBe(false);
    }
  });

  it("accepts and refuses the same paths as the parser", () => {
    const pattern = new RegExp(
      schema.properties.acknowledge.items.oneOf[0].properties.path.pattern,
    );
    for (const path of ["a.js", "dist/chunk-*", "dist/*"]) {
      expect(pattern.test(path)).toBe(true);
    }
    for (const path of ["*", "**", "dist/**", "dist/*.js", "dist\\a.js"]) {
      expect(pattern.test(path)).toBe(false);
    }
  });

  it("docs/policy.md names every rule that can be acknowledged, and its examples are valid", () => {
    const doc = read("docs/policy.md");
    for (const rule of ACKNOWLEDGEABLE_RULES.keys()) {
      expect(doc, `docs/policy.md does not mention ${rule}`).toContain(`\`${rule}\``);
    }
    const blocks = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => match[1] ?? "");
    expect(blocks.length).toBeGreaterThanOrEqual(2);
    const [whole, single] = blocks;
    expect(parsePolicy(whole ?? "").problems).toEqual([]);
    expect(parsePolicy(whole ?? "").policy.acknowledge).toHaveLength(1);
    expect(parsePolicy(`{"acknowledge":[${single}]}`).problems).toEqual([]);
  });
});
