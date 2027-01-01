/**
 * Ordering of exact versions by semver precedence, and the choice of "the release before this
 * one". Pure: the same list of versions always gives the same answer, whatever its order.
 */

const EXACT_VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
/** Longer than this is not a version anyone published on purpose; npm refuses them as well. */
const MAX_VERSION_LENGTH = 256;

/**
 * The version npm itself creates as a placeholder when the first version of a package is
 * staged. It is not a release, so it is never what a release is compared with.
 */
export const STAGE_PLACEHOLDER_VERSION = "0.0.0-stage";

interface ParsedVersion {
  core: [string, string, string];
  prerelease: string[];
}

function parseVersion(version: string): ParsedVersion | undefined {
  if (version.length > MAX_VERSION_LENGTH) {
    return undefined;
  }
  const match = EXACT_VERSION_RE.exec(version);
  if (!match) {
    return undefined;
  }
  return {
    core: [match[1] as string, match[2] as string, match[3] as string],
    prerelease: match[4] === undefined ? [] : match[4].split("."),
  };
}

/** Compares digit strings as numbers of any size: `Number` would lose precision. */
function compareDigits(a: string, b: string): number {
  const left = a.replace(/^0+(?=\d)/, "");
  const right = b.replace(/^0+(?=\d)/, "");
  if (left.length !== right.length) {
    return left.length - right.length;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareIdentifiers(a: string, b: string): number {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) {
    return compareDigits(a, b);
  }
  if (aNumeric !== bNumeric) {
    return aNumeric ? -1 : 1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareParsed(a: ParsedVersion, b: ParsedVersion): number {
  for (let index = 0; index < 3; index += 1) {
    const order = compareDigits(a.core[index] as string, b.core[index] as string);
    if (order !== 0) {
      return order;
    }
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    // A release comes after every prerelease of the same version.
    return b.prerelease.length - a.prerelease.length;
  }
  for (let index = 0; index < Math.min(a.prerelease.length, b.prerelease.length); index += 1) {
    const order = compareIdentifiers(a.prerelease[index] as string, b.prerelease[index] as string);
    if (order !== 0) {
      return order;
    }
  }
  return a.prerelease.length - b.prerelease.length;
}

/**
 * The highest of `versions` that is lower than `target` by semver precedence, or undefined
 * when there is none (a first release). Prereleases are only candidates when the target is a
 * prerelease itself. The list comes from the registry, so anything that is not an exact
 * version is skipped; a returned string is always one.
 */
export function previousVersion(versions: readonly string[], target: string): string | undefined {
  const wanted = parseVersion(target);
  if (!wanted) {
    return undefined;
  }
  let best: { version: string; parsed: ParsedVersion } | undefined;
  for (const version of versions) {
    if (version === STAGE_PLACEHOLDER_VERSION) {
      continue;
    }
    const parsed = parseVersion(version);
    if (!parsed || (parsed.prerelease.length > 0 && wanted.prerelease.length === 0)) {
      continue;
    }
    if (compareParsed(parsed, wanted) < 0 && (!best || compareParsed(parsed, best.parsed) > 0)) {
      best = { version, parsed };
    }
  }
  return best?.version;
}
