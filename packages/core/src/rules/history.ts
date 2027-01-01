import { RELEASE_BRANCH_RE } from "../rebuild/history.js";
import { refMatches } from "./expectations.js";
import type { Finding, RuleContext } from "./types.js";

/** `v1.2.3`, `1.2.3`, `name@1.2.3`, `pkg-v1.2.3`: it ends in the version, and not in `11.2.3`. */
function isVersionTag(tag: string, version: string): boolean {
  return tag.endsWith(version) && !/[\d.]/.test(tag.at(-version.length - 1) ?? "");
}

/** At most three names, so that a commit with a tag per package stays one line. */
function names(list: string[]): string {
  const more = list.length - 3;
  return `${list.slice(0, 3).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/**
 * Whether the source commit is part of the project's history: on the default branch, tagged, or
 * on a release branch. Says nothing when no commit was cloned.
 */
export function historyRules(context: RuleContext): Finding[] {
  const { history, version, origin } = context;
  if (!history) {
    return [];
  }
  const commit = history.commit.slice(0, 7);
  const { onDefaultBranch, tags, problems } = history;
  const branch = history.defaultBranch ?? "the default branch";
  const evidence = {
    commit: history.commit,
    ...(history.defaultBranch !== undefined ? { defaultBranch: history.defaultBranch } : {}),
    tags,
    branches: history.branches,
  };

  if (onDefaultBranch === undefined) {
    const known =
      tags.length > 0
        ? `The tag ${names(tags)} points at it, but the history of the default branch could not be read`
        : "The repository's branches could not be read";
    return [
      {
        id: "rebuild-note",
        severity: "info",
        title: "could not check whether the source commit is on the default branch",
        detail: `${known}, so it is not known whether ${commit} was ever merged. Look the commit up in the repository.`,
        evidence,
      },
    ];
  }

  if (onDefaultBranch) {
    if (
      origin !== "published" ||
      problems.includes("refs-unreadable") ||
      history.incomplete ||
      tags.some((tag) => isVersionTag(tag, version))
    ) {
      return [];
    }
    return [
      {
        id: "source-tag-missing",
        severity: "low",
        title: `no tag for ${version} points at the source commit`,
        detail: `${commit} is on ${branch}, but ${tags.length > 0 ? `its only tags are ${names(tags)}` : "it has no tag"}. Many projects do not tag releases, or tag another commit; for one that does, ask which commit ${version} should come from.`,
        evidence,
      },
    ];
  }

  const expectedRef = context.expectations.ref;
  const accepted = history.branches.filter(
    (name) =>
      RELEASE_BRANCH_RE.test(name) ||
      (expectedRef !== undefined && refMatches(expectedRef, `refs/heads/${name}`)),
  );
  if (tags.length > 0 || accepted.length > 0) {
    const where =
      tags.length > 0
        ? `the tag ${names(tags)} points at it`
        : `it is on the release branch ${names(accepted)}`;
    return [
      {
        id: "source-commit-not-on-default-branch",
        severity: "info",
        title: `the source commit is not on ${branch}`,
        detail: `${commit} is not in the history of ${branch}; ${where}. That is normal for a release of an older major.`,
        evidence,
      },
    ];
  }
  if (problems.includes("refs-unreadable") || problems.includes("branches-unreadable")) {
    // Many projects release from a tag or a release branch outside the default branch. When
    // GitHub did not say whether one of them has the commit, nobody knows; that is no finding.
    const unread = problems.includes("refs-unreadable")
      ? "The repository's tags and other branches"
      : "The repository's release branches";
    return [
      {
        id: "rebuild-note",
        severity: "info",
        title: "could not check whether a tag or release branch has the source commit",
        detail: `${commit} is not in the history of ${branch}. ${unread} could not be read, so it is not known whether one of them has it. Run the check again, or look the commit up in the repository.`,
        evidence,
      },
    ];
  }
  if (origin === "local") {
    return [
      {
        id: "source-commit-not-on-default-branch",
        severity: "info",
        title: `the source commit is not on ${branch}`,
        detail: `${commit} is not in the history of ${branch}, and no tag or release branch has it. Before a release, for example on a pull request, that is normal.`,
        evidence,
      },
    ];
  }
  const elsewhere = history.branches.filter((name) => !accepted.includes(name));
  const looked = [
    elsewhere.length > 0
      ? `It is on the branch ${names(elsewhere)}, which is not named like a release branch.`
      : "",
    // Not a note like the above: whoever can push a commit can also push that many branches.
    history.incomplete
      ? "The repository has more branches than were looked at, so one of them may have it."
      : "",
  ].filter((part) => part !== "");
  return [
    {
      id: "source-commit-not-on-default-branch",
      severity: "high",
      title: `the source commit is not on ${branch}, and no tag or release branch has it`,
      detail: [
        `${commit} is not part of the project's history as the repository shows it now.`,
        ...looked,
        "GitHub serves a commit by its SHA even when its branch was deleted or when it only exists in a fork, so matching it does not mean that anybody reviewed it. A rewritten branch looks the same. Read the commit before you trust the release; --ref accepts a branch you do release from.",
      ].join(" "),
      evidence,
    },
  ];
}
