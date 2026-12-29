import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { main, pendingStages, readStageResult } from "./release-stage.mjs";

const item = (over = {}) => ({
  id: "0b0e3c4e-6a3f-4f0e-9a51-1f1d6f6f2a10",
  packageName: "releaseproof",
  version: "0.3.0",
  status: "pending",
  ...over,
});

describe("pendingStages", () => {
  it("finds the staged item of this version", () => {
    const list = JSON.stringify([item({ version: "0.2.9", id: "other" }), item()]);
    expect(pendingStages(list, "releaseproof", "0.3.0")).toEqual([item()]);
  });

  it("finds nothing in an empty list, the JSON npm prints when nothing is staged", () => {
    expect(pendingStages("[]", "releaseproof", "0.3.0")).toEqual([]);
  });

  it("ignores other versions and other packages", () => {
    const list = JSON.stringify([
      item({ version: "0.3.0-rc.1" }),
      item({ version: "0.3.00" }),
      item({ packageName: "releaseproof-other" }),
    ]);
    expect(pendingStages(list, "releaseproof", "0.3.0")).toEqual([]);
  });

  it("counts an item in any status, such as validating right after staging", () => {
    const list = JSON.stringify([item({ status: "validating" }), item({ status: undefined })]);
    expect(pendingStages(list, "releaseproof", "0.3.0")).toHaveLength(2);
  });

  it.each([
    ["no output", ""],
    ["text instead of JSON", 'No staged versions of package name "releaseproof".'],
    ["an error object", '{"error":{"code":"E401","summary":"Unauthorized"}}'],
    ["the registry's page object", '{"items":[],"total":0}'],
    ["null", "null"],
    ["an item without a version", JSON.stringify([{ id: "x", packageName: "releaseproof" }])],
    ["an item without a package name", JSON.stringify([{ id: "x", version: "0.3.0" }])],
    ["an item that is not an object", JSON.stringify(["0.3.0"])],
  ])("refuses %s instead of reading it as nothing staged", (_, output) => {
    expect(() => pendingStages(output, "releaseproof", "0.3.0")).toThrow(/npm stage list/);
  });
});

describe("readStageResult", () => {
  const conflict =
    'npm error code E409\nnpm error 409 Conflict - POST https://registry.npmjs.org/-/stage/package/releaseproof - Cannot stage previously published version "0.3.0".\n';

  it("reads the stage id of a successful publish", () => {
    const stdout = JSON.stringify({ releaseproof: { id: "releaseproof@0.3.0", stageId: "abc" } });
    expect(readStageResult({ stdout, stderr: "", exitCode: 0 })).toEqual({
      kind: "staged",
      stageId: "abc",
    });
  });

  it.each([
    ["no output", ""],
    ["output that is not JSON", "published"],
    ["no stage id", JSON.stringify({ releaseproof: { id: "releaseproof@0.3.0" } })],
    ["an empty stage id", JSON.stringify({ releaseproof: { stageId: "" } })],
    ["a stage id that is not text", JSON.stringify({ releaseproof: { stageId: 7 } })],
    ["an empty object", "{}"],
  ])("fails a publish that exits 0 with %s", (_, stdout) => {
    expect(readStageResult({ stdout, stderr: "", exitCode: 0 })).toEqual({ kind: "failed" });
  });

  it("recognises the 409 of a version that is already staged, on stderr", () => {
    expect(readStageResult({ stdout: "", stderr: conflict, exitCode: 1 })).toEqual({
      kind: "conflict",
    });
  });

  it("recognises it in the JSON error npm prints on stdout", () => {
    const stdout = JSON.stringify({
      error: {
        code: "E409",
        summary:
          '409 Conflict - POST https://registry.npmjs.org/-/stage/package/releaseproof - Cannot stage previously published version "0.3.0".',
      },
    });
    expect(readStageResult({ stdout, stderr: "", exitCode: 1 })).toEqual({ kind: "conflict" });
  });

  it.each([
    ["another 409", "npm error code E409\nnpm error 409 Conflict - something else\n"],
    ["the message without a 409", "npm error Cannot stage previously published version\n"],
    ["a 403", "npm error code E403\nnpm error 403 Forbidden - POST https://registry.npmjs.org\n"],
    ["a network error", "npm error code ECONNRESET\n"],
    ["no output", ""],
  ])("fails on %s", (_, stderr) => {
    expect(readStageResult({ stdout: "", stderr, exitCode: 1 })).toEqual({ kind: "failed" });
  });

  it("never reads a stage id from a publish that failed", () => {
    const stdout = JSON.stringify({ releaseproof: { stageId: "abc" } });
    expect(readStageResult({ stdout, stderr: "", exitCode: 1 })).toEqual({ kind: "failed" });
  });
});

