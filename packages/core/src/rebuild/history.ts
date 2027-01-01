/**
 * Whether the source commit is part of the project's history. Provenance says which commit a
 * release was built from, not that the commit was ever merged or tagged: GitHub serves a commit
 * by its SHA even when its branch is gone, and also when it only exists in a fork.
 *
 * The answer comes from a stage of its own, next to the clone: `HISTORY_JS` asks the remote,
 * `parseHistory` reads what it printed, and `rules/history.ts` decides what it means.
 */
export interface SourceHistory {
  /** The commit the question was about. */
  commit: string;
  /** Short name of the default branch, e.g. "main". */
  defaultBranch?: string | undefined;
  /** Absent when it could not be found out. Never read absent as true. */
  onDefaultBranch?: boolean | undefined;
  /** Short names of the tags that point at the commit, sorted. */
  tags: string[];
  /**
   * Short names of the other branches that contain the commit, sorted. Only looked for when the
   * commit is not on the default branch and no tag points at it, and only among the branches
   * named like a release branch plus the one the release was built from.
   */
  branches: string[];
  /** True when the remote had more matching tags or branches than were looked at. */
  incomplete?: boolean | undefined;
  /** What could not be found out. Empty when every question was answered. */
  problems: HistoryProblem[];
}

export type HistoryProblem =
  | "refs-unreadable"
  | "default-branch-unreadable"
  | "branches-unreadable";

const HISTORY_PROBLEMS: readonly HistoryProblem[] = [
  "refs-unreadable",
  "default-branch-unreadable",
  "branches-unreadable",
];

export const MAX_HISTORY_TAGS = 500;
export const MAX_HISTORY_BRANCHES = 500;

/**
 * Branches that projects release from next to their default branch, by name: `release/v6`,
 * `releases/19.0.x`, `release-1.66`, `v7.x`, `15-stable`, and the channel names release tools
 * use. Only the name is looked at, so a match is worth an `info` and never nothing at all.
 */
export const RELEASE_BRANCH_RE =
  /^(?:(?:releases?|maintenance|support)[/-][^/].*|v?\d+(?:\.(?:\d+|x))*(?:-(?:stable|lts|latest|dev|maintenance))?|next-(?:major|\d+)|(?:next|latest|stable|lts|canary|alpha|beta|rc)(?:-release)?|main|master)$/;

