import { ToolError } from "../errors.js";
import { type Policy, parsePolicy } from "../policy/policy.js";
import { isPackageName } from "../registry/spec.js";
import type { PackageInfo, ProjectFiles, RepoInspection } from "./inspect.js";

export const WORK_DIR = "/work";
export const REPO_DIR = "/work/repo";
export const OUT_DIR = "/work/out";
export const DEFAULT_NODE_MAJOR = 22;

const IMAGE_PATH_COMPONENT = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const IMAGE_REFERENCE_RE = new RegExp(
  `^(?:[A-Za-z0-9][A-Za-z0-9.-]*(?::[0-9]+)?/)?${IMAGE_PATH_COMPONENT}(?:/${IMAGE_PATH_COMPONENT})*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-fA-F0-9]{64})?$`,
);

/** Common Docker names, optional registry port/tag and SHA-256 digest; never Docker flags. */
export function validateImageReference(image: string, inputName = "--image"): string {
  // `$` also matches before a final newline in JavaScript, so reject whitespace separately.
  if (/\s/.test(image) || !IMAGE_REFERENCE_RE.test(image)) {
    throw new ToolError(
      `${inputName} must be a Docker image reference such as node:22-bookworm, got ${JSON.stringify(image)}`,
    );
  }
  return image;
}

/** Shared CLI/Action validation for `--node` / `node`: plain decimal digits in [10, 40]. */
export function parseNodeMajorOption(
  value: string | undefined,
  inputName = "--node",
): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (inputName !== "--node" && trimmed === "") return undefined;
  if (/^\d{1,2}$/.test(trimmed)) {
    const major = Number(trimmed);
    if (major >= 10 && major <= 40) {
      return major;
    }
  }
  throw new ToolError(
    `${inputName} must be a Node.js major version such as 22, got ${JSON.stringify(value)}`,
  );
}

/** Shared CLI/Action validation for `--source-package`: a name npm could have. */
export function parseSourcePackageOption(
  value: string | undefined,
  inputName = "--source-package",
): string | undefined {
  if (value === undefined) return undefined;
  const name = value.trim();
  if (!isPackageName(name)) {
    throw new ToolError(
      `${inputName} must be a package name such as @scope/name, without a version, got ${JSON.stringify(value)}`,
    );
  }
  return name;
}