describe("main", () => {
  const env = { PACKAGE: "releaseproof", VERSION: "0.3.0" };
  const run = (argv, files = {}, environment = env) => {
    const seen = { log: [], output: {}, summary: [] };
    const code = main(argv, environment, {
      read: (path) => {
        if (!(path in files)) throw new Error(`ENOENT: ${path}`);
        return files[path];
      },
      log: (line) => seen.log.push(line),
      output: (key, value) => {
        seen.output[key] = value;
      },
      summary: (markdown) => seen.summary.push(markdown),
    });
    return { code, ...seen };
  };

  it("stages a version that is not staged yet", () => {
    const result = run(["pending", "list.json"], { "list.json": "[]" });
    expect(result).toMatchObject({ code: 0, output: { stage: "true" }, summary: [] });
  });

  it("skips a version that is already staged, green, and says how to go on", () => {
    const result = run(["pending", "list.json"], { "list.json": JSON.stringify([item()]) });
    expect(result).toMatchObject({ code: 0, output: { stage: "false" } });
    expect(result.log).toContain(
      "::notice::releaseproof@0.3.0 is already staged; approve or reject it first",
    );
    expect(result.summary.join("\n")).toContain(`stage approve ${item().id}`);
    expect(result.summary.join("\n")).toContain(`stage reject ${item().id}`);
  });

  it("stages nothing when the listing cannot be read", () => {
    for (const files of [{}, { "list.json": "" }, { "list.json": '{"error":{}}' }]) {
      const result = run(["pending", "list.json"], files);
      expect(result.code, JSON.stringify(files)).toBe(1);
      expect(result.output, JSON.stringify(files)).toEqual({});
      expect(result.log.at(-1)).toMatch(/^::error::.*not staging releaseproof@0\.3\.0$/);
    }
  });

  it("hands the stage id of a successful publish to verify-staged", () => {
    const files = { out: JSON.stringify({ releaseproof: { stageId: "abc" } }), err: "" };
    expect(run(["result", "out", "err", "0"], files)).toMatchObject({
      code: 0,
      output: { "stage-id": "abc" },
    });
  });

  it("ends green without a stage id on the 409 of an already staged version", () => {
    const files = {
      out: "",
      err: 'npm error 409 Conflict - POST https://registry.npmjs.org/-/stage/package/releaseproof - Cannot stage previously published version "0.3.0".',
    };
    const result = run(["result", "out", "err", "1"], files);
    expect(result).toMatchObject({ code: 0, output: { "stage-id": "" } });
    expect(result.log.at(-1)).toMatch(/^::warning::/);
    expect(result.summary.join("\n")).toContain("409 Conflict");
  });

  it("fails on every other publish error and on an unreadable exit code", () => {
    const files = { out: "", err: "npm error code E403\n" };
    expect(run(["result", "out", "err", "1"], files)).toMatchObject({ code: 1, output: {} });
    const staged = { out: JSON.stringify({ releaseproof: { stageId: "abc" } }), err: "" };
    expect(run(["result", "out", "err", ""], staged)).toMatchObject({ code: 1, output: {} });
    expect(run(["result", "out", "err", "oops"], staged)).toMatchObject({ code: 1, output: {} });
    expect(run(["result", "out", "err"], staged)).toMatchObject({ code: 1, output: {} });
  });

  it("fails without a package, a version or a known command", () => {
    expect(run(["pending", "list.json"], { "list.json": "[]" }, {}).code).toBe(1);
    expect(run(["approve"]).code).toBe(1);
    expect(run([]).code).toBe(1);
  });

  it("keeps registry text from starting a workflow command", () => {
    const list = JSON.stringify([item({ id: "x\n::error::boom", status: "::set-output" })]);
    const result = run(["pending", "list.json"], { "list.json": list });
    for (const line of result.log) {
      expect(line.includes("\n")).toBe(false);
      expect(line.slice(2)).not.toContain("::error::");
    }
  });
});

