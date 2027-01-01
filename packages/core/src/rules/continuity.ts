import type { ProvenanceResult, VerifiedSource } from "../provenance/types.js";
import { normalizeGithubRepository } from "./repository.js";
import type { Finding, PreviousRelease, RuleContext } from "./types.js";

/**
 * Whether two certificates name the same repository. GitHub's numeric repository id decides
 * when both certificates carry one: it survives a rename or a transfer, and a repository that
 * was deleted and created again under the old name gets a new one.
 */
function sameRepository(a: VerifiedSource, b: VerifiedSource): boolean {
  if (a.repositoryId && b.repositoryId) {
    return a.repositoryId === b.repositoryId;
  }
  return normalizeGithubRepository(a.repository) === normalizeGithubRepository(b.repository);
}

/** Whether anything `continuityRules` reports as more than a note is different. */
export function provenanceChanged(
  previous: PreviousRelease,
  provenance: ProvenanceResult,
): boolean {
  const before = previous.source;
  if (previous.provenance !== "verified" || !before || provenance.status === "invalid") {
    return false;
  }
  const now = provenance.status === "verified" ? provenance.source : undefined;
  return (
    !now ||
    !sameRepository(before, now) ||
    before.workflowPath !== now.workflowPath ||
    before.trigger !== now.trigger
  );
}

function builtBy(source: VerifiedSource): string {
  return source.workflowPath
    ? `${source.repository} (${source.workflowPath})`
    : `${source.repository}`;
}

function note(title: string, detail: string): Finding {
  return { id: "previous-release-note", severity: "info", title, detail };
}

/**
 * Compares the provenance with that of the release before this one. Only what the two
 * certificates say is compared, never the build jobs' own claims. When there is nothing to
 * compare with, a note says why: an unknown previous release is not an unchanged one.
 */
export function continuityRules(context: RuleContext): Finding[] {
  const { previous, provenance } = context;
  if (!previous) {
    return [];
  }
  if (previous.status === "first-release") {
    return [
      note(
        "no earlier release to compare the provenance with",
        "The registry lists no lower version of this package, so this is its first release as far as releaseproof can see.",
      ),
    ];
  }
  const version = previous.version ?? "the previous release";
  if (previous.status === "unavailable") {
    return [
      note(
        "the provenance was not compared with the previous release",
        `${previous.problem ?? "The previous release could not be read"}. Whether this release was built the way the previous one was is unknown.`,
      ),
    ];
  }
  const before = previous.source;
  if (previous.provenance !== "verified" || !before) {
    return [
      note(
        `the previous release, ${version}, has no verified provenance to compare with`,
        `The provenance of ${version} is ${previous.provenance ?? "missing"}${previous.problem ? ` (${previous.problem})` : ""}, so it says nothing about how this package is usually built.`,
      ),
    ];
  }

  if (provenance.status === "missing" && context.provenanceHidden) {
    return [
      note(
        "the provenance could not be compared with the previous release",
        `${version} was built by ${builtBy(before)}. The registry hides the provenance of a staged version until it is approved, and it was not looked up in the Rekor transparency log, so releaseproof cannot tell whether this version has any.`,
      ),
    ];
  }
  if (provenance.status === "missing" || provenance.status === "unsupported") {
    return [
      {
        id: "provenance-dropped",
        severity: "high",
        title: `the previous release, ${version}, had verified provenance and this one does not`,
        detail: `${version} was built by ${builtBy(before)}; for this version the provenance is ${provenance.status}. A release published by hand with a stolen token looks exactly like this. Find out why it was not published by the usual workflow before you trust it.`,
        evidence: {
          previous: version,
          previousRepository: before.repository,
          previousWorkflow: before.workflowPath,
          status: provenance.status,
        },
      },
    ];
  }
  const now = provenance.source;
  if (provenance.status !== "verified" || !now) {
    // Invalid provenance is a critical finding of its own; there is nothing to compare.
    return [];
  }

  if (!sameRepository(before, now)) {
    const recreated =
      normalizeGithubRepository(before.repository) === normalizeGithubRepository(now.repository);
    // Only `--repo` counts as the maintainer's word. A repository named by the policy file
    // comes from the very source commit that is in question here.
    const named =
      !recreated &&
      context.expectations.repositoryFrom !== "policy" &&
      context.expectations.repository !== undefined &&
      normalizeGithubRepository(context.expectations.repository) ===
        normalizeGithubRepository(now.repository);
    return [
      {
        id: "provenance-repository-changed",
        severity: named ? "medium" : "critical",
        title: recreated
          ? `built from a different repository than ${version}, under the same name`
          : `built from ${now.repository}; ${version} was built from ${before.repository}`,
        detail: recreated
          ? `Both certificates name ${now.repository}, but GitHub's repository id changed from ${before.repositoryId} to ${now.repositoryId}: the repository was deleted and created again, possibly by someone else.`
          : named
            ? "The package moved to another repository. It is the one you named with --repo, so this is for your information."
            : "Another repository built this release. That is what a hijacked trusted-publisher configuration or a publish from a fork looks like. If the package really moved, name the new repository with --repo.",
        evidence: {
          previous: version,
          previousRepository: before.repository,
          repository: now.repository,
          ...(before.repositoryId && now.repositoryId
            ? { previousRepositoryId: before.repositoryId, repositoryId: now.repositoryId }
            : {}),
        },
      },
    ];
  }

  const findings: Finding[] = [];
  if (normalizeGithubRepository(before.repository) !== normalizeGithubRepository(now.repository)) {
    findings.push(
      note(
        `the repository was renamed since ${version}`,
        `${before.repository} is now ${now.repository}; GitHub's repository id is the same, so it is the same repository.`,
      ),
    );
  }
  if (before.workflowPath && now.workflowPath && before.workflowPath !== now.workflowPath) {
    findings.push({
      id: "provenance-workflow-changed",
      severity: "medium",
      title: `built by ${now.workflowPath}; ${version} was built by ${before.workflowPath}`,
      detail:
        "Another workflow of the same repository published this release. Often a renamed or reorganised release workflow; a workflow file added by an attacker looks the same. Read the new file once.",
      evidence: {
        previous: version,
        previousWorkflow: before.workflowPath,
        workflow: now.workflowPath,
      },
    });
  }
  if (before.trigger && now.trigger && before.trigger !== now.trigger) {
    findings.push({
      id: "provenance-trigger-changed",
      severity: "medium",
      title: `published from a "${now.trigger}" run; ${version} came from a "${before.trigger}" run`,
      detail:
        "The release workflow was started in another way than last time, for example by hand. Make sure you know who started it.",
      evidence: { previous: version, previousTrigger: before.trigger, trigger: now.trigger },
    });
  }
  return findings;
}
