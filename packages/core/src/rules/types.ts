import type { DiffResult } from "../diff/compare.js";
import type { TarballContents } from "../diff/tarball.js";
import type { Acknowledgement } from "../policy/policy.js";
import type { ProvenanceResult, ProvenanceStatus, VerifiedSource } from "../provenance/types.js";
import type { SourceHistory } from "../rebuild/history.js";
import type { Expectations } from "./expectations.js";

/**
 * critical: an attack signature on its own.
 * high: a strong indicator that must be explained before approving.
 * medium: needs a look.
 * low / info: context that does not block anything.
 */
export type Severity = "critical" | "high" | "medium" | "low" | "info";

export const SEVERITY_ORDER: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

export interface Finding {
  /** Stable kebab-case rule id, e.g. `install-script-added`. */
  id: string;
  severity: Severity;
  title: string;
  /** Plain-English explanation of what was seen and why it matters. */
  detail: string;
  /** Package paths involved, when the finding is about files. */
  paths?: string[] | undefined;
  /** Structured details for JSON output (patches, old/new values…). */
  evidence?: Record<string, unknown> | undefined;
  /**
   * Set when the policy file in the source acknowledges every path or field the finding
   * names. The finding is then reported as `info`; `severity` here is what it was before,
   * and `reasons` has the policy's reason for each path or field.
   */
  acknowledged?: { severity: Severity; reasons: Record<string, string> } | undefined;
}

/** The policy file of the source commit, as far as the rules need it. */
export interface PolicyContext {
  /** Path of the file in the source commit; undefined when the commit has none. */
  file: string | undefined;
  /** False when policy files are switched off (`--no-policy`); nothing in it counts then. */
  applied: boolean;
  /**
   * True when verified provenance certifies the commit the file was read from. Differences
   * are only acknowledged then: for a commit that was merely named with `--repo` and
   * `--commit`, nothing ties the release to the file, and a tarball published with a stolen
   * token could hide in whatever the file acknowledges.
   */
  certified: boolean;
  /** The file's text, to compare with a copy inside the release. */
  text: string | undefined;
  /** What was not understood when the file was read. */
  problems: string[];
  acknowledge: Acknowledgement[];
}

/** The release before the checked one, and what its provenance says. */
export interface PreviousRelease {
  /**
   * `first-release`: the registry lists no lower version. `unavailable`: the registry or the
   * verification could not answer; `problem` says why. Never read it as "nothing changed".
   */
  status: "found" | "first-release" | "unavailable";
  version?: string | undefined;
  provenance?: ProvenanceStatus | undefined;
  /** From the certificate. Only when `provenance` is `verified`. */
  source?: VerifiedSource | undefined;
  problem?: string | undefined;
}

export interface RuleContext {
  name: string;
  version: string;
  /** `local`: a tarball file on disk, checked without asking a registry. */
  origin: "published" | "staged" | "local";
  /** The unsigned `repository` field from the manifest, when present. */
  manifestRepository: string | undefined;
  release: TarballContents;
  /** Undefined when there was no rebuild (no source, or the rebuild failed). */
  rebuild: TarballContents | undefined;
  diff: DiffResult | undefined;
  provenance: ProvenanceResult;
  /**
   * True for a staged version whose provenance nobody could see: the registry hides it until
   * approval, and the Rekor lookup did not run or did not finish. `missing` then means
   * "unknown", not "there is none".
   */
  provenanceHidden?: boolean | undefined;
  /** Undefined when the previous release was not looked at (`--no-previous`, `--tarball`). */
  previous?: PreviousRelease | undefined;
  /**
   * What to expect of the provenance: `--repo`, `--workflow` and `--ref`. Without `--repo`,
   * the repository can come from the source's policy file; `repositoryFrom` says which.
   */
  expectations: Expectations;
  /** The policy of the source commit. Undefined when no commit was inspected. */
  policy?: PolicyContext | undefined;
  /** Where the source commit is in the repository. Undefined when no commit was cloned. */
  history?: SourceHistory | undefined;
  /** Warnings from the build planner (version mismatch, no lockfile…). */
  rebuildWarnings: string[];
}

export type Rule = (context: RuleContext) => Finding[];

/**
 * Rule ids that come first among findings of the same severity: they point at the few lines
 * to read before the long list of changed files and their patches.
 */
const FIRST_WITHIN_SEVERITY: readonly string[] = ["suspicious-code-added"];

function rankWithinSeverity(id: string): number {
  const index = FIRST_WITHIN_SEVERITY.indexOf(id);
  return index === -1 ? FIRST_WITHIN_SEVERITY.length : index;
}

/**
 * Most severe first; within a severity the ids in `FIRST_WITHIN_SEVERITY`, then by id, then
 * by first path: deterministic output.
 */
export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const bySeverity = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (bySeverity !== 0) {
      return bySeverity;
    }
    const byRank = rankWithinSeverity(a.id) - rankWithinSeverity(b.id);
    if (byRank !== 0) {
      return byRank;
    }
    const byId = a.id.localeCompare(b.id);
    if (byId !== 0) {
      return byId;
    }
    return (a.paths?.[0] ?? "").localeCompare(b.paths?.[0] ?? "");
  });
}

export function countBySeverity(findings: Finding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const finding of findings) {
    counts[finding.severity] += 1;
  }
  return counts;
}
