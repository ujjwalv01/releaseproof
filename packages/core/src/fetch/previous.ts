import { ToolError } from "../errors.js";
import { resolveToken } from "../registry/auth.js";
import { normalizeRegistry, type RegistryOptions, registryJson } from "../registry/client.js";
import { type PackageSpec, toPurl } from "../registry/spec.js";
import { previousVersion } from "../registry/versions.js";
import { base64ToHex, sha512FromIntegrity } from "./digests.js";
import { readAttestations, readDist, registryRelativePath } from "./published.js";
import type { AttestationsResponse } from "./types.js";

/**
 * The short form of a package document: names, versions and `dist`, without readmes and
 * most of the manifest. Several times smaller than the full one for packages with many
 * versions. A registry that does not know it answers with the full document.
 */
const ABBREVIATED_DOCUMENT =
  "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*";

/**
 * Cap for a package document. It lists every version ever published, so it is the largest
 * JSON a registry serves: 25 MB in the short form for `next` at the end of 2026.
 */
const MAX_PACKAGE_DOCUMENT_BYTES = 128 * 1024 * 1024;

/** What is needed to verify the provenance of an earlier version. Its tarball is not fetched. */
export interface PreviousArtifact {
  version: string;
  purl: string;
  /** From the registry's `integrity`. The signed subject of the provenance has to match it. */
  sha512Hex: string;
  attestations: AttestationsResponse | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The versions of a full package document that were published before `version`. */
function publishedBefore(time: unknown, versions: string[], version: string): string[] {
  const at = (candidate: string): number => {
    const value = isRecord(time) ? time[candidate] : undefined;
    return typeof value === "string" ? Date.parse(value) : Number.NaN;
  };
  const target = at(version);
  if (Number.isNaN(target)) {
    throw new ToolError(`Registry did not say when ${version} was published`);
  }
  return versions.filter((candidate) => at(candidate) < target);
}

export interface PreviousReleaseOptions extends RegistryOptions {
  /**
   * Only consider versions published before this one. By version number alone, an old major
   * can come after a patch release that was made for the line before it much later. The
   * publish times are only in the full package document, which can be many megabytes, so the
   * caller asks for this when the answer matters. Not for a staged version: it is not
   * published yet, so everything else is earlier.
   */
  byPublishTime?: boolean | undefined;
}

/**
 * Finds the release before `spec` and fetches its attestations. Returns null when `spec` is
 * the first release. Throws ToolError when the registry could not answer: that is "unknown",
 * and the caller must not take it for "nothing changed".
 */
export async function fetchPreviousRelease(
  spec: Pick<PackageSpec, "name" | "version">,
  options: PreviousReleaseOptions = {},
): Promise<PreviousArtifact | null> {
  const registry = normalizeRegistry(options.registry);
  const token = resolveToken(registry, {
    explicit: options.token,
    env: options.env,
    npmrcPaths: options.npmrcPaths,
  });
  const requestOptions: RegistryOptions = { ...options, registry, token };
  const document = await registryJson<unknown>(
    `/${spec.name.replace("/", "%2f")}`,
    requestOptions,
    {
      accept: options.byPublishTime ? undefined : ABBREVIATED_DOCUMENT,
      maxBytes: MAX_PACKAGE_DOCUMENT_BYTES,
    },
  );
  if (document === null) {
    // Not the same as "first release": a registry also answers 404 when a token is missing.
    throw new ToolError(`Registry has no package document for ${spec.name}`);
  }
  if (!isRecord(document) || document.name !== spec.name || !isRecord(document.versions)) {
    throw new ToolError(`Registry returned an unexpected package document for ${spec.name}`);
  }
  const versions = Object.keys(document.versions);
  const version = previousVersion(
    options.byPublishTime ? publishedBefore(document.time, versions, spec.version) : versions,
    spec.version,
  );
  if (version === undefined) {
    return null;
  }
  const specString = `${spec.name}@${version}`;
  const manifest = document.versions[version];
  const dist = readDist(isRecord(manifest) ? manifest.dist : undefined);
  const sha512 = dist.integrity ? sha512FromIntegrity(dist.integrity) : undefined;
  if (!sha512) {
    throw new ToolError(`Registry did not provide a sha512 integrity for ${specString}`);
  }
  let attestations: AttestationsResponse | null = null;
  if (dist.attestations) {
    attestations = readAttestations(
      await registryJson<unknown>(
        registryRelativePath(registry, dist.attestations.url, "attestations"),
        requestOptions,
      ),
    );
    if (!attestations) {
      // The registry lists attestations for this version and then does not serve them.
      throw new ToolError(`Registry did not return the attestations it lists for ${specString}`);
    }
  }
  return {
    version,
    purl: toPurl(spec.name, version),
    sha512Hex: base64ToHex(sha512),
    attestations,
  };
}