describe("release.yml", () => {
  const workflow = readFileSync(new URL("../workflows/release.yml", import.meta.url), "utf8");
  /** The text of one step, from its name to the next step. */
  const step = (name) => {
    const start = workflow.indexOf(`      - name: ${name}`);
    expect(start, name).toBeGreaterThan(-1);
    const end = workflow.indexOf("\n      - ", start + 1);
    return workflow.slice(start, end === -1 ? undefined : end);
  };
  const pending = "Skip a version that is already staged";
  const pack = "Pack with pnpm and refuse a manifest with pnpm-only specifiers";
  const publish = "npm stage publish (trusted publishing, provenance)";

  it("looks for a pending stage before it packs and publishes", () => {
    const order = [pending, pack, publish].map((name) => workflow.indexOf(`- name: ${name}`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(step(pending)).toContain('npm stage list "$PACKAGE" --json > /tmp/stage-list.json');
    expect(step(pending)).toContain("release-stage.mjs pending /tmp/stage-list.json");
  });

  it("packs and publishes only when that step said the version is not staged", () => {
    for (const name of [pack, publish]) {
      expect(step(name), name).toContain("if: steps.pending.outputs.stage == 'true'");
    }
    expect(step(pending)).toContain("if: steps.decide.outputs.stage == 'true'");
  });

  it("stages nothing when the token for the listing is missing", () => {
    expect(step(pending)).toMatch(
      /if \[ -z "\$NODE_AUTH_TOKEN" \]; then\n.*::error::.*\n\s+exit 1/,
    );
  });

  it("gives the stage token to the listing only, never to the publish step", () => {
    const stageJob = workflow.slice(
      workflow.indexOf("\n  stage:"),
      workflow.indexOf("\n  verify-staged:"),
    );
    expect(stageJob.match(/secrets\./g)).toHaveLength(1);
    expect(step(pending)).toMatch(/NODE_AUTH_TOKEN: \$\{\{ secrets\.NPM_STAGE_TOKEN \}\}/);
  });

  it("lets the script read the publish result, whatever npm's exit code", () => {
    const text = step(publish);
    expect(text).toContain("set +e");
    expect(text).toContain("CODE=$?");
    expect(text).toContain('release-stage.mjs" result /tmp/stage.json /tmp/stage.err "$CODE"');
    expect(text).not.toContain("| tee");
  });
});

describe("RELEASING.md", () => {
  const workflow = readFileSync(new URL("../workflows/release.yml", import.meta.url), "utf8");
  const guide = readFileSync(new URL("../../RELEASING.md", import.meta.url), "utf8").replace(
    /\s+/g,
    " ",
  );
  /** Job names are indented by four spaces in the workflow, step names by six and a dash. */
  const jobs = [...workflow.matchAll(/^ {4}name: (.+)$/gm)].map((match) => match[1]);
  const steps = [...workflow.matchAll(/^ {6}- name: (.+)$/gm)].map((match) => match[1]);

  it("reads the job and step names out of the workflow", () => {
    expect(jobs).toEqual([
      "Version Packages PR",
      "Stage the release with provenance",
      "Verify the staged release with releaseproof itself",
    ]);
    expect(steps).toContain("Skip a version that is already staged");
  });

  it("names the two jobs that make a release, as the workflow names them", () => {
    for (const job of jobs.slice(1)) {
      expect(guide, job).toContain(`"${job}" job`);
    }
  });

  it("only quotes steps and jobs that the workflow has", () => {
    const quoted = [...guide.matchAll(/"([^"]+)" (step|job)/g)].map((match) => match[1]);
    expect(quoted.length).toBeGreaterThan(4);
    const known = new Set([...jobs, ...steps]);
    expect(quoted.filter((name) => !known.has(name))).toEqual([]);
  });

  it("gives the approve and reject commands the way the workflow's summaries do", () => {
    expect(workflow).toContain("npx -y npm@latest stage approve");
    expect(guide).toContain("npx -y npm@latest stage approve <stage-id>");
    expect(guide).toContain("npx -y npm@latest stage reject <stage-id>");
    expect(guide).toContain("releaseproof-report-<version>");
    expect(workflow).toMatch(
      /name: releaseproof-report-\$\{\{ needs\.stage\.outputs\.version \}\}/,
    );
    expect(workflow).toContain("retention-days: 90");
    expect(guide).toContain("for 90 days");
  });

  it("names the workflow that checks the published version, as that workflow names itself", () => {
    const verify = readFileSync(
      new URL("../workflows/verify-release.yml", import.meta.url),
      "utf8",
    );
    expect(verify).toMatch(/^name: Verify published release$/m);
    expect(verify).toMatch(/^ {2}release:\n {4}types: \[published\]$/m);
    expect(verify).toMatch(/^ {2}workflow_dispatch:$/m);
    expect(guide).toContain('"Verify published release" workflow');
  });

  it("names the summaries the stage script writes", () => {
    const script = readFileSync(new URL("./release-stage.mjs", import.meta.url), "utf8");
    for (const heading of ["Already staged", "Not staged: 409 Conflict"]) {
      expect(script, heading).toContain(`## ${heading}`);
      expect(guide, heading).toContain(`"${heading}" summary`);
    }
  });
});
