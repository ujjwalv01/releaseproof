import type { DiffResult } from "../diff/compare.js";
import type { TarballContents } from "../diff/tarball.js";
import {
  ACKNOWLEDGEABLE_RULES,
  type Acknowledgement,
  describeAcknowledgement,
  pathMatches,
} from "../policy/policy.js";
import { DEPENDENCY_FIELDS, readManifest, sameJson, stringMap } from "./manifest.js";
import { policyProblem } from "./policy.js";
import type { Finding, PolicyContext } from "./types.js";

/** Paths or fields listed in a finding's detail before the rest is counted. */
const MAX_LISTED = 10;

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * What a finding names, in the words an `acknowledge` entry uses: package paths for the file
 * rules, package.json fields for the manifest rules (`gitHead`, `dependencies.left-pad`,
 * `scripts.test`). Empty for a finding that cannot be acknowledged.
 */
export function acknowledgeKeys(finding: Finding): string[] {
  const kind = ACKNOWLEDGEABLE_RULES.get(finding.id);
  if (kind === "path") {
    return finding.paths ?? [];
  }
  if (kind !== "field") {
    return [];
  }
  const evidence = finding.evidence ?? {};
  switch (finding.id) {
    case "manifest-field-changed":
      return Object.keys(evidence);
    case "script-changed":
      return Object.keys(evidence).map((name) => `scripts.${name}`);
    case "entry-point-changed": {
      const field = text(evidence.field);
      return field === undefined ? [] : [field];
    }
    case "dependency-added":
    case "dependency-changed":
    case "dependency-removed": {
      const field = text(evidence.field);
      const name = text(evidence.name);
      return field === undefined || name === undefined ? [] : [`${field}.${name}`];
    }
    case "lifecycle-script-added":
    case "lifecycle-script-changed": {
      const script = text(evidence.script);
      return script === undefined ? [] : [`scripts.${script}`];
    }
    default:
      return [];
  }
}

function listed(items: string[]): string {
  const shown = items.slice(0, MAX_LISTED).join("; ");
  return items.length > MAX_LISTED ? `${shown}; and ${items.length - MAX_LISTED} more` : shown;
}

/** The rules that can report a difference in each part of package.json. */
const FIELD_RULES = ["manifest-field-changed", "entry-point-changed"];
const SCRIPT_RULES = ["script-changed", "lifecycle-script-added", "lifecycle-script-changed"];
const DEPENDENCY_RULES = ["dependency-added", "dependency-changed", "dependency-removed"];

/**
 * The package.json differences, one per differing field, script or dependency: its key in the
 * words of `acknowledgeKeys`, and the rules that could have reported it. A key only counts as
 * explained through one of those rules, so a top-level field that happens to be called
 * `scripts.test` can never stand in for the `test` script. Undefined when the two differ in
 * a way no rule describes (an entry that is not a string, a list where the other has an
 * object): that can never be acknowledged.
 */
function manifestDifferences(
  release: Record<string, unknown>,
  rebuilt: Record<string, unknown>,
): Array<{ key: string; rules: string[] }> | undefined {
  const differences: Array<{ key: string; rules: string[] }> = [];
  for (const field of new Set([...Object.keys(release), ...Object.keys(rebuilt)])) {
    if (sameJson(release[field], rebuilt[field])) {
      continue;
    }
    const isDependencies = (DEPENDENCY_FIELDS as readonly string[]).includes(field);
    if (field !== "scripts" && !isDependencies) {
      differences.push({ key: field, rules: FIELD_RULES });
      continue;
    }
    const a = stringMap(release[field]);
    const b = stringMap(rebuilt[field]);
    const names = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
      (name) => !(Object.hasOwn(a, name) && Object.hasOwn(b, name) && a[name] === b[name]),
    );
    if (names.length === 0) {
      return undefined;
    }
    for (const name of names) {
      differences.push({
        key: `${field}.${name}`,
        rules: isDependencies ? DEPENDENCY_RULES : SCRIPT_RULES,
      });
    }
  }
  return differences;
}

export interface AcknowledgeResult {
  /** The findings, with acknowledged ones turned into `info` and policy problems added. */
  findings: Finding[];
  /** How many findings were acknowledged in full. */
  acknowledged: number;
  /**
   * Differences between the release and the rebuild that the policy covers, and those it does
   * not. Undefined when the two were not compared.
   */
  differences: { acknowledged: number; unexplained: number } | undefined;
}

