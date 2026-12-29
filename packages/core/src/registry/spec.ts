import { ToolError } from "../errors.js";

export interface PackageSpec {
  name: string;
  version: string;
  /** Package URL as used in attestation subjects, e.g. `pkg:npm/%40scope/name@1.2.3`. */
  purl: string;
}

// Accept uppercase for legacy npm packages published before the lowercase-only rule.
// Keep the published casing, URL-safe characters, optional scope and max 214 chars.
const NAME_RE = /^(@[A-Za-z0-9-~][A-Za-z0-9-._~]*\/)?[A-Za-z0-9-~][A-Za-z0-9-._~]*$/;
// An exact semver version without build metadata (npm drops build metadata at publish).
// Ranges and tags are rejected on purpose: a verdict must be about one immutable tarball.
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const BUILD_METADATA_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\+[0-9A-Za-z.-]+$/;

const RANGE_RE =
  /^(?:[*xX]|\d+(?:\.(?:\d+|[xX*])){0,2}(?:-[0-9A-Za-z.-]+)?|\^.+|~.+|>=?.+|<=?.+|==.+|\d+\.\d+\.\d+\s+-\s+\d+\.\d+\.\d+|.+\|\|.+)$/;

/**
 * A clearer message for kinds of npm spec releaseproof does not check, or
 * undefined to keep the caller's existing message. Only consulted where
 * parseSpec already throws, so which inputs parse never changes. The whole
 * argument is examined (a tarball URL is a URL, not a local file), as is the
 * part after the last `@` for forms like `pkg@github:user/repo`.
 */
function unsupportedSpecMessage(input: string, rawVersion?: string): string | undefined {
  const targets = rawVersion === undefined ? [input] : [input, rawVersion];
  const matches = (re: RegExp) => targets.some((t) => re.test(t));
  if (matches(/^https?:\/\//i)) {
    return `"${input}" is a URL; give the package name and exact version instead, for example sigstore@5.0.0`;
  }
  if (
    matches(/^(?:git\+|git:\/\/|ssh:\/\/|github:|gitlab:|bitbucket:)/i) ||
    /^git@[^:\s]+:/.test(input) ||
    (rawVersion !== undefined && /^[^:\s]+:/.test(rawVersion) && input.startsWith("git@"))
  ) {
    return `"${input}" is a git dependency; releaseproof checks a version published to an npm registry, for example sigstore@5.0.0`;
  }
  if (matches(/(?:^|@)npm:/i)) {
    return `"${input}" is an npm: alias; give the real package name and exact version instead, for example sigstore@5.0.0`;
  }
  if (
    matches(/^(?:\.\.?\/|\/|[A-Za-z]:[\\/]|file:)/i) ||
    (rawVersion === undefined && /\.(?:tgz|tar\.gz)$/i.test(input)) ||
    (rawVersion !== undefined && /\.(?:tgz|tar\.gz)$/i.test(rawVersion) && !/^\d/.test(rawVersion))
  ) {
    return `"${input}" is a local file or folder; releaseproof checks a published version, for example sigstore@5.0.0, or a staged one with --stage <id>`;
  }
  if (
    rawVersion !== undefined &&
    !VERSION_RE.test(rawVersion.trim().replace(/^[v=]/, "")) &&
    RANGE_RE.test(rawVersion.trim())
  ) {
    return `"${rawVersion}" is a version range; give an exact version such as 1.2.3 (a verdict is about one tarball, so pick one version)`;
  }
  return undefined;
}

/** Parses `<name>@<version>` where the version is exact. */
export function parseSpec(input: string): PackageSpec {
  const at = input.lastIndexOf("@");
  if (at <= 0) {
    const unsupported = unsupportedSpecMessage(input);
    if (unsupported) throw new ToolError(unsupported);
    if (input.length <= 214 && NAME_RE.test(input)) {
      throw new ToolError(
        `Give an exact version: ${input}@<version>, for example ${input}@1.2.3 (npm view ${input} version prints the latest)`,
      );
    }
    throw new ToolError(`Expected <name>@<version>, got "${input}"`);
  }
  const name = input.slice(0, at);
  const rawVersion = input.slice(at + 1);
  if (name.length > 214 || !NAME_RE.test(name)) {
    throw new ToolError(
      unsupportedSpecMessage(input, rawVersion) ?? `Invalid package name "${name}"`,
    );
  }
  const version = rawVersion.replace(/^[v=]/, "");
  if (BUILD_METADATA_RE.test(version)) {
    throw new ToolError(
      `npm never publishes versions with build metadata ("${rawVersion}"); use ${version.split("+")[0]}`,
    );
  }
  if (!VERSION_RE.test(version)) {
    throw new ToolError(
      unsupportedSpecMessage(input, rawVersion) ??
        `Expected an exact version such as 1.2.3, got "${rawVersion}"`,
    );
  }
  return { name, version, purl: toPurl(name, version) };
}

/** Same encoding as npm-package-arg's toPurl: only the leading `@` of a scope is escaped. */
export function toPurl(name: string, version: string): string {
  return `pkg:npm/${name.replace(/^@/, "%40")}@${version}`;
}
