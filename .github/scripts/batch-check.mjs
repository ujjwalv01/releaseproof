// The list and the table of .github/workflows/batch-check.yml, which checks many releases in
// parallel:
//
//   plan             Reads PACKAGES, a list of <name>@<version> separated by spaces, commas or
//                    new lines, and writes the job matrix. One bad entry refuses the whole list.
//   record <file>    Writes what one check job ended with, also when the check itself failed.
//   summary <dir>    Reads every record and report in <dir> and writes one table.
//
// The table is built from the plan, not from the files that arrived: a check whose result is
// missing or unreadable is shown as "could not verify", never left out and never a match.

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** More would keep every runner of the account busy for hours. */
export const MAX_PACKAGES = 60;

// The rules of parseSpec in packages/core/src/registry/spec.ts; the tests compare the two.
const NAME_RE = /^(@[A-Za-z0-9-~][A-Za-z0-9-._~]*\/)?[A-Za-z0-9-~][A-Za-z0-9-._~]*$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const VERDICTS = {
  "matches-source": "✅ matches source",
  "differs-from-source": "❌ differs from source",
  "could-not-verify": "⚠️ could not verify",
};

/** `{ name, version }` of an exact `<name>@<version>`, or undefined. */
export function readSpec(entry) {
  const at = entry.lastIndexOf("@");
  const name = entry.slice(0, Math.max(at, 0));
  const version = entry.slice(at + 1).replace(/^[v=]/, "");
  if (at <= 0 || name.length > 214 || !NAME_RE.test(name) || !VERSION_RE.test(version)) {
    return undefined;
  }
  return { name, version };
}

/** The checks to run, in the order given, without duplicates. Throws on anything unclear. */
export function planChecks(list) {
  const entries = list.split(/[\s,]+/).filter((entry) => entry !== "");
  if (entries.length === 0) {
    throw new Error("the list is empty; give at least one <name>@<version>");
  }
  const bad = entries.filter((entry) => !readSpec(entry));
  if (bad.length > 0) {
    const shown = bad.slice(0, 10).map((entry) => JSON.stringify(entry.slice(0, 80)));
    throw new Error(
      `${bad.length} of ${entries.length} entries are not <name>@<exact version>: ${shown.join(", ")}`,
    );
  }
  const checks = new Map();
  for (const entry of entries) {
    const { name, version } = readSpec(entry);
    const spec = `${name}@${version}`;
    if (!checks.has(spec)) {
      checks.set(spec, { id: checks.size + 1, name, version });
    }
  }
  if (checks.size > MAX_PACKAGES) {
    throw new Error(
      `${checks.size} packages are too many for one run; the limit is ${MAX_PACKAGES}`,
    );
  }
  return [...checks.values()];
}

/**
 * Text from a package, a repository or an error, for one table cell. Every character that could
 * mean something in Markdown or HTML becomes a character reference, so it stays text.
 */
export function cell(text, limit = 240) {
  const line = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  const short = line.length > limit ? `${line.slice(0, limit)}…` : line;
  return [...short]
    .map((char) => (/[A-Za-z0-9 …]/.test(char) ? char : `&#${char.codePointAt(0)};`))
    .join("");
}

/**
 * One row's facts. A verdict counts only when the record and the report agree on it and the
 * report is about the planned release.
 */
export function readResult(check, record, report) {
  const unknown = (reason) => ({ check, verdict: "could-not-verify", reason, report: undefined });
  if (!record) {
    return unknown("the job ended without a result; see its log");
  }
  if (!report) {
    return unknown(record.summary || "the check itself failed; see the log of its job");
  }
  if (report.package?.name !== check.name || report.package?.version !== check.version) {
    return unknown("the report is about another release");
  }
  const verdict = report.verdict?.status;
  if (!Object.hasOwn(VERDICTS, verdict) || verdict !== record.verdict) {
    return unknown("the report and the result of the job do not agree");
  }
  return { check, verdict, reason: report.verdict.summary ?? "", report };
}

function sourceOf(report) {
  const repository = report?.source?.repository?.replace(/^https:\/\/github\.com\//, "");
  return repository ? `${repository}@${String(report.source.commit ?? "").slice(0, 7)}` : "";
}

function findingsOf(report) {
  if (!report) {
    return "";
  }
  const counts = report.verdict.counts ?? {};
  const parts = ["critical", "high", "medium", "low", "info"]
    .filter((severity) => counts[severity] > 0)
    .map((severity) => `${counts[severity]} ${severity}`);
  return parts.join(", ") || "none";
}

function minutes(report) {
  return Number.isFinite(report?.durationMs)
    ? `${(report.durationMs / 60_000).toFixed(1)} min`
    : "";
}

/** Markdown for the job summary. */
export function renderTable(results) {
  const count = (verdict) => results.filter((result) => result.verdict === verdict).length;
  const lines = [
    `## ${results.length} ${results.length === 1 ? "release" : "releases"} checked`,
    "",
    Object.entries(VERDICTS)
      .map(([verdict, label]) => `${label}: **${count(verdict)}**`)
      .join(" · "),
    "",
    "| Release | Verdict | Provenance | Source | Findings | Time | Detail |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const { check, verdict, reason, report } of results) {
    const cells = [
      cell(`${check.name}@${check.version}`),
      VERDICTS[verdict],
      cell(report?.provenance?.status),
      cell(sourceOf(report)),
      cell(findingsOf(report)),
      cell(minutes(report)),
      cell(reason),
    ];
    lines.push(`| ${cells.join(" | ")} |`);
  }
  lines.push(
    "",
    "The full report of each check is in the artifacts of this run.",
    '"Could not verify" is never "safe", and it is not an accusation either: often the rebuild failed.',
  );
  return lines.join("\n");
}

function readJson(io, file) {
  try {
    return JSON.parse(io.read(file));
  } catch {
    return undefined;
  }
}

export function main(argv, env, io) {
  const [command, target] = argv;
  if (command === "plan") {
    let checks;
    try {
      checks = planChecks(env.PACKAGES ?? "");
    } catch (error) {
      io.log(`::error::${error.message}`);
      return 1;
    }
    io.log(`${checks.length} to check`);
    io.output("checks", JSON.stringify(checks));
    return 0;
  }
  if (command === "record" && target) {
    io.write(
      target,
      `${JSON.stringify({ verdict: env.VERDICT ?? "", summary: env.SUMMARY ?? "" }, null, 2)}\n`,
    );
    return 0;
  }
  if (command === "summary" && target) {
    const checks = JSON.parse(env.CHECKS);
    const results = checks.map((check) =>
      readResult(
        check,
        readJson(io, path.join(target, `result-${check.id}.json`)),
        readJson(io, path.join(target, `report-${check.id}.json`)),
      ),
    );
    const table = renderTable(results);
    io.summary(table);
    io.log(table);
    return 0;
  }
  io.log("::error::usage: batch-check.mjs plan | record <file> | summary <dir>");
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main(process.argv.slice(2), process.env, {
    read: (file) => readFileSync(file, "utf8"),
    write: (file, text) => writeFileSync(file, text),
    log: (line) => console.log(line),
    output: (key, value) => appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`),
    summary: (markdown) => appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`),
  });
}
