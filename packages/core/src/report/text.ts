import type { CheckReport } from "../check/run.js";
import type { Finding } from "../rules/types.js";

export interface FormatOptions {
  /** Lines of each patch to show before truncating. */
  maxPatchLines?: number | undefined;
  maxPaths?: number | undefined;
}

const LABEL = 13;

function row(label: string, value: string): string {
  return `${label.padEnd(LABEL)}${value}\n`;
}

function cont(value: string): string {
  return `${" ".repeat(LABEL)}${value}\n`;
}

function duration(ms: number | undefined): string {
  if (ms === undefined) {
    return "";
  }
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) {
    return ` (${seconds}s)`;
  }
  if (seconds < 3600) {
    return ` (${Math.floor(seconds / 60)}m ${seconds % 60}s)`;
  }
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return ` (${hours}h ${minutes}m ${seconds % 60}s)`;
}

function shortRepo(repository: string): string {
  return repository.replace(/^https:\/\/github\.com\//, "");
}

/**
 * One line pointing at the Rekor entry of a verified bundle. The values were checked by
 * sigstore, but they still end up in a URL, so only an all-digit log index is printed and
 * the integration time (seconds since the epoch) is shown as a date only when it parses.
 */
function transparencyLogLine(
  log: CheckReport["provenance"]["transparencyLog"],
): string | undefined {
  if (!log || !/^\d+$/.test(log.logIndex)) {
    return undefined;
  }
  const seconds = /^\d+$/.test(log.integratedTime) ? Number(log.integratedTime) : Number.NaN;
  const date = new Date(seconds * 1000);
  const when = Number.isNaN(date.getTime()) ? "" : `, integrated ${date.toISOString()}`;
  return `log https://search.sigstore.dev/?logIndex=${log.logIndex}${when}`;
}

function provenanceLines(report: CheckReport): string {
  const { provenance } = report;
  const status = provenance.status.toUpperCase();
  if (provenance.status === "verified" && provenance.source) {
    const s = provenance.source;
    let out = row(
      "Provenance",
      `${status}  ${shortRepo(s.repository)}@${s.commit.slice(0, 7)} on ${s.ref}`,
    );
    const details = [
      s.workflowPath ? `workflow ${s.workflowPath}` : "",
      s.trigger ? `trigger ${s.trigger}` : "",
      s.runnerEnvironment ? `${s.runnerEnvironment} runner` : "",
    ].filter((part) => part !== "");
    if (details.length > 0) {
      out += cont(details.join(", "));
    }
    const log = transparencyLogLine(provenance.transparencyLog);
    if (log) {
      out += cont(log);
    }
    if (provenance.attestationSource === "rekor") {
      out += cont("found in the Rekor transparency log; the registry hides it until approval");
    }
    return out;
  }
  const why = provenance.problems.length > 0 ? `  ${provenance.problems.join("; ")}` : "";
  return row("Provenance", `${status}${why}`);
}

/** One row about the release before this one; nothing when it was not looked at. */
function previousLine(report: CheckReport): string {
  const { previous } = report;
  if (!previous) {
    return "";
  }
  if (previous.status === "first-release") {
    return row("Previous", "none, this is the first release");
  }
  if (previous.status === "unavailable") {
    return row("Previous", "not compared; see previous-release-note below");
  }
  const { source } = previous;
  if (!source) {
    return row("Previous", `${previous.version}, provenance ${previous.provenance}`);
  }
  const details = [
    source.workflowPath ? `workflow ${source.workflowPath}` : "",
    source.trigger ? `trigger ${source.trigger}` : "",
  ].filter((part) => part !== "");
  return row(
    "Previous",
    `${previous.version}, built from ${shortRepo(source.repository)}${details.length > 0 ? ` (${details.join(", ")})` : ""}`,
  );
}

/** One row saying where the source commit is in the repository; nothing when nobody looked. */
function historyLine(report: CheckReport): string {
  const history = report.rebuild?.history;
  if (!history) {
    return "";
  }
  const branch = history.defaultBranch ?? "the default branch";
  // A monorepo commit can have a tag per package: this package's own one first.
  const { name, version } = report.package;
  const own = [`${name}@${version}`, `v${version}`, version];
  const tag =
    own.find((candidate) => history.tags.includes(candidate)) ??
    history.tags.find((candidate) => candidate.endsWith(version)) ??
    history.tags[0];
  const noTag = history.problems.includes("refs-unreadable") ? "" : "no tag";
  const parts = [
    history.onDefaultBranch === undefined
      ? "not known whether the commit is on the default branch"
      : `the commit is ${history.onDefaultBranch ? "" : "not "}on ${branch}`,
    tag !== undefined ? `tag ${tag}` : noTag,
    history.branches.length > 0 ? `on ${history.branches.slice(0, 3).join(", ")}` : "",
  ].filter((part) => part !== "");
  return row("History", parts.join(", "));
}

function rebuildLines(report: CheckReport): string {
  const { rebuild, source } = report;
  if (!rebuild) {
    return row("Rebuild", source ? "not run" : "not run (no source)");
  }
  if (rebuild.status === "skipped") {
    return row("Rebuild", "not run (--no-rebuild)");
  }
  const digestLine = rebuild.imageDigest
    ? cont(
        `image digest ${rebuild.imageDigest.replace(/(sha256:[a-f0-9]{16})[a-f0-9]{48}$/i, "$1…")}`,
      )
    : "";
  const volumeLine = rebuild.volume
    ? cont(
        `volume ${rebuild.volume} kept; inspect: docker run --rm -it -v ${rebuild.volume}:/work ${rebuild.image ?? "<image>"} bash; remove: docker volume rm ${rebuild.volume}`,
      )
    : "";
  if (rebuild.status !== "ok") {
    let out = row("Rebuild", `FAILED${duration(rebuild.durationMs)}  ${rebuild.failure ?? ""}`);
    out += digestLine;
    out += volumeLine;
    const failed = [...rebuild.stages]
      .reverse()
      .find((stage) => stage.stage !== "history" && (stage.exitCode !== 0 || stage.timedOut));
    if (failed?.output) {
      const lines = failed.output
        .split("\n")
        .filter((line) => line.trim() !== "")
        .slice(-20);
      out += cont(`last output of the ${failed.stage} stage:`);
      for (const line of lines) {
        out += cont(`  ${line}`);
      }
    }
    return out;
  }
  const parts = [
    rebuild.image ?? "",
    rebuild.toolVersion ?? "",
    rebuild.plan ? `build: ${rebuild.plan.buildSource}` : "",
  ].filter((part) => part !== "");
  let out = row("Rebuild", `OK${duration(rebuild.durationMs)}  ${parts.join(", ")}`);
  out += digestLine;
  out += volumeLine;
  if (source && !source.verified) {
    out += cont(
      `from ${shortRepo(source.repository)}@${source.commit.slice(0, 7)} as given by --repo/--commit`,
    );
  }
  return out;
}

const POLICY_SETTING_NAMES: Record<string, string> = {
  repository: "expected repository",
  "build.command": "build command",
  "build.node": "Node.js version",
};

/** One row about the source's policy file; nothing when the commit has none. */
function policyLine(report: CheckReport): string {
  const { policy } = report;
  if (!policy) {
    return "";
  }
  if (!policy.applied) {
    return row("Policy", `${policy.file} in the source, not used (--no-policy)`);
  }
  const names = (settings: string[]) =>
    settings
      .map((setting) => POLICY_SETTING_NAMES[setting])
      .filter((name): name is string => name !== undefined);
  const used = names(policy.used);
  const parts = [used.length > 0 ? `sets the ${used.join(", ")}` : "sets nothing"];
  if (policy.acknowledged > 0) {
    parts.push(
      `acknowledges ${policy.acknowledged} finding${policy.acknowledged === 1 ? "" : "s"}`,
    );
  }
  let out = row("Policy", `${policy.file} in the source: ${parts.join("; ")}`);
  const overridden = names(policy.overridden);
  if (overridden.length > 0) {
    out += cont(`your options replace its ${overridden.join(", ")}`);
  }
  if (policy.problems > 0) {
    out += cont(
      `${policy.problems} problem${policy.problems === 1 ? "" : "s"} with the file; see policy-problem below`,
    );
  }
  return out;
}

function filesLine(report: CheckReport): string {
  const { diff } = report;
  if (!diff) {
    return row("Files", `${report.package.files} in the release; nothing to compare with`);
  }
  const parts = [
    `${diff.identical} identical`,
    `${diff.changed.length} changed`,
    `${diff.onlyInRelease.length} only in release`,
    `${diff.onlyInRebuild.length} only in rebuild`,
  ];
  if (diff.permissionDifferences > 0) {
    parts.push(`${diff.permissionDifferences} with different permissions (ignored)`);
  }
  return row("Files", parts.join(", "));
}

function patchesOf(finding: Finding): Record<string, string> {
  const patches = finding.evidence?.patches;
  if (typeof patches !== "object" || patches === null) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [path, patch] of Object.entries(patches)) {
    if (typeof patch === "string") {
      out[path] = patch;
    }
  }
  return out;
}

