import { ToolError } from "../errors.js";

/**
 * What the user said a release must look like, beyond its files: the repository (`--repo`),
 * the workflow that built it (`--workflow`) and the ref it was built from (`--ref`). Each is
 * compared with what the certificate says, never with the build job's own claim.
 */
export interface Expectations {
  repository?: string | undefined;
  /**
   * Where `repository` comes from: `--repo`, or the policy file of the source commit when the
   * option was not given. It defaults to the option.
   */
  repositoryFrom?: "option" | "policy" | undefined;
  /** A workflow path as the certificate names it, e.g. `.github/workflows/release.yml`. */
  workflow?: string | undefined;
  /** A full ref or a pattern for one, e.g. `refs/heads/main` or `refs/tags/v*`. */
  ref?: string | undefined;
}

/** GitHub only runs workflow files directly inside this directory. */
const WORKFLOW_PATH_RE = /^\.github\/workflows\/[^/\\\s]+\.ya?ml$/u;

/** A full ref, or a pattern for one: nothing git forbids in a ref name, apart from `*`. */
const REF_PATTERN_RE = /^refs\/[^\s~^:?[\\\p{Cc}]+$/u;
const MAX_REF_PATTERN_LENGTH = 255;

/**
 * Validates `--workflow`. The certificate names the workflow as a path inside the repository,
 * so a value that could never equal one (absolute, with `..`, outside `.github/workflows/`,
 * empty) is a usage error, not an expectation that silently always fails. A leading `./` is
 * dropped; the comparison itself is exact and case-sensitive.
 */
export function parseExpectedWorkflow(
  value: string | undefined,
  inputName = "--workflow",
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const workflow = value.trim().replace(/^\.\//, "");
  if (!WORKFLOW_PATH_RE.test(workflow) || workflow.split("/").includes("..")) {
    throw new ToolError(
      `${inputName} must be the path of a workflow file in the repository, such as .github/workflows/release.yml, got ${JSON.stringify(value)}`,
    );
  }
  return workflow;
}

/**
 * Validates `--ref`: a full ref such as `refs/heads/main`, or a pattern such as
 * `refs/tags/v*`. As in GitHub's own filters, `*` matches inside one path segment and `**`
 * across segments. A short name like `main` could never equal a certified ref, so it is a
 * usage error.
 */
export function parseExpectedRef(
  value: string | undefined,
  inputName = "--ref",
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const ref = value.trim();
  if (
    ref.length > MAX_REF_PATTERN_LENGTH ||
    !REF_PATTERN_RE.test(ref) ||
    ref.includes("..") ||
    ref.includes("//") ||
    ref.includes("***") ||
    ref.endsWith("/")
  ) {
    throw new ToolError(
      `${inputName} must be a full ref or a pattern for one, such as refs/heads/main or refs/tags/v*, got ${JSON.stringify(value)}`,
    );
  }
  return ref;
}

type Token = { literal: string } | { star: "segment" | "any" };

function tokenize(pattern: string): Token[] {
  const tokens: Token[] = [];
  for (const part of pattern.split(/(\*\*|\*)/)) {
    if (part === "**") {
      tokens.push({ star: "any" });
    } else if (part === "*") {
      tokens.push({ star: "segment" });
    } else if (part !== "") {
      tokens.push({ literal: part });
    }
  }
  return tokens;
}

/**
 * Whether `ref` matches a pattern accepted by `parseExpectedRef`. Walks the pattern once and
 * keeps the set of positions in `ref` it can have reached, so the time is bounded by
 * pattern length times ref length whatever the two contain. No regular expression is built
 * from the pattern.
 */
export function refMatches(pattern: string, ref: string): boolean {
  // reached[i]: the tokens so far can match exactly the first i characters of ref.
  let reached = new Array<boolean>(ref.length + 1).fill(false);
  reached[0] = true;
  for (const token of tokenize(pattern)) {
    const next = new Array<boolean>(ref.length + 1).fill(false);
    if ("literal" in token) {
      for (let i = 0; i + token.literal.length <= ref.length; i += 1) {
        if (reached[i] && ref.startsWith(token.literal, i)) {
          next[i + token.literal.length] = true;
        }
      }
    } else {
      for (let i = 0; i <= ref.length; i += 1) {
        const extended =
          i > 0 && next[i - 1] === true && (token.star === "any" || ref[i - 1] !== "/");
        next[i] = reached[i] === true || extended;
      }
    }
    reached = next;
  }
  return reached[ref.length] === true;
}
