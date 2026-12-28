// Decisions of the stage job in .github/workflows/release.yml that are easier to test here
// than in shell:
//
//   pending <list.json>                     Is this version already staged and waiting for
//                                           approval? Then it must not be staged again: every
//                                           `npm stage publish` writes a provenance entry to
//                                           Rekor before the registry answers (issue #107).
//   result <stdout> <stderr> <exit code>    Reads what `npm stage publish --json` did.
//
// Both fail closed: anything this script does not understand ends the job with an error and
// nothing more is staged.

import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * The staged items of `name@version` in the output of `npm stage list <name> --json`.
 * Throws when the output is not the list npm prints, so an unreadable listing is never
 * taken for "nothing is staged".
 */
export function pendingStages(listJson, name, version) {
  let items;
  try {
    items = JSON.parse(listJson);
  } catch {
    throw new Error("npm stage list did not print JSON");
  }
  if (!Array.isArray(items)) {
    throw new Error("npm stage list did not print a list of staged items");
  }
  for (const item of items) {
    if (typeof item?.packageName !== "string" || typeof item?.version !== "string") {
      throw new Error("npm stage list printed an item without a package name and a version");
    }
  }
  return items.filter((item) => item.packageName === name && item.version === version);
}

/**
 * What `npm stage publish --json` did:
 * - `{ kind: "staged", stageId }` when it staged the tarball;
 * - `{ kind: "conflict" }` when the registry refused with 409 because this version is already
 *   staged or published (issue #79);
 * - `{ kind: "failed" }` for everything else.
 */
export function readStageResult({ stdout, stderr, exitCode }) {
  if (exitCode === 0) {
    let stageId;
    try {
      stageId = Object.values(JSON.parse(stdout))[0]?.stageId;
    } catch {
      return { kind: "failed" };
    }
    return typeof stageId === "string" && stageId !== ""
      ? { kind: "staged", stageId }
      : { kind: "failed" };
  }
  const text = `${stdout}\n${stderr}`;
  if (/\bE?409\b/.test(text) && /Cannot stage previously published version/.test(text)) {
    return { kind: "conflict" };
  }
  return { kind: "failed" };
}

/** GitHub cuts a workflow command at a newline and reads `::` as a separator. */
const oneLine = (text) => String(text).replace(/\s+/g, " ").replaceAll("::", ": :");

const waysOut = (id) => [
  `- Approve it with 2FA once its check says MATCHES SOURCE: \`npx -y npm@latest stage approve ${id}\``,
  `- Or reject it: \`npx -y npm@latest stage reject ${id}\``,
  "- Or merge the Version Packages PR, so the next push stages a new version.",
];

/** Runs one command; returns the process exit code. `io` is injected by the tests. */
export function main(argv, env, io) {
  const [command, ...args] = argv;
  const name = env.PACKAGE;
  const version = env.VERSION;
  if (!name || !version) {
    io.log("::error::PACKAGE and VERSION must be set");
    return 1;
  }

  if (command === "pending") {
    let staged;
    try {
      staged = pendingStages(io.read(args[0]), name, version);
    } catch (error) {
      io.log(`::error::${oneLine(error.message)}; not staging ${name}@${version}`);
      return 1;
    }
    if (staged.length === 0) {
      io.log(`${name}@${version} is not staged yet`);
      io.output("stage", "true");
      return 0;
    }
    const ids = staged.map((item) => oneLine(item.id ?? "<stage id>"));
    for (const item of staged) {
      io.log(oneLine(`already staged: ${item.id} (status: ${item.status ?? "unknown"})`));
    }
    io.log(`::notice::${name}@${version} is already staged; approve or reject it first`);
    io.summary(
      [
        "## Already staged",
        "",
        `\`${name}@${version}\` is staged and waits for a decision. Nothing was staged again.`,
        "",
        ...waysOut(ids[0]),
      ].join("\n"),
    );
    io.output("stage", "false");
    return 0;
  }

  if (command === "result") {
    const result = readStageResult({
      stdout: io.read(args[0]),
      stderr: io.read(args[1]),
      // Number("") is 0: an exit code that is not a number must not read as success.
      exitCode: /^\d+$/.test(args[2] ?? "") ? Number(args[2]) : Number.NaN,
    });
    if (result.kind === "staged") {
      io.output("stage-id", result.stageId);
      return 0;
    }
    if (result.kind === "conflict") {
      io.log(
        `::warning::the registry refused ${name}@${version}: this version is already staged or published. npm signed provenance for this attempt before the registry answered, so Rekor has one more entry for it.`,
      );
      io.summary(
        [
          "## Not staged: 409 Conflict",
          "",
          `The registry already has \`${name}@${version}\`, staged or published. If it is staged (\`npx -y npm@latest stage list ${name}\` shows its id):`,
          "",
          ...waysOut("<stage id>"),
        ].join("\n"),
      );
      io.output("stage-id", "");
      return 0;
    }
    io.log(`::error::npm stage publish failed for ${name}@${version}`);
    return 1;
  }

  io.log(`::error::unknown command ${oneLine(command)}`);
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main(process.argv.slice(2), process.env, {
    read: (path) => readFileSync(path, "utf8"),
    log: (line) => console.log(line),
    output: (key, value) => appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`),
    summary: (markdown) => appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`),
  });
}