function findingLines(finding: Finding, options: FormatOptions): string {
  const maxPaths = options.maxPaths ?? 10;
  const maxPatchLines = options.maxPatchLines ?? 40;
  const was = finding.acknowledged ? ` (acknowledged, was ${finding.acknowledged.severity})` : "";
  let out = `  ${finding.severity.toUpperCase().padEnd(9)} ${finding.id}${was}\n`;
  out += `            ${finding.title}\n`;
  if (finding.detail !== finding.title) {
    out += `            ${finding.detail}\n`;
  }
  const paths = finding.paths ?? [];
  if (paths.length > 1 || (paths.length === 1 && !finding.title.includes(paths[0] ?? ""))) {
    for (const path of paths.slice(0, maxPaths)) {
      out += `              ${path}\n`;
    }
    if (paths.length > maxPaths) {
      out += `              … ${paths.length - maxPaths} more\n`;
    }
  }
  for (const [path, patch] of Object.entries(patchesOf(finding))) {
    const lines = patch.split("\n").filter((line) => line !== "");
    out += `            --- ${path}\n`;
    for (const line of lines.slice(2, 2 + maxPatchLines)) {
      out += `            ${line}\n`;
    }
    if (lines.length - 2 > maxPatchLines) {
      const remaining = lines.length - 2 - maxPatchLines;
      const noun = maxPatchLines === 0 ? "lines" : "more lines";
      out += `            … ${remaining} ${noun} (see --json)\n`;
    }
  }
  return out;
}