/** What git allows in a ref name, without control and format characters, and not too long. */
const REF_NAME_RE = /^(?!.*\.\.)[^\s~^:?*[\\\p{C}]{1,255}$/u;

/**
 * Runs in the history stage with `node -e`. Needs nothing from the checkout: it lists the
 * remote's branches and tags, then fetches the commits of the default branch without any trees
 * or file contents. No code and no file of the repository is read. Every step has its own time
 * limit, and a step that fails leaves its answer out and is listed in `problems`.
 */
export const HISTORY_JS = String.raw`
const { execFileSync } = require("node:child_process");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const commit = process.env.RP_COMMIT;
const url = process.env.RP_REPOSITORY + ".git";
const builtFrom = process.env.RP_REF || "";
const releaseBranch = ${RELEASE_BRANCH_RE};
const dir = mkdtempSync(join(tmpdir(), "history-"));
const repo = join(dir, "history.git");
const git = (seconds, ...args) =>
  execFileSync("git", args, {
    timeout: seconds * 1000,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  }).toString();
const has = (commits) => ("\n" + commits).includes("\n" + commit + "\n");
const out = { tags: [], branches: [], problems: [] };
const attempt = (problem, step) => {
  try {
    step();
  } catch (error) {
    console.error(problem + ": " + error.message.split("\n")[0]);
    out.problems.push(problem);
  }
};

let heads = [];
attempt("refs-unreadable", () => {
  const tags = new Set();
  for (const line of git(60, "ls-remote", "--heads", "--tags", url).split("\n")) {
    const [sha, ref = ""] = line.split("\t");
    if (ref.startsWith("refs/heads/")) heads.push(ref.slice(11));
    // An annotated tag is listed twice; the line that ends in ^{} has the commit.
    else if (sha === commit && ref.startsWith("refs/tags/"))
      tags.add(ref.slice(10).replace(/\^\{\}$/, ""));
  }
  out.tags = [...tags].sort().slice(0, ${MAX_HISTORY_TAGS});
  if (tags.size > out.tags.length) out.incomplete = true;
});
attempt("default-branch-unreadable", () => {
  git(120, "clone", "-q", "--bare", "--single-branch", "--no-tags", "--filter=tree:0", url, repo);
  out.defaultBranch = git(10, "-C", repo, "symbolic-ref", "HEAD").trim().slice(11);
  out.onDefaultBranch = has(git(60, "-C", repo, "rev-list", "HEAD"));
});
if (out.onDefaultBranch === false && out.tags.length === 0) {
  attempt("branches-unreadable", () => {
    const first = heads.filter((name) => "refs/heads/" + name === builtFrom);
    const named = heads.filter((name) => releaseBranch.test(name) && !first.includes(name)).sort();
    const all = [...first, ...named].filter((name) => name !== out.defaultBranch);
    const looked = all.slice(0, ${MAX_HISTORY_BRANCHES});
    if (all.length > looked.length) out.incomplete = true;
    if (looked.length === 0) return;
    const specs = looked.map((name, i) => "+refs/heads/" + name + ":refs/looked/" + i);
    git(120, "-C", repo, "fetch", "-q", "--no-tags", "--filter=tree:0", "origin", ...specs);
    if (!has(git(60, "-C", repo, "rev-list", "--glob=refs/looked"))) return;
    const found = git(60, "-C", repo, "for-each-ref", "--contains", commit, "--format=%(refname)", "refs/looked");
    out.branches = found.split("\n").filter(Boolean).map((ref) => looked[Number(ref.slice(12))]).sort();
  });
}
rmSync(dir, { recursive: true, force: true });
process.stdout.write(JSON.stringify(out));
`;

/** Longer than the time limits inside the script together, so that its own answer is heard. */
export const HISTORY_TIMEOUT_MS = 8 * 60_000;

function refNames(value: unknown, max: number): string[] {
  return Array.isArray(value)
    ? value
        .filter((name): name is string => typeof name === "string" && REF_NAME_RE.test(name))
        .slice(0, max)
    : [];
}

/** When the stage printed nothing usable: no question was answered. */
function unanswered(commit: string): SourceHistory {
  return {
    commit,
    tags: [],
    branches: [],
    problems: ["refs-unreadable", "default-branch-unreadable"],
  };
}

/**
 * Reads what the history stage printed, without trusting it. Ref names are checked again here.
 * Never throws: whatever cannot be read is an unanswered question.
 */
export function parseHistory(stdout: string, commit: string): SourceHistory {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return unanswered(commit);
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return unanswered(commit);
  }
  const value = json as Record<string, unknown>;
  const listed = Array.isArray(value.problems) ? value.problems : [];
  const problems = HISTORY_PROBLEMS.filter((problem) => listed.includes(problem));
  const answered = typeof value.onDefaultBranch === "boolean";
  if (!answered && !problems.includes("default-branch-unreadable")) {
    problems.push("default-branch-unreadable");
  }
  const defaultBranch = refNames([value.defaultBranch], 1)[0];
  return {
    commit,
    ...(defaultBranch !== undefined ? { defaultBranch } : {}),
    ...(answered ? { onDefaultBranch: value.onDefaultBranch as boolean } : {}),
    tags: refNames(value.tags, MAX_HISTORY_TAGS),
    branches: refNames(value.branches, MAX_HISTORY_BRANCHES),
    ...(value.incomplete === true ? { incomplete: true } : {}),
    problems,
  };
}