/** Shared CLI/Action validation for `--pack-dir`: a directory inside the repository. */
export function parsePackDirOption(
  value: string | undefined,
  inputName = "--pack-dir",
): string | undefined {
  if (value === undefined) return undefined;
  const parts = value.trim().replace(/^\.\//, "").replace(/\/$/, "").split("/");
  if (
    parts.some((part) => part === "" || part === "." || part === "..") ||
    /[\\\p{Cc}]/u.test(value)
  ) {
    throw new ToolError(
      `${inputName} must be a directory below the repository root, such as dist/my-package, got ${JSON.stringify(value)}`,
    );
  }
  return parts.join("/");
}

export type PackageManagerName = "npm" | "pnpm" | "yarn-berry" | "yarn-classic";

/** Scripts npm runs during `npm pack`; their presence means the install stage is needed. */
export const PACK_TIME_SCRIPTS = [
  "prepack",
  "prepare",
  "prepublishOnly",
  "postpack",
  "preprepare",
  "postprepare",
  "prepublish",
] as const;

export interface PackageManager {
  name: PackageManagerName;
  /** Corepack spec such as `pnpm@10.4.1` or `yarn@1`; undefined for the image's npm. */
  spec: string | undefined;
  /** Where the choice came from, for the report. */
  source: string;
}

/** One command to run inside the container: argv (never a shell string) and its directory. */
export interface Command {
  argv: string[];
  cwd: string;
}

/** The policy file of the package in the source commit, and what the plan took from it. */
export interface PolicyUse {
  /** Path of the file in the commit: next to the package.json, else at the repository root. */
  file: string;
  /** False when the caller said not to use policy files; nothing in the file is read then. */
  applied: boolean;
  /** The file's text, when it could be read. */
  text: string | undefined;
  /** The parts of the file that were understood. Empty when `applied` is false. */
  policy: Policy;
  /** What was not understood, or why the file was not read. */
  problems: string[];
  /** Build settings the plan took from the file: "build.command", "build.node". */
  used: string[];
  /** Build settings the file has that an option replaced. */
  overridden: string[];
}

export interface BuildPlan {
  packageDir: string;
  /** The name of the release; `sourceName` is the one in the source when it is another. */
  packageName: string;
  sourceName?: string | undefined;
  packageVersion: string | undefined;
  manager: PackageManager;
  nodeMajor: number;
  nodeSource: string;
  image: string;
  /** Undefined when nothing needs node_modules; `installSkipped` says why. */
  install: Command | undefined;
  installSkipped?: string | undefined;
  /** A second install in the package directory, for Lerna repos without workspaces. */
  installExtra?: Command | undefined;
  /**
   * The released version, applied to package.json before packing when the commit carries a
   * different one (release tooling such as semantic-release sets it at publish time).
   */
  setVersion?: string | undefined;
  /** Where `setVersion` is applied, when that is not `packDir`. */
  setVersionDir?: string | undefined;
  /**
   * What the release step writes into the packed package.json after the build: the new name
   * of a renamed package, and the version when the directory is only made by the build.
   */
  packedManifest?: { name?: string | undefined; version?: string | undefined } | undefined;
  /** Runs dependency lifecycle scripts offline. Failure is logged, not fatal. */
  rebuildDeps: Command | undefined;
  build: Command | undefined;
  buildSource: string;
  pack: Command;
  /** Directory that gets packed: the package dir, `publishConfig.directory` or `--pack-dir`. */
  packDir: string;
  warnings: string[];
  /** Undefined when the commit has no policy file for this package. */
  policy?: PolicyUse | undefined;
}

export interface PlanOverrides {
  image?: string | undefined;
  nodeMajor?: number | undefined;
  /** Replaces the detected build command; run in the package directory with the image's shell. */
  buildCommand?: string | undefined;
  /** The package's name in the source, when it is published under another one. */
  sourcePackage?: string | undefined;
  /** Directory to pack, relative to the repository root, such as one the build creates. */
  packDir?: string | undefined;
}

export interface PlanInput {
  inspection: RepoInspection;
  target: { name: string; version: string };
  overrides?: PlanOverrides | undefined;
  /** False to leave the commit's policy file unused. Defaults to true. */
  usePolicy?: boolean | undefined;
}

/**
 * The policy file for a package: the one next to its package.json, else the one at the
 * repository root. The two are never merged.
 */
function policyFor(
  inspection: RepoInspection,
  pkg: PackageInfo,
  apply: boolean,
): PolicyUse | undefined {
  const file = pkg.policy ?? inspection.rootPolicy;
  if (!file) {
    return undefined;
  }
  const use: PolicyUse = {
    file: file.path,
    applied: apply,
    text: "text" in file ? file.text : undefined,
    policy: { build: {}, acknowledge: [] },
    problems: [],
    used: [],
    overridden: [],
  };
  if (!apply) {
    return use;
  }
  if ("problem" in file) {
    use.problems.push(file.problem);
    return use;
  }
  const read = parsePolicy(file.text);
  use.policy = read.policy;
  use.problems = read.problems;
  return use;
}

export type PlanResult = { ok: true; plan: BuildPlan } | { ok: false; reason: string };

/** The directory whose lockfile and package manager install a package. */
interface Project {
  /** Relative to the repository root, "." for the root itself. */
  dir: string;
  /** Its package.json; a repository root can have none. */
  root: PackageInfo | undefined;
  files: ProjectFiles;
}

/** A directory the inspection left out because it has none of these files. */
const NO_PROJECT_FILES: ProjectFiles = {
  lockfiles: [],
  lockfileDetails: {},
  nodeVersionFiles: {},
  hasYarnrcYml: false,
  hasPnpmWorkspace: false,
  hasLernaJson: false,
};

/**
 * The project a package belongs to. Usually that is the repository root, but a repository
 * with several languages often keeps its JavaScript in a folder of its own (`js/`), with the
 * workspace, the lockfile and the package manager there. The nearest such folder above the
 * package wins, as it does for the package managers themselves.
 */
function findProject(inspection: RepoInspection, pkg: PackageInfo): Project {
  const byDir = new Map(inspection.packages.map((entry) => [entry.dir, entry]));
  const top = byDir.get(".");
  const parts = pkg.dir === "." ? [] : pkg.dir.split("/");
  for (let depth = parts.length; depth > 0; depth--) {
    const dir = parts.slice(0, depth).join("/");
    const root = byDir.get(dir);
    if (!root) {
      continue;
    }
    const files = root.project ?? NO_PROJECT_FILES;
    const isWorkspace = root.hasWorkspaces || files.hasPnpmWorkspace || files.hasLernaJson;
    // Without a lockfile it can also be a leftover of a repository that installs at the root.
    if (isWorkspace && (files.lockfiles.length > 0 || !top)) {
      return { dir, root, files };
    }
  }
  const nothingAtTheRoot =
    !top &&
    inspection.lockfiles.length === 0 &&
    !inspection.hasPnpmWorkspace &&
    !inspection.hasLernaJson;
  if (nothingAtTheRoot && pkg.project) {
    return { dir: pkg.dir, root: pkg, files: pkg.project };
  }
  return { dir: ".", root: top, files: inspection };
}

/** Node version files by their path in the repository, the way a workflow names them. */
function nodeVersionFilesByPath(inspection: RepoInspection): Record<string, string> {
  const files = { ...inspection.nodeVersionFiles };
  for (const { dir, project } of inspection.packages) {
    for (const [name, contents] of Object.entries(project?.nodeVersionFiles ?? {})) {
      files[`${dir}/${name}`] = contents;
    }
  }
  return files;
}

const NODE_CODENAMES: Record<string, number> = {
  fermium: 14,
  gallium: 16,
  hydrogen: 18,
  iron: 20,
  jod: 22,
  krypton: 24,
};

/** "22", "v22.14.0", "22.x", "lts/jod", ">=20.0.0 || ^22" → a major, or undefined. */
export function parseNodeMajor(text: string): number | undefined {
  const value = text.trim().toLowerCase();
  const codename = /^lts\/([a-z]+)$/.exec(value)?.[1];
  if (codename) {
    return NODE_CODENAMES[codename];
  }
  // Ranges: take the lowest major mentioned, which is what the build must support.
  const majors = [...value.matchAll(/(?:^|[^0-9.])v?(\d{1,2})(?:\.(?:\d+|x|\*))?/g)]
    .map((match) => Number(match[1]))
    .filter((major) => major >= 10 && major <= 40);
  return majors.length > 0 ? Math.min(...majors) : undefined;
}

function resolveNodeSpec(
  raw: string,
  label: string,
  includeRawInSource = false,
): { major: number; source: string } | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^(lts\/\*|latest|current|node)$/i.test(trimmed)) {
    return {
      major: 24,
      source: `${label} "${trimmed}" (assumed 24; use --node to override)`,
    };
  }
  const major = parseNodeMajor(trimmed);
  if (major === undefined) {
    return undefined;
  }
  return {
    major,
    source: includeRawInSource ? `${label} "${trimmed}"` : label,
  };
}

