import { MAX_POLICY_BYTES, POLICY_FILE } from "../policy/policy.js";

/** A `releaseproof.json` found in the commit: its text, or why it was not read. */
export type PolicyFile = { path: string; text: string } | { path: string; problem: string };

/**
 * What the clone stage reports back about the repository. Produced inside the container
 * by reading files only (no repository code runs); parsed here without trusting it.
 */
export interface PackageInfo {
  /** Directory relative to the repository root, "." for the root package.json. */
  dir: string;
  name?: string | undefined;
  version?: string | undefined;
  private?: boolean | undefined;
  scripts?: Record<string, string> | undefined;
  packageManager?: string | undefined;
  publishConfig?: Record<string, unknown> | undefined;
  engines?: Record<string, string> | undefined;
  volta?: { node?: string | undefined } | undefined;
  hasWorkspaces?: boolean | undefined;
  /** Lockfiles next to this package.json (Lerna-style repos install per package). */
  lockfiles?: string[] | undefined;
  /** `releaseproof.json` next to this package.json, when the commit tracks one. */
  policy?: PolicyFile | undefined;
  /** What the directory of this package.json says about the project; not set for the root. */
  project?: ProjectFiles | undefined;
}

/** The files of one directory that say how the project in it is installed. */
export interface ProjectFiles {
  /** Names of lockfiles present in the directory. */
  lockfiles: string[];
  /** pnpm `lockfileVersion`, npm `lockfileVersion`, Yarn `__metadata` presence, when readable. */
  lockfileDetails: {
    pnpm?: string | undefined;
    npm?: number | undefined;
    yarnBerry?: boolean | undefined;
  };
  /** Contents of .nvmrc, .node-version and .tool-versions when present. */
  nodeVersionFiles: Record<string, string>;
  hasYarnrcYml: boolean;
  hasPnpmWorkspace: boolean;
  /** lerna.json: a workspace even without npm `workspaces`. */
  hasLernaJson: boolean;
}

/** The project files are those of the repository root. */
export interface RepoInspection extends ProjectFiles {
  commit: string;
  hasSubmodules: boolean;
  packages: PackageInfo[];
  /** Text of the release workflow file, when a path was known and the file exists. */
  workflow: string | null;
  /** `releaseproof.json` at the repository root, when the commit tracks one. */
  rootPolicy?: PolicyFile | undefined;
}

export class InspectionError extends Error {
  override readonly name = "InspectionError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") {
      out[key] = entry;
    }
  }
  return out;
}

/** Why the clone stage did not copy a policy file. Its own wording is never printed. */
const POLICY_FILE_PROBLEMS = new Map([
  ["not-a-file", "is not a regular file and was not read"],
  ["too-large", `is larger than ${MAX_POLICY_BYTES / 1024} KiB and was not read`],
  ["too-many", "was not read: the policy files in this repository are too large together"],
]);
const POLICY_FILE_UNREADABLE = "could not be read";

function parsePolicyFile(value: unknown, dir: string): PolicyFile | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const path = dir === "." ? POLICY_FILE : `${dir}/${POLICY_FILE}`;
  if (typeof value.text === "string") {
    return Buffer.byteLength(value.text, "utf8") > MAX_POLICY_BYTES
      ? { path, problem: POLICY_FILE_PROBLEMS.get("too-large") ?? POLICY_FILE_UNREADABLE }
      : { path, text: value.text };
  }
  const code = typeof value.problem === "string" ? value.problem : "";
  return { path, problem: POLICY_FILE_PROBLEMS.get(code) ?? POLICY_FILE_UNREADABLE };
}

function parseProjectFiles(value: Record<string, unknown>): ProjectFiles {
  const details = isRecord(value.lockfileDetails) ? value.lockfileDetails : {};
  return {
    lockfiles: Array.isArray(value.lockfiles)
      ? value.lockfiles.filter((entry): entry is string => typeof entry === "string")
      : [],
    lockfileDetails: {
      pnpm: optionalString(details.pnpm),
      npm: typeof details.npm === "number" ? details.npm : undefined,
      yarnBerry: typeof details.yarnBerry === "boolean" ? details.yarnBerry : undefined,
    },
    nodeVersionFiles: stringRecord(value.nodeVersionFiles) ?? {},
    hasYarnrcYml: value.hasYarnrcYml === true,
    hasPnpmWorkspace: value.hasPnpmWorkspace === true,
    hasLernaJson: value.hasLernaJson === true,
  };
}

function parsePackage(value: unknown): PackageInfo {
  if (!isRecord(value) || typeof value.dir !== "string") {
    throw new InspectionError("package entry is malformed");
  }
  if (value.dir.includes("\0")) {
    throw new InspectionError("package directory contains NUL");
  }
  if (value.dir.startsWith("/") || value.dir.split("/").includes("..")) {
    throw new InspectionError(`package directory "${value.dir}" is not inside the repository`);
  }
  const policy = parsePolicyFile(value.policy, value.dir);
  const publishConfig = isRecord(value.publishConfig) ? value.publishConfig : undefined;
  if (typeof publishConfig?.directory === "string" && publishConfig.directory.includes("\0")) {
    throw new InspectionError("publishConfig.directory contains NUL");
  }
  return {
    dir: value.dir,
    name: optionalString(value.name),
    version: optionalString(value.version),
    private: typeof value.private === "boolean" ? value.private : undefined,
    scripts: stringRecord(value.scripts),
    packageManager: optionalString(value.packageManager),
    publishConfig,
    engines: stringRecord(value.engines),
    ...(isRecord(value.volta) ? { volta: { node: optionalString(value.volta.node) } } : {}),
    hasWorkspaces: typeof value.hasWorkspaces === "boolean" ? value.hasWorkspaces : undefined,
    lockfiles: Array.isArray(value.lockfiles)
      ? value.lockfiles.filter((entry): entry is string => typeof entry === "string")
      : undefined,
    ...(policy ? { policy } : {}),
    ...(isRecord(value.project) ? { project: parseProjectFiles(value.project) } : {}),
  };
}

/** Validates the inspection JSON printed by the clone stage. Throws InspectionError. */
export function parseInspection(json: unknown): RepoInspection {
  if (!isRecord(json)) {
    throw new InspectionError("inspection is not an object");
  }
  if (typeof json.commit !== "string" || !/^[0-9a-f]{40}$/.test(json.commit)) {
    throw new InspectionError("inspection has no commit");
  }
  if (!Array.isArray(json.packages)) {
    throw new InspectionError("inspection has no packages list");
  }
  const rootPolicy = parsePolicyFile(json.rootPolicy, ".");
  return {
    commit: json.commit,
    ...parseProjectFiles(json),
    hasSubmodules: json.hasSubmodules === true,
    packages: json.packages.map(parsePackage),
    workflow: typeof json.workflow === "string" ? json.workflow : null,
    ...(rootPolicy ? { rootPolicy } : {}),
  };
}
