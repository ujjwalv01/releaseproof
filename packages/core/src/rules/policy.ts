import { POLICY_FILE } from "../policy/policy.js";
import type { Finding, RuleContext } from "./types.js";

/** One thing that is wrong with the policy file of the source commit. */
export function policyProblem(file: string, problem: string): Finding {
  return {
    id: "policy-problem",
    severity: "medium",
    title: `policy file: ${problem}`,
    detail: `${file} in the source commit: ${problem}. What is not understood is not used, so a mistake in the file can never make a release pass.`,
  };
}

/**
 * Findings about the policy file itself: what could not be read in the source's copy, a copy
 * inside the release that is not the source's, and acknowledgements that were left unused
 * because nothing certifies the commit.
 */
export function policyRules(context: RuleContext): Finding[] {
  const { policy } = context;
  if (!policy) {
    return [];
  }
  const findings: Finding[] = [];
  if (policy.file !== undefined) {
    for (const problem of policy.problems) {
      findings.push(policyProblem(policy.file, problem));
    }
  }
  if (
    policy.file !== undefined &&
    policy.applied &&
    !policy.certified &&
    policy.acknowledge.length > 0
  ) {
    const count = policy.acknowledge.length;
    findings.push({
      id: "policy-note",
      severity: "info",
      title: "the policy's acknowledged differences were not used: no verified provenance",
      detail: `${policy.file} in the source acknowledges ${count} difference${count === 1 ? "" : "s"}. That only counts for a release whose verified provenance names the commit the file was read from. This commit was named with --repo and --commit, so every difference is judged.`,
    });
  }
  const shipped = context.release.entries.get(POLICY_FILE);
  if (shipped && shipped.kind !== "directory") {
    const sameAsSource =
      policy.text !== undefined &&
      shipped.kind === "file" &&
      shipped.content !== undefined &&
      shipped.content.toString("utf8") === policy.text;
    if (!sameAsSource) {
      findings.push({
        id: "policy-problem",
        severity: "medium",
        title: `the release contains its own ${POLICY_FILE}`,
        detail:
          policy.file === undefined
            ? `The source commit has no policy file, so this release has no policy. A ${POLICY_FILE} inside a release is never read: whoever published the tarball could have written it.`
            : `It is not the same as ${policy.file} in the source commit. Only the commit's file is used. A ${POLICY_FILE} inside a release is never read: whoever published the tarball could have written it.`,
        paths: [POLICY_FILE],
      });
    }
  }
  return findings;
}
