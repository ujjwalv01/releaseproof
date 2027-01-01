import type { DiffResult } from "../diff/compare.js";
import type { TarballContents } from "../diff/tarball.js";
import { ExitCode } from "../exit-code.js";
import type { ReleaseArtifact } from "../fetch/types.js";
import type { ProvenanceResult } from "../provenance/types.js";
import type { RebuildResult } from "../rebuild/run.js";
import type { SourceRef } from "../rebuild/source.js";
import { applyAcknowledgements } from "../rules/acknowledge.js";
import type { Expectations } from "../rules/expectations.js";
import { runRules } from "../rules/index.js";
import {
  countBySeverity,
  type Finding,
  type PolicyContext,
  type PreviousRelease,
  type Severity,
  sortFindings,
} from "../rules/types.js";

/**
 * matches-source: rebuilt from the source and byte-identical, with nothing high or critical.
 *   Differences that the policy file in the source acknowledges do not count; `acknowledged`
 *   says how many findings that was, so a strict caller can insist on zero.
 * differs-from-source: something an approver must look at before clicking Approve.
 * could-not-verify: no verdict is possible; never read this as "safe".
 */
export type VerdictStatus = "matches-source" | "differs-from-source" | "could-not-verify";

export interface Verdict {
  status: VerdictStatus;
  exitCode: ExitCode;
  /** One line for humans. */
  summary: string;
  /** Why the status is what it is, in order of importance. */
  reasons: string[];
  findings: Finding[];
  counts: Record<Severity, number>;
  /** Findings the source's policy file acknowledged. They are in `findings` as `info`. */
  acknowledged?: number | undefined;
}

export interface VerdictInput {
  artifact: Pick<ReleaseArtifact, "name" | "version" | "origin" | "hints">;
  provenance: ProvenanceResult;
  /** The source used for the rebuild: certified by provenance, or named by the user. */
  source: SourceRef | undefined;
  rebuild: RebuildResult | undefined;
  release: TarballContents;
  rebuilt: TarballContents | undefined;
  diff: DiffResult | undefined;
  /**
   * The caller asked for no rebuild (`--no-rebuild`). Nothing was compared, so the verdict is
   * could-not-verify whatever the provenance says.
   */
  rebuildSkipped?: boolean | undefined;
  expectations: Expectations;
  /** A staged version whose provenance could not be seen; see `RuleContext`. */
  provenanceHidden?: boolean | undefined;
  /** The release before this one; undefined when it was not looked at. */
  previous?: PreviousRelease | undefined;
  /** The policy file of the source commit; undefined when no commit was inspected. */
  policy?: PolicyContext | undefined;
}

const BLOCKING: Severity[] = ["critical", "high"];

function shortCommit(commit: string): string {
  return commit.slice(0, 7);
}