/** Where the tarball came from: the registry's host, or the file name of a local tarball. */
function originText(pkg: CheckReport["package"]): string {
  if (pkg.origin === "local") {
    return pkg.file ? `local file ${pkg.file}` : "local file";
  }
  const host = pkg.registry ? new URL(pkg.registry).host : "unknown registry";
  return `${host}${pkg.origin === "staged" ? ", staged" : ""}`;
}

/** The human-readable report. Plain text, no colour, stable layout. */
export function formatReport(report: CheckReport, options: FormatOptions = {}): string {
  const { package: pkg, verdict } = report;
  let out = `releaseproof check ${pkg.name}@${pkg.version}\n\n`;
  out += row(
    "Package",
    `${pkg.name}@${pkg.version} (${originText(pkg)}), ${pkg.files} files, sha512 ${pkg.sha512.slice(0, 12)}…`,
  );
  out += provenanceLines(report);
  out += previousLine(report);
  out += historyLine(report);
  out += rebuildLines(report);
  out += policyLine(report);
  out += filesLine(report);
  out += "\n";
  if (verdict.findings.length === 0) {
    out += "Findings     none\n";
  } else {
    const { counts } = verdict;
    const summary = (["critical", "high", "medium", "low", "info"] as const)
      .filter((severity) => counts[severity] > 0)
      .map((severity) => `${counts[severity]} ${severity}`)
      .join(", ");
    out += `Findings     ${verdict.findings.length} (${summary})\n`;
    for (const finding of verdict.findings) {
      out += findingLines(finding, options);
    }
  }
  out += `\nVerdict: ${verdict.summary}\n`;
  for (const reason of verdict.reasons.slice(1)) {
    out += `         ${reason}\n`;
  }
  return out;
}
