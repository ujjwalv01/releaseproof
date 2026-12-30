import type { DiffResult } from "../diff/compare.js";
import type { TarballContents } from "../diff/tarball.js";
import type { ProvenanceResult } from "../provenance/types.js";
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
  /** What the user said to expect: `--repo`, `--workflow`, `--ref`. */
  expectations: Expectations;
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
