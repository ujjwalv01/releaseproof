import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { readTarball } from "../diff/tarball.js";
import { errorMessage, ToolError } from "../errors.js";
import { formatLimit, MAX_REGISTRY_BYTES } from "../registry/client.js";
import { type PackageSpec, parseSpec } from "../registry/spec.js";
import { readManifest } from "../rules/manifest.js";
import { computeDigests } from "./digests.js";
import { repositoryHint } from "./published.js";
import type { ReleaseArtifact } from "./types.js";

export interface FetchLocalOptions {
  /** Largest file that is read. Defaults to the cap for a registry download. */
  maxBytes?: number | undefined;
}

/** Control and invisible formatting characters, which must not reach a terminal as they are. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}]/gu;

function escapeUnprintable(text: string): string {
  return text.replace(
    UNPRINTABLE,
    (char) => `\\u${(char.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`,
  );
}

/** A value from the archive for an error message: shortened, quoted, nothing unprintable. */
function shown(value: unknown): string {
  if (typeof value !== "string") {
    return value === undefined ? "nothing" : `a ${Array.isArray(value) ? "list" : typeof value}`;
  }
  return escapeUnprintable(JSON.stringify(value.length > 80 ? `${value.slice(0, 80)}…` : value));
}

function readFailure(error: unknown): string {
  switch ((error as NodeJS.ErrnoException | undefined)?.code) {
    case "ENOENT":
    case "ENOTDIR":
      return "no such file";
    case "EACCES":
    case "EPERM":
      return "permission denied";
    default:
      return errorMessage(error);
  }
}

/**
 * Reads a package tarball from disk, for example the file `npm pack` wrote, so a release can
 * be checked before it is published. Nothing is unpacked or executed and no registry is
 * asked. The name and version come from the archive's own `package.json`: untrusted data,
 * validated like a package spec the user typed.
 */
export async function fetchLocal(
  filePath: string,
  options: FetchLocalOptions = {},
): Promise<ReleaseArtifact> {
  const maxBytes = options.maxBytes ?? MAX_REGISTRY_BYTES;
  const file = path.basename(filePath);
  const tooLarge = () =>
    new ToolError(`${filePath} is larger than ${formatLimit(maxBytes)}; refusing to read it`);

  let tarball: Buffer;
  try {
    const stats = await stat(filePath);
    if (stats.isDirectory()) {
      throw new ToolError(`${filePath} is a directory; give the .tgz file that npm pack writes`);
    }
    if (!stats.isFile()) {
      throw new ToolError(`${filePath} is not a regular file`);
    }
    if (stats.size > maxBytes) {
      throw tooLarge();
    }
    tarball = await readFile(filePath);
  } catch (error) {
    if (error instanceof ToolError) {
      throw error;
    }
    throw new ToolError(`could not read ${filePath}: ${readFailure(error)}`);
  }
  // The file can grow between the two calls; the cap is on what was actually read.
  if (tarball.length > maxBytes) {
    throw tooLarge();
  }

  const contents = readTarball(tarball);
  const manifest = readManifest(contents);
  if (!manifest.ok) {
    const why =
      contents.entries.size === 0
        ? escapeUnprintable((contents.problems[0] ?? "archive has no entries").slice(0, 200))
        : manifest.problem;
    throw new ToolError(`${file} is not a readable npm package tarball: ${why}`);
  }
  const { name, version } = manifest.manifest;
  let spec: PackageSpec | undefined;
  if (typeof name === "string" && typeof version === "string") {
    try {
      spec = parseSpec(`${name}@${version}`);
    } catch (error) {
      if (!(error instanceof ToolError)) {
        throw error;
      }
    }
  }
  if (!spec || spec.name !== name) {
    throw new ToolError(
      `${file}: its package.json does not give a valid package name and an exact version (name ${shown(name)}, version ${shown(version)})`,
    );
  }

  return {
    origin: { kind: "local", file },
    name: spec.name,
    version: spec.version,
    purl: spec.purl,
    tarball,
    digests: computeDigests(tarball),
    dist: null,
    hints: { repository: repositoryHint(manifest.manifest.repository) },
    attestations: null,
  };
}