function nodeFromWorkflow(
  workflow: string,
  files: Record<string, string>,
): { major: number; source: string } | undefined {
  const file = /node-version-file:\s*['"]?([^'"\s]+)/.exec(workflow)?.[1];
  if (file) {
    const name = file.replace(/^\.\//, "");
    const contents = files[name];
    const resolved = contents
      ? resolveNodeSpec(contents, `workflow node-version-file ${name}`)
      : undefined;
    if (resolved) {
      return resolved;
    }
  }
  const raw = /node-version:\s*['"]?([^'"\n]+)/.exec(workflow)?.[1]?.trim();
  if (!raw || raw.includes("${{")) {
    return undefined;
  }
  return resolveNodeSpec(raw, "workflow node-version", true);
}

function chooseNode(
  inspection: RepoInspection,
  pkg: PackageInfo,
  project: Project,
  overrides: PlanOverrides,
  warnings: string[],
  policy?: PolicyUse | undefined,
): { major: number; source: string } {
  const { root } = project;
  const versionFiles = nodeVersionFilesByPath(inspection);
  const fromPolicy = policy?.policy.build.node;
  if (overrides.nodeMajor !== undefined) {
    if (fromPolicy !== undefined) {
      policy?.overridden.push("build.node");
    }
    return { major: overrides.nodeMajor, source: "--node option" };
  }
  if (policy && fromPolicy !== undefined) {
    policy.used.push("build.node");
    return { major: fromPolicy, source: `${policy.file} in the source` };
  }
  if (inspection.workflow) {
    const fromWorkflow = nodeFromWorkflow(inspection.workflow, versionFiles);
    if (fromWorkflow) {
      return fromWorkflow;
    }
  }
  const unreadable: Array<{ name: string; value: string }> = [];
  const finish = (chosen: { major: number; source: string }) => {
    for (const file of unreadable) {
      warnings.push(
        `${file.name} "${file.value}" not understood; using Node ${chosen.major} (${chosen.source})`,
      );
    }
    return chosen;
  };
  // The project's own files first, then those of the repository root.
  for (const prefix of project.dir === "." ? [""] : [`${project.dir}/`, ""]) {
    for (const name of [`${prefix}.nvmrc`, `${prefix}.node-version`]) {
      const contents = versionFiles[name];
      if (contents === undefined) {
        continue;
      }
      const resolved = resolveNodeSpec(contents, name);
      if (resolved) {
        return finish(resolved);
      }
      unreadable.push({ name, value: (contents.trim().split(/\r?\n/)[0] ?? "").slice(0, 40) });
    }
    const tool = versionFiles[`${prefix}.tool-versions`];
    const toolLine = tool ? /^node(?:js)?\s+(\S+)/m.exec(tool)?.[1] : undefined;
    const toolMajor = toolLine ? parseNodeMajor(toolLine) : undefined;
    if (toolMajor !== undefined) {
      return finish({ major: toolMajor, source: `${prefix}.tool-versions` });
    }
  }
  for (const [info, label] of [
    [pkg, "volta.node"],
    [root, "root volta.node"],
  ] as const) {
    const pinned = info?.volta?.node;
    const major = pinned ? parseNodeMajor(pinned) : undefined;
    if (major !== undefined) {
      return finish({ major, source: `${label} "${pinned}"` });
    }
  }
  for (const [info, label] of [
    [pkg, "engines.node"],
    [root, "root engines.node"],
  ] as const) {
    const range = info?.engines?.node;
    const major = range ? parseNodeMajor(range) : undefined;
    if (major !== undefined) {
      return finish({ major, source: `${label} "${range}"` });
    }
  }
  return finish({ major: DEFAULT_NODE_MAJOR, source: "default" });
}

/** A real exact version per manager, used only in the "needs an exact version" message. */
const EXACT_VERSION_EXAMPLE = {
  npm: "npm@10.9.2",
  pnpm: "pnpm@10.9.0",
  yarn: "yarn@4.6.0",
} as const;

function parsePackageManagerField(field: string): PackageManager | undefined {
  const match = /^(npm|pnpm|yarn)@(\d+)(?:\.[^+\s]*)?(?:\+.*)?$/.exec(field.trim());
  if (!match) {
    return undefined;
  }
  const [, name, major] = match;
  const spec = field.trim().split("+")[0] ?? field.trim();
  if (name === "yarn") {
    return {
      name: Number(major) >= 2 ? "yarn-berry" : "yarn-classic",
      spec,
      source: "packageManager field",
    };
  }
  return { name: name === "pnpm" ? "pnpm" : "npm", spec, source: "packageManager field" };
}

function chooseManager(
  { dir, root, files }: Project,
  pkg: PackageInfo,
  warnings: string[],
): PackageManager | { unsupported: string } {
  for (const field of [pkg.packageManager, root?.packageManager]) {
    if (field) {
      const parsed = parsePackageManagerField(field);
      if (parsed) {
        return parsed;
      }
      // A known manager with a non-exact version gets a specific message.
      const knownManager = /^(npm|pnpm|yarn)@/.exec(field.trim())?.[1] as
        | keyof typeof EXACT_VERSION_EXAMPLE
        | undefined;
      if (knownManager) {
        return {
          unsupported: `package manager "${field}" must name an exact version such as ${EXACT_VERSION_EXAMPLE[knownManager]}`,
        };
      }
      // Guessing another tool here fails later in confusing ways (zod uses "nub"); say so.
      return {
        unsupported: `package manager "${field}" is not supported (only npm, pnpm and yarn are)`,
      };
    }
  }
  const lock = new Set(files.lockfiles);
  const at = dir === "." ? "" : `${dir}/`;
  if (lock.has("bun.lock") || lock.has("bun.lockb")) {
    return { unsupported: "bun lockfiles are not supported yet" };
  }
  if (lock.has("pnpm-lock.yaml")) {
    const version = files.lockfileDetails.pnpm;
    const spec =
      version === "5.3"
        ? "pnpm@6"
        : version === "5.4"
          ? "pnpm@7"
          : version === "6.0"
            ? "pnpm@8"
            : "pnpm@10";
    return {
      name: "pnpm",
      spec,
      source: `${at}pnpm-lock.yaml (lockfileVersion ${version ?? "?"})`,
    };
  }
  if (lock.has("yarn.lock")) {
    const berry = files.lockfileDetails.yarnBerry || files.hasYarnrcYml;
    return berry
      ? { name: "yarn-berry", spec: "yarn@4", source: `${at}yarn.lock (Berry format)` }
      : { name: "yarn-classic", spec: "yarn@1", source: `${at}yarn.lock (classic format)` };
  }
  if (lock.has("package-lock.json") || lock.has("npm-shrinkwrap.json")) {
    return { name: "npm", spec: undefined, source: `${at}package-lock.json` };
  }
  warnings.push("no lockfile found: dependency versions are not pinned, so the rebuild may drift");
  return { name: "npm", spec: undefined, source: "default (no lockfile)" };
}

function managerArgv(manager: PackageManager, ...args: string[]): string[] {
  const binary = manager.name === "npm" ? "npm" : "yarn";
  const tool = manager.name === "pnpm" ? "pnpm" : binary;
  return manager.spec ? ["corepack", manager.spec, ...args] : [tool, ...args];
}

/** The name without its scope. */
function baseName(name: string): string {
  return name.slice(name.indexOf("/") + 1);
}

/**
 * Packages of the source that differ from the release only in the scope: the usual rename.
 * Only a hint for the user. Taking one of them without being told would let a release borrow
 * the source of another package.
 */
function renameHint(packages: PackageInfo[], name: string): string {
  const similar = packages.filter(
    (pkg) =>
      pkg.name !== undefined && isPackageName(pkg.name) && baseName(pkg.name) === baseName(name),
  );
  const names = [...new Set(similar.map((pkg) => pkg.name))].sort().slice(0, 3);
  return names.length === 0
    ? ""
    : `; the source has ${names.join(", ")}: if the release is that package under a new name, say so with --source-package`;
}

/** Decides exactly what the container will run. Pure: same inspection, same plan. */
export function planBuild(input: PlanInput): PlanResult {
  const { inspection, target } = input;
  const overrides = input.overrides ?? {};
  if (overrides.image !== undefined) validateImageReference(overrides.image);
  const warnings: string[] = [];

  const sourceName = overrides.sourcePackage ?? target.name;
  const candidates = inspection.packages.filter((pkg) => pkg.name === sourceName);
  if (candidates.length === 0) {
    return {
      ok: false,
      reason: `package ${sourceName} was not found in the repository at this commit${overrides.sourcePackage ? "" : renameHint(inspection.packages, target.name)}`,
    };
  }
  const pkg =
    candidates.find((candidate) => candidate.version === target.version) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  if (!pkg) {
    const dirs = candidates.map((candidate) => candidate.dir).join(", ");
    return {
      ok: false,
      reason: `several package.json files are named ${sourceName} (${dirs}) and none has version ${target.version}`,
    };
  }
  // A directory made by the build has a package.json of its own, which is the one published.
  if (pkg.private && overrides.packDir === undefined) {
    return { ok: false, reason: `${sourceName} at ${pkg.dir} is marked private` };
  }
  if (pkg.version !== target.version) {
    warnings.push(
      `repository has version ${pkg.version ?? "(none)"} at this commit, the release is ${target.version}`,
    );
  }

  if (sourceName !== target.name) {
    warnings.push(
      `the source names the package ${sourceName}; it was rebuilt as ${target.name} because --source-package says so`,
    );
  }

  const project = findProject(inspection, pkg);
  const { root, files } = project;
  const manager = chooseManager(project, pkg, warnings);
  if ("unsupported" in manager) {
    return { ok: false, reason: manager.unsupported };
  }
  if (inspection.hasSubmodules) {
    warnings.push("repository uses git submodules; they are cloned at their recorded commits");
  }

  const policy = policyFor(inspection, pkg, input.usePolicy !== false);
  const node = chooseNode(inspection, pkg, project, overrides, warnings, policy);
  const image = overrides.image ?? `node:${node.major}-bookworm`;
  const installDir = root ? project.dir : pkg.dir;
  const rootDir = installDir === "." ? REPO_DIR : `${REPO_DIR}/${installDir}`;
  const pkgDir = pkg.dir === "." ? REPO_DIR : `${REPO_DIR}/${pkg.dir}`;
  const isWorkspace =
    Boolean(root?.hasWorkspaces || files.hasPnpmWorkspace || files.hasLernaJson) &&
    pkg.dir !== project.dir;
  const rootLabel = project.dir === "." ? "the root" : project.dir;

  let install: Command | undefined;
  let rebuildDeps: Command | undefined;
  let pack: Command;
  switch (manager.name) {
    case "pnpm":
      install = {
        argv: managerArgv(manager, "install", "--frozen-lockfile", "--ignore-scripts"),
        cwd: rootDir,
      };
      rebuildDeps = { argv: managerArgv(manager, "-r", "rebuild"), cwd: rootDir };
      pack = { argv: managerArgv(manager, "pack", "--pack-destination", OUT_DIR), cwd: pkgDir };
      break;
    case "yarn-berry":
      install = {
        argv: managerArgv(manager, "install", "--immutable", "--mode=skip-build"),
        cwd: rootDir,
      };
      rebuildDeps = { argv: managerArgv(manager, "rebuild"), cwd: rootDir };
      pack = { argv: managerArgv(manager, "pack", "--out", `${OUT_DIR}/package.tgz`), cwd: pkgDir };
      break;
    case "yarn-classic":
      install = {
        argv: managerArgv(manager, "install", "--frozen-lockfile", "--ignore-scripts"),
        cwd: rootDir,
      };
      rebuildDeps = undefined;
      pack = {
        argv: managerArgv(manager, "pack", "--filename", `${OUT_DIR}/package.tgz`),
        cwd: pkgDir,
      };
      break;
    default: {
      const hasLock = files.lockfiles.some(
        (name) => name === "package-lock.json" || name === "npm-shrinkwrap.json",
      );
      install = {
        argv: managerArgv(manager, hasLock ? "ci" : "install", "--ignore-scripts"),
        cwd: rootDir,
      };
      rebuildDeps = { argv: managerArgv(manager, "rebuild"), cwd: rootDir };
      pack = { argv: managerArgv(manager, "pack", "--pack-destination", OUT_DIR), cwd: pkgDir };
    }
  }

  // Lerna repos without npm workspaces (actions/toolkit) install each package on its own.
  let installExtra: Command | undefined;
  if (manager.name === "npm" && isWorkspace && !root?.hasWorkspaces && pkgDir !== rootDir) {
    const hasPackageLock = (pkg.lockfiles ?? []).some(
      (name) => name === "package-lock.json" || name === "npm-shrinkwrap.json",
    );
    installExtra = {
      argv: managerArgv(manager, hasPackageLock ? "ci" : "install", "--ignore-scripts"),
      cwd: pkgDir,
    };
  }

  let build: Command | undefined;
  let buildSource: string;
  const commandFromPolicy = policy?.policy.build.command;
  if (overrides.buildCommand) {
    if (commandFromPolicy !== undefined) {
      policy?.overridden.push("build.command");
    }
    // Not a login shell: Debian's /etc/profile sets PATH anew, and "yarn" or "pnpm" in the
    // command would then not be the project's own but the image's Yarn 1, or missing.
    build = { argv: ["bash", "-c", overrides.buildCommand], cwd: pkgDir };
    buildSource = "--build-command option";
  } else if (policy && commandFromPolicy !== undefined) {
    // The same shell and directory as --build-command. The commit could already run anything
    // in this stage through its own build script, so the file adds nothing to what it can do.
    policy.used.push("build.command");
    build = { argv: ["bash", "-c", commandFromPolicy], cwd: pkgDir };
    buildSource = `${policy.file} in the source`;
  } else if (pkg.scripts?.build) {
    switch (manager.name) {
      case "pnpm":
        // --filter selects workspace projects; the workspace root itself is not one.
        build = isWorkspace
          ? {
              argv: managerArgv(manager, "--filter", `${sourceName}...`, "run", "build"),
              cwd: rootDir,
            }
          : { argv: managerArgv(manager, "run", "build"), cwd: pkgDir };
        break;
      case "yarn-berry":
        build = isWorkspace
          ? {
              argv: managerArgv(
                manager,
                "workspaces",
                "foreach",
                "-Rt",
                "--from",
                sourceName,
                "run",
                "build",
              ),
              cwd: rootDir,
            }
          : { argv: managerArgv(manager, "run", "build"), cwd: pkgDir };
        break;
      default:
        build =
          isWorkspace && root?.scripts?.build
            ? { argv: managerArgv(manager, "run", "build"), cwd: rootDir }
            : { argv: managerArgv(manager, "run", "build"), cwd: pkgDir };
    }
    buildSource = `"build" script of ${pkg.dir === "." ? "the package" : pkg.dir}${build.cwd === rootDir && pkgDir !== rootDir ? ` (run from ${rootLabel})` : ""}`;
  } else if (isWorkspace && root?.scripts?.build) {
    // "lerna run tsc" at the root names the per-package script; run just ours.
    const lernaScript = /^lerna run (\S+)/.exec(root.scripts.build)?.[1];
    if (lernaScript && pkg.scripts?.[lernaScript]) {
      build = { argv: managerArgv(manager, "run", lernaScript), cwd: pkgDir };
      buildSource = `"${lernaScript}" script of ${pkg.dir} (named by the root lerna build)`;
    } else {
      build = { argv: managerArgv(manager, "run", "build"), cwd: rootDir };
      buildSource =
        project.dir === "." ? 'root "build" script' : `"build" script of ${project.dir}`;
    }
  } else {
    build = undefined;
    buildSource = "no build script; packing the checkout as is";
  }

  // `npm pack` only needs node_modules when a script runs at pack time. Skipping the install
  // turns minutes into seconds for plain-JavaScript packages. pnpm and Yarn always install:
  // that stage is where Corepack downloads them for the offline build.
  let installSkipped: string | undefined;
  const packTimeScript = PACK_TIME_SCRIPTS.find((name) => pkg.scripts?.[name] !== undefined);
  if (manager.name === "npm" && !build && !pkg.publishConfig?.directory && !packTimeScript) {
    install = undefined;
    rebuildDeps = undefined;
    installSkipped = "no build step and no pack-time scripts, so npm pack needs no node_modules";
  }

  const publishDirectory = pkg.publishConfig?.directory;
  let packDir = pkgDir;
  if (overrides.packDir !== undefined) {
    packDir = `${REPO_DIR}/${overrides.packDir}`;
    warnings.push(`packed ${overrides.packDir} instead of ${pkg.dir} because --pack-dir says so`);
    // Yarn Berry packs only the workspaces it knows; such a directory is published with npm.
    pack =
      manager.name === "yarn-berry"
        ? { argv: ["npm", "pack", "--pack-destination", OUT_DIR], cwd: packDir }
        : { ...pack, cwd: packDir };
  } else if (typeof publishDirectory === "string" && publishDirectory !== "") {
    if (publishDirectory.startsWith("/") || publishDirectory.split("/").includes("..")) {
      return {
        ok: false,
        reason: `publishConfig.directory "${publishDirectory}" escapes the package`,
      };
    }
    packDir = `${pkgDir}/${publishDirectory}`;
    pack = { ...pack, cwd: packDir };
  }

  const setVersion = pkg.version === target.version ? undefined : target.version;
  const packedManifest = {
    ...(sourceName !== target.name ? { name: target.name } : {}),
    ...(overrides.packDir !== undefined && setVersion ? { version: setVersion } : {}),
  };

  return {
    ok: true,
    plan: {
      packageDir: pkg.dir,
      packageName: target.name,
      ...(sourceName !== target.name ? { sourceName } : {}),
      packageVersion: pkg.version,
      manager,
      nodeMajor: node.major,
      nodeSource: node.source,
      image,
      install,
      installSkipped,
      installExtra,
      setVersion,
      ...(overrides.packDir !== undefined ? { setVersionDir: pkgDir } : {}),
      ...(Object.keys(packedManifest).length > 0 ? { packedManifest } : {}),
      rebuildDeps,
      build,
      buildSource,
      pack,
      packDir,
      warnings,
      policy,
    },
  };
}