function describeSource(source: SourceRef): string {
  const repo = source.repository.replace(/^https:\/\/github\.com\//, "");
  return `${repo}@${shortCommit(source.commit)}${source.verified ? "" : " (named by you, not certified by provenance)"}`;
}

/** Decides the verdict. Pure: the same inputs always give the same answer. */
export function buildVerdict(input: VerdictInput): Verdict {
  const { artifact, provenance, source, rebuild, release, rebuilt, diff } = input;
  const reported = runRules({
    name: artifact.name,
    version: artifact.version,
    origin: artifact.origin.kind,
    manifestRepository: artifact.hints.repository,
    release,
    rebuild: rebuilt,
    diff,
    provenance,
    provenanceHidden: input.provenanceHidden,
    previous: input.previous,
    expectations: input.expectations,
    history: rebuild?.history,
    rebuildWarnings: rebuild?.plan?.warnings ?? [],
    policy: input.policy,
  });
  const acknowledgement = applyAcknowledgements(reported, {
    policy: input.policy,
    diff,
    release,
    rebuilt,
  });
  const findings = sortFindings(acknowledgement.findings);
  const acknowledged = acknowledgement.acknowledged;
  const policyFile = input.policy?.file ?? "the policy file";
  const counts = countBySeverity(findings);
  const blocking = findings.filter((finding) => BLOCKING.includes(finding.severity));
  const reasons: string[] = [];

  // Anything that makes a verdict impossible comes first; it is never "safe".
  if (release.entries.size === 0) {
    reasons.push(`the release tarball could not be read: ${release.problems.join("; ")}`);
  }
  if (input.rebuildSkipped) {
    reasons.push(
      `the rebuild was skipped (--no-rebuild): provenance is ${provenance.status}, and the files were not compared with the source`,
    );
  } else if (!source) {
    reasons.push(
      `no source to rebuild from: provenance is ${provenance.status}${provenance.problems.length > 0 ? ` (${provenance.problems.join("; ")})` : ""} and no --repo/--commit was given`,
    );
  } else if (rebuild?.status !== "ok") {
    reasons.push(`the rebuild failed: ${rebuild?.failure ?? "no rebuild result"}`);
  } else if (!rebuilt || !diff) {
    reasons.push("the rebuilt tarball could not be compared");
  } else if (rebuilt.problems.length > 0) {
    reasons.push(`the rebuilt tarball could not be read cleanly: ${rebuilt.problems.join("; ")}`);
  }
  if (reasons.length > 0) {
    const summary = `COULD NOT VERIFY: ${reasons[0]}`;
    if (blocking.length > 0) {
      reasons.push(
        `${blocking.length} finding(s) need attention regardless: ${blocking.map((f) => f.id).join(", ")}`,
      );
    }
    return {
      status: "could-not-verify",
      exitCode: ExitCode.ToolError,
      summary,
      reasons,
      findings,
      counts,
      acknowledged,
    };
  }

  // From here on source, rebuild and diff are all present.
  const sourceText = source ? describeSource(source) : "the source";
  // A difference counts unless the source's policy file acknowledges it. Critical findings
  // are never acknowledged, so they stay in `blocking` below whatever the policy says.
  const differences = acknowledgement.differences;
  if (diff && !diff.matches && (!differences || differences.unexplained > 0)) {
    const parts = [
      diff.changed.length > 0 ? `${diff.changed.length} changed` : "",
      diff.onlyInRelease.length > 0 ? `${diff.onlyInRelease.length} only in the release` : "",
      diff.onlyInRebuild.length > 0 ? `${diff.onlyInRebuild.length} only in the rebuild` : "",
      diff.problems.release.length > 0 ? "suspicious tarball entries" : "",
    ].filter((part) => part !== "");
    const covered = differences?.acknowledged ?? 0;
    reasons.push(
      `files differ from a clean build of ${sourceText}: ${parts.join(", ")}${covered > 0 ? ` (${covered} of them acknowledged by ${policyFile} in the source)` : ""}`,
    );
  }
  if (blocking.length > 0) {
    reasons.push(
      `${counts.critical} critical and ${counts.high} high finding(s): ${[...new Set(blocking.map((f) => f.id))].join(", ")}`,
    );
  }
  if (reasons.length > 0) {
    return {
      status: "differs-from-source",
      exitCode: ExitCode.Differs,
      summary: `DIFFERS FROM SOURCE: ${reasons[0]}`,
      reasons,
      findings,
      counts,
      acknowledged,
    };
  }

  const fileCount = diff?.identical.length ?? 0;
  const notes = counts.medium + counts.low + counts.info;
  const covered = differences?.acknowledged ?? 0;
  reasons.push(
    `${fileCount} files identical to a clean build of ${sourceText}${covered > 0 ? `, and ${covered} acknowledged difference${covered === 1 ? "" : "s"} (${policyFile} in the source)` : ""}`,
  );
  if (notes > 0) {
    reasons.push(`${notes} lower-severity note(s) to read`);
  }
  return {
    status: "matches-source",
    exitCode: ExitCode.Match,
    summary: `MATCHES SOURCE: ${reasons[0]}`,
    reasons,
    findings,
    counts,
    acknowledged,
  };
}