/**
 * Applies the `acknowledge` list of the source's policy file to the findings.
 *
 * - Only findings in `ACKNOWLEDGEABLE_RULES` can be acknowledged, and never a critical one.
 * - A finding is acknowledged when every path or field it names has an entry; it then
 *   becomes `info` and keeps the reasons. If only some are covered it keeps its severity.
 * - An entry that covers nothing is reported, so a list cannot quietly grow stale.
 * - Nothing is acknowledged unless the release was compared with a rebuild: an
 *   acknowledgement explains a difference from the source, and without the comparison there
 *   is no such difference to explain.
 * - Nothing is acknowledged unless verified provenance certifies the commit the policy came
 *   from (`policy.certified`). Otherwise anyone who can publish a tarball could point at a
 *   commit whose policy acknowledges a file, and put anything into that file.
 *
 * `differences` then says whether every differing file is explained. A file counts only when
 * the finding that reports that difference was acknowledged for that file; for package.json,
 * every differing field must be. Pure and deterministic.
 */
export function applyAcknowledgements(
  findings: Finding[],
  input: {
    policy: PolicyContext | undefined;
    diff: DiffResult | undefined;
    release: TarballContents;
    rebuilt: TarballContents | undefined;
  },
): AcknowledgeResult {
  const { policy, diff, release, rebuilt } = input;
  const file = policy?.file;
  const entries: Acknowledgement[] =
    policy?.applied && policy.certified && file !== undefined && diff ? policy.acknowledge : [];
  const matched = new Set<Acknowledgement>();
  const covered = new Set<string>();
  const pair = (rule: string, key: string) => `${rule}\u0000${key}`;
  let acknowledged = 0;

  const out = findings.map((finding): Finding => {
    const kind = ACKNOWLEDGEABLE_RULES.get(finding.id);
    if (
      entries.length === 0 ||
      kind === undefined ||
      !["high", "medium", "low"].includes(finding.severity)
    ) {
      return finding;
    }
    const keys = acknowledgeKeys(finding);
    const reasons = new Map<string, string>();
    const open: string[] = [];
    for (const key of keys) {
      const hits = entries.filter(
        (entry) =>
          entry.rule === finding.id &&
          (kind === "path" ? pathMatches(entry.target, key) : entry.target === key),
      );
      const first = hits[0];
      if (!first) {
        open.push(key);
        continue;
      }
      for (const hit of hits) {
        matched.add(hit);
      }
      reasons.set(key, first.reason);
      covered.add(pair(finding.id, key));
    }
    if (reasons.size === 0) {
      return finding;
    }
    const explained = listed([...reasons].map(([key, reason]) => `${key} (${reason})`));
    if (open.length > 0) {
      return {
        ...finding,
        detail: `${finding.detail} ${file} in the source acknowledges ${reasons.size} of ${keys.length}: ${explained}. Not acknowledged: ${listed(open)}.`,
      };
    }
    acknowledged += 1;
    return {
      ...finding,
      severity: "info",
      detail: `${finding.detail} Acknowledged by ${file} in the source (was ${finding.severity}): ${explained}.`,
      acknowledged: { severity: finding.severity, reasons: Object.fromEntries(reasons) },
    };
  });

  if (file !== undefined) {
    for (const entry of entries) {
      if (!matched.has(entry)) {
        out.push(
          policyProblem(
            file,
            `${describeAcknowledgement(entry)} covers nothing in this release; remove it if the difference is gone`,
          ),
        );
      }
    }
  }

  if (!diff) {
    return { findings: out, acknowledged, differences: undefined };
  }
  const has = (rule: string, key: string) => covered.has(pair(rule, key));
  const manifestExplained = (): boolean => {
    const a = readManifest(release);
    const b = rebuilt ? readManifest(rebuilt) : undefined;
    if (!a.ok || !b?.ok) {
      return false;
    }
    const differing = manifestDifferences(a.manifest, b.manifest);
    if (differing === undefined) {
      return false;
    }
    if (differing.length === 0) {
      return has("manifest-formatting-changed", "package.json");
    }
    return differing.every(({ key, rules }) => rules.some((rule) => has(rule, key)));
  };
  let explained = 0;
  let unexplained = diff.problems.release.length + diff.problems.rebuild.length;
  const count = (isExplained: boolean) => {
    if (isExplained) {
      explained += 1;
    } else {
      unexplained += 1;
    }
  };
  for (const change of diff.changed) {
    if (change.kind === "type" || change.kind === "mode") {
      count(false);
    } else if (change.path === "package.json") {
      count(manifestExplained());
    } else {
      count(
        has(change.kind === "whitespace" ? "file-changed-whitespace" : "file-changed", change.path),
      );
    }
  }
  for (const entry of diff.onlyInRelease) {
    count(has("file-added", entry.path));
  }
  for (const entry of diff.onlyInRebuild) {
    count(has("file-missing", entry.path));
  }
  return { findings: out, acknowledged, differences: { acknowledged: explained, unexplained } };
}
