import path from "node:path";
import { compareTarballs, type DiffResult } from "../diff/compare.js";
import { readTarball, type TarballContents } from "../diff/tarball.js";
import { ToolError } from "../errors.js";
import { fetchLocal } from "../fetch/local.js";
import { fetchPreviousRelease } from "../fetch/previous.js";
import { fetchPublished } from "../fetch/published.js";
import { fetchStaged } from "../fetch/staged.js";
import type { ReleaseArtifact } from "../fetch/types.js";
import { fetchRegistryKeys } from "../provenance/keys.js";
import { findRekorProvenance } from "../provenance/rekor.js";
import type { ProvenanceResult } from "../provenance/types.js";
import { verifyProvenance } from "../provenance/verify.js";
import type { SourceHistory } from "../rebuild/history.js";
import {
  type RebuildResult,
  rebuildPackage,
  type StageLog,
  type StageTimeouts,
} from "../rebuild/run.js";
import { type SourceRef, sourceFromProvenance, validateSource } from "../rebuild/source.js";
import { parseSpec } from "../registry/spec.js";
import { provenanceChanged } from "../rules/continuity.js";
import { parseExpectedRef, parseExpectedWorkflow } from "../rules/expectations.js";
import { normalizeGithubRepository } from "../rules/repository.js";
import type { PreviousRelease } from "../rules/types.js";
import { buildVerdict, type Verdict } from "../verdict/verdict.js";
import { orAborted } from "./interrupt.js";

export interface CheckOptions {
  /**
   * `<name>@<version>` of a published version. With `stageId` or `tarballPath`, a cross-check
   * of what was fetched or read.
   */
  spec?: string | undefined;
  /** Stage id (UUID) of a staged, not yet approved version. Needs a registry token. */
  stageId?: string | undefined;
  /**
   * A tarball file on disk to check instead of a registry version, for example before it is
   * published. No registry and no transparency log is asked; `repository` and `commit` name
   * the source. `registry` and `token` are not used.
   */
  tarballPath?: string | undefined;
  registry?: string | undefined;
  token?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  npmrcPaths?: string[] | undefined;
  /** Expected repository; also the rebuild source together with `commit` when provenance is missing. */
  repository?: string | undefined;
  commit?: string | undefined;
  /**
   * Workflow file the release must have been built by, e.g. `.github/workflows/release.yml`.
   * Compared with the certificate; another workflow is a critical finding.
   */
  workflow?: string | undefined;
  /**
   * Ref the release must have been built from, or a pattern for it, e.g. `refs/heads/main` or
   * `refs/tags/v*`. Compared with the certificate; another ref is a high finding.
   */
  ref?: string | undefined;
  image?: string | undefined;
  nodeMajor?: number | undefined;
  buildCommand?: string | undefined;
  /** The package's name in the source, when it is published under another one. */
  sourcePackage?: string | undefined;
  /** Directory to pack, relative to the repository root, such as one the build creates. */
  packDir?: string | undefined;
  /**
   * Use `releaseproof.json` from the source commit: its build settings, the repository it
   * names, and the differences it acknowledges. Defaults to true; false is `--no-policy`.
   */
  policy?: boolean | undefined;
  /** Use the cached Sigstore trust root without refreshing it. */
  offline?: boolean | undefined;
  /**
   * Look a staged version's provenance up in the Rekor transparency log by the tarball's
   * SHA-512 (sent to Rekor). Needs `repository`. Defaults to true.
   */
  rekor?: boolean | undefined;
  /**
   * Compare the provenance with that of the release before this one: two small requests to the
   * same registry. Defaults to true; false is `--no-previous`. Never done for a tarball on disk.
   */
  previous?: boolean | undefined;
  tufCachePath?: string | undefined;
  keepVolume?: boolean | undefined;
  /**
   * False skips the rebuild and the comparison (`--no-rebuild`): provenance and the rules that
   * need no rebuild are still checked, Docker is never started, and the verdict is always
   * could-not-verify. Defaults to true.
   */
  rebuild?: boolean | undefined;
  toolVersion?: string | undefined;
  timeouts?: Partial<StageTimeouts> | undefined;
  memory?: string | undefined;
  log?: ((line: string) => void) | undefined;
  /**
   * Stops the check: the rebuild's container and volume are removed, then `runCheck` rejects
   * with `AbortedError`. There is no report and no verdict then.
   */
  signal?: AbortSignal | undefined;
}

/** The core functions the check calls, injectable for tests. */
export interface CheckDeps {
  fetchPublished: typeof fetchPublished;
  fetchStaged: typeof fetchStaged;
  fetchLocal: typeof fetchLocal;
  fetchPreviousRelease: typeof fetchPreviousRelease;
  fetchRegistryKeys: typeof fetchRegistryKeys;
  verifyProvenance: typeof verifyProvenance;
  findRekorProvenance: typeof findRekorProvenance;
  rebuildPackage: typeof rebuildPackage;
}

const defaultDeps: CheckDeps = {
  fetchPublished,
  fetchStaged,
  fetchLocal,
  fetchPreviousRelease,
  fetchRegistryKeys,
  verifyProvenance,
  findRekorProvenance,
  rebuildPackage,
};

/**
 * The same functions, but none is waited for after `signal` aborts. The rebuild is left as it
 * is: it takes the signal itself, because it has a container and a volume to remove first.
 */
function stoppable(deps: CheckDeps, signal: AbortSignal | undefined): CheckDeps {
  if (!signal) {
    return deps;
  }
  return {
    fetchPublished: (...args) => orAborted(deps.fetchPublished(...args), signal),
    fetchStaged: (...args) => orAborted(deps.fetchStaged(...args), signal),
    fetchLocal: (...args) => orAborted(deps.fetchLocal(...args), signal),
    fetchPreviousRelease: (...args) => orAborted(deps.fetchPreviousRelease(...args), signal),
    fetchRegistryKeys: (...args) => orAborted(deps.fetchRegistryKeys(...args), signal),
    verifyProvenance: (...args) => orAborted(deps.verifyProvenance(...args), signal),
    findRekorProvenance: (...args) => orAborted(deps.findRekorProvenance(...args), signal),
    rebuildPackage: deps.rebuildPackage,
  };
}

export interface RebuildReport {
  /** "skipped" when the caller asked for no rebuild; then there are no stages and no plan. */
  status: "ok" | "failed" | "skipped";
  failure?: string | undefined;
  image?: string | undefined;
  imageDigest?: string | undefined;
  toolVersion?: string | undefined;
  /** Where the source commit is in the repository. Absent when no commit was cloned. */
  history?: SourceHistory | undefined;
  plan?:
    | {
        packageDir: string;
        manager: string;
        nodeMajor: number;
        nodeSource: string;
        buildSource: string;
        warnings: string[];
      }
    | undefined;
  stages: StageLog[];
  durationMs: number;
  volume?: string | undefined;
}

export interface DiffReport {
  matches: boolean;
  identical: number;
  changed: Array<{ path: string; kind: string }>;
  onlyInRelease: Array<{ path: string; size: number }>;
  onlyInRebuild: Array<{ path: string; size: number }>;
  permissionDifferences: number;
  problems: { release: string[]; rebuild: string[] };
}

/** The source commit's policy file and what the check took from it. */
export interface PolicyReport {
  /** Path of the file in the source commit. */
  file: string;
  /** False with `--no-policy`: the file was found and nothing in it was used. */
  applied: boolean;
  /** Settings taken from the file: "repository", "build.command", "build.node", "acknowledge". */
  used: string[];
  /** Settings the file has that an option replaced. */
  overridden: string[];
  /** Findings the file acknowledged. */
  acknowledged: number;
  /** `policy-problem` findings about the file. */
  problems: number;
}

const POLICY_SETTINGS = ["repository", "build.command", "build.node", "acknowledge"];

function inSettingsOrder(settings: string[]): string[] {
  return POLICY_SETTINGS.filter((setting) => settings.includes(setting));
}

/** Schema version of the JSON report; bumped only when its shape changes incompatibly. */
export const REPORT_VERSION = 1;

/** Everything the CLI and the Action print. No tarball bytes, nothing secret. */
export interface CheckReport {
  reportVersion: number;
  releaseproof?: string | undefined;
  package: {
    name: string;
    version: string;
    origin: "published" | "staged" | "local";
    /** Registry the tarball came from. Absent for a local tarball. */
    registry?: string | undefined;
    /** Base name of the tarball file that was read. Only for a local tarball. */
    file?: string | undefined;
    sha256: string;
    sha512: string;
    files: number;
  };
  provenance: ProvenanceResult;
  /** The release before this one. Absent when it was not looked at. */
  previous?: PreviousRelease | undefined;
  source: SourceRef | undefined;
  rebuild: RebuildReport | undefined;
  /** Undefined when the source commit has no policy file, or no commit was inspected. */
  policy?: PolicyReport | undefined;
  diff: DiffReport | undefined;
  verdict: Verdict;
  durationMs: number;
}

function rebuildReport(
  rebuild: RebuildResult,
  durationMs: number,
  keepVolume?: boolean,
): RebuildReport {
  return {
    status: rebuild.status,
    failure: rebuild.failure,
    image: rebuild.image,
    imageDigest: rebuild.imageDigest,
    toolVersion: rebuild.toolVersion,
    ...(rebuild.history ? { history: rebuild.history } : {}),
    plan: rebuild.plan
      ? {
          packageDir: rebuild.plan.packageDir,
          manager: rebuild.plan.manager.spec ?? rebuild.plan.manager.name,
          nodeMajor: rebuild.plan.nodeMajor,
          nodeSource: rebuild.plan.nodeSource,
          buildSource: rebuild.plan.buildSource,
          warnings: rebuild.plan.warnings,
        }
      : undefined,
    stages: rebuild.stages,
    durationMs,
    ...(keepVolume ? { volume: rebuild.volume } : {}),
  };
}

function diffReport(diff: DiffResult): DiffReport {
  return {
    matches: diff.matches,
    identical: diff.identical.length,
    changed: diff.changed.map((change) => ({ path: change.path, kind: change.kind })),
    onlyInRelease: diff.onlyInRelease.map((entry) => ({ path: entry.path, size: entry.size })),
    onlyInRebuild: diff.onlyInRebuild.map((entry) => ({ path: entry.path, size: entry.size })),
    permissionDifferences: diff.info.length,
    problems: diff.problems,
  };
}

const HEX_COMMIT_RE = /^[0-9a-f]{40}$/i;

/**
 * Decides where to rebuild from: certified provenance first, else the commit the user named
 * together with its repository. `repository` on its own is only an expectation.
 */
export function chooseSource(
  provenance: ProvenanceResult,
  options: CheckOptions,
  log?: ((line: string) => void) | undefined,
): SourceRef | undefined {
  const certified = sourceFromProvenance(provenance);
  if (certified) {
    const rawCommit = options.commit?.trim();
    if (rawCommit) {
      if (!HEX_COMMIT_RE.test(rawCommit)) {
        log?.(`provenance certifies ${certified.commit.slice(0, 7)}; --commit is not used`);
      } else if (rawCommit.toLowerCase() !== certified.commit.toLowerCase()) {
        log?.(
          `provenance certifies ${certified.commit.slice(0, 7)}; --commit ${rawCommit.toLowerCase().slice(0, 7)} is not used`,
        );
      }
    }
    return certified;
  }
  if (options.commit) {
    if (!options.repository) {
      throw new ToolError("--commit needs --repo to say which repository to rebuild from");
    }
    return validateSource({
      repository: options.repository,
      commit: options.commit,
      verified: false,
    });
  }
  return undefined;
}

/**
 * npm hides a staged version's attestations until approval but has already written the
 * provenance to Rekor. Looks it up there; anything short of a verified entry from the
 * expected repository leaves the result as it was, with a note saying why. `searched` is true
 * when the log answered, so that "nothing there" can be told from "nobody looked".
 */
async function provenanceFromRekor(
  artifact: ReleaseArtifact,
  provenance: ProvenanceResult,
  options: CheckOptions,
  deps: CheckDeps,
  log: (line: string) => void,
): Promise<{ provenance: ProvenanceResult; searched: boolean }> {
  const withNotes = (notes: string[], searched = false) => ({
    provenance: { ...provenance, warnings: [...provenance.warnings, ...notes] },
    searched,
  });
  if (!options.repository) {
    return withNotes([
      "pass --repo to look up the staged version's provenance in the Rekor transparency log",
    ]);
  }
  log("looking up the provenance in the Rekor transparency log");
  try {
    const found = await deps.findRekorProvenance(
      { purl: artifact.purl, sha512Hex: artifact.digests.sha512Hex },
      {
        expectedRepository: options.repository,
        offline: options.offline,
        tufCachePath: options.tufCachePath,
        onProgress: log,
      },
    );
    return found.provenance
      ? { provenance: found.provenance, searched: true }
      : withNotes(found.notes, true);
  } catch (error) {
    if (!(error instanceof ToolError)) {
      throw error;
    }
    return withNotes([`Rekor lookup failed: ${error.message}`]);
  }
}

/**
 * The release before this one and what its verified provenance says. It can only add findings,
 * so a problem on the way is reported as `unavailable` instead of stopping the check.
 *
 * The first look goes by version number, which needs one small request. When something is
 * different from a release that was found that way, a second look makes sure that it really
 * was published earlier: `express@4.22.3` is newer than `express@5.0.0`.
 */
async function previousRelease(
  artifact: ReleaseArtifact,
  provenance: ProvenanceResult,
  registryOptions: Parameters<typeof fetchPreviousRelease>[1],
  verifyOptions: Parameters<typeof verifyProvenance>[1],
  deps: CheckDeps,
): Promise<PreviousRelease> {
  const first = await lookUpPrevious(artifact, registryOptions, verifyOptions, deps);
  if (artifact.origin.kind !== "published" || !provenanceChanged(first, provenance)) {
    return first;
  }
  const second = await lookUpPrevious(
    artifact,
    { ...registryOptions, byPublishTime: true },
    verifyOptions,
    deps,
  );
  // Without the publish times the difference stands: better a finding to explain than none.
  return second.status === "unavailable" ? first : second;
}

async function lookUpPrevious(
  artifact: ReleaseArtifact,
  registryOptions: Parameters<typeof fetchPreviousRelease>[1],
  verifyOptions: Parameters<typeof verifyProvenance>[1],
  deps: CheckDeps,
): Promise<PreviousRelease> {
  let version: string | undefined;
  try {
    const previous = await deps.fetchPreviousRelease(
      { name: artifact.name, version: artifact.version },
      registryOptions,
    );
    if (!previous) {
      return { status: "first-release" };
    }
    version = previous.version;
    const provenance = await deps.verifyProvenance(
      {
        purl: previous.purl,
        sha512Hex: previous.sha512Hex,
        attestations: previous.attestations,
      },
      verifyOptions,
    );
    return {
      status: "found",
      version,
      provenance: provenance.status,
      ...(provenance.status === "verified" && provenance.source
        ? { source: provenance.source }
        : {}),
      ...(provenance.problems.length > 0 ? { problem: provenance.problems.join("; ") } : {}),
    };
  } catch (error) {
    if (!(error instanceof ToolError)) {
      throw error;
    }
    return { status: "unavailable", ...(version ? { version } : {}), problem: error.message };
  }
}

/**
 * A tarball on disk has no attestations, and nothing is looked up for it: neither a registry
 * nor a transparency log hears about a file that may not be published yet. The source is
 * therefore never certified here; it can only be named with `repository` and `commit`.
 */
function localProvenance(): ProvenanceResult {
  return {
    status: "missing",
    problems: ["a local tarball has no provenance"],
    warnings: [],
    mismatches: [],
    publishAttestation: { status: "missing" },
  };
}

/**
 * The whole check: fetch, verify provenance, rebuild from the source, diff, decide.
 * Throws ToolError only for environment problems (registry unreachable, bad options,
 * Docker missing); everything about the package itself ends up in the verdict. Throws
 * AbortedError when `options.signal` aborts.
 *
 * With `rebuild: false` the rebuild and the diff are left out and nothing touches Docker.
 * Nothing was compared then, so that run can never end as a match.
 */
export async function runCheck(
  options: CheckOptions,
  baseDeps: CheckDeps = defaultDeps,
): Promise<CheckReport> {
  const deps = stoppable(baseDeps, options.signal);
  // An unreadable expectation would make provenanceRules compare the certified
  // repository against undefined and report a false provenance-repository-unexpected.
  if (
    options.repository !== undefined &&
    normalizeGithubRepository(options.repository) === undefined
  ) {
    throw new ToolError(
      `--repo must be a GitHub repository such as https://github.com/owner/repo or owner/repo, got "${options.repository}"`,
    );
  }
  // Usage errors: a value that could never equal a certified path or ref.
  const expectedWorkflow = parseExpectedWorkflow(options.workflow);
  const expectedRef = parseExpectedRef(options.ref);
  const started = Date.now();
  const log = options.log ?? (() => {});
  const registryOptions = {
    registry: options.registry,
    token: options.token,
    env: options.env,
    npmrcPaths: options.npmrcPaths,
    onProgress: log,
  };

  let artifact: ReleaseArtifact;
  if (options.tarballPath !== undefined) {
    if (options.stageId) {
      throw new ToolError(
        "--tarball and --stage cannot be combined: one check is about one tarball",
      );
    }
    const expected = options.spec ? parseSpec(options.spec) : undefined;
    const file = path.basename(options.tarballPath);
    log(`reading ${file}`);
    artifact = await deps.fetchLocal(options.tarballPath);
    if (expected && (expected.name !== artifact.name || expected.version !== artifact.version)) {
      throw new ToolError(
        `${file} is ${artifact.name}@${artifact.version}, not ${expected.name}@${expected.version}`,
      );
    }
  } else if (options.stageId) {
    const expected = options.spec ? parseSpec(options.spec) : undefined;
    log(`fetching staged version ${options.stageId}`);
    artifact = await deps.fetchStaged(options.stageId, registryOptions);
    if (expected) {
      if (expected.name !== artifact.name || expected.version !== artifact.version) {
        throw new ToolError(
          `Staged ${options.stageId} is ${artifact.name}@${artifact.version}, not ${expected.name}@${expected.version}`,
        );
      }
    }
  } else if (options.spec) {
    const parsed = parseSpec(options.spec);
    const normalizedSpec = `${parsed.name}@${parsed.version}`;
    log(`fetching ${normalizedSpec}`);
    artifact = await deps.fetchPublished(normalizedSpec, registryOptions);
  } else {
    throw new ToolError(
      "Give a package as <name>@<version>, --stage <id> for a staged version, or --tarball <file> for a tarball on disk",
    );
  }

  let provenance: ProvenanceResult;
  let provenanceHidden = false;
  let previous: PreviousRelease | undefined;
  if (artifact.origin.kind === "local") {
    provenance = localProvenance();
    log("provenance: missing (a local tarball has none)");
  } else {
    const registry = artifact.origin.registry;
    let registryKeys: Awaited<ReturnType<typeof fetchRegistryKeys>> = null;
    try {
      registryKeys = await deps.fetchRegistryKeys({ ...registryOptions, registry });
    } catch (error) {
      if (!(error instanceof ToolError)) {
        throw error;
      }
      log(`registry keys unavailable: ${error.message}`);
    }
    log("verifying provenance");
    const verifyOptions = {
      registryKeys,
      offline: options.offline,
      tufCachePath: options.tufCachePath,
    };
    provenance = await deps.verifyProvenance(
      {
        purl: artifact.purl,
        sha512Hex: artifact.digests.sha512Hex,
        attestations: artifact.attestations,
      },
      verifyOptions,
    );
    if (artifact.origin.kind === "staged" && provenance.status === "missing") {
      let searched = false;
      if (options.rekor !== false) {
        ({ provenance, searched } = await provenanceFromRekor(
          artifact,
          provenance,
          options,
          deps,
          log,
        ));
      }
      provenanceHidden = !searched;
    }
    log(
      `provenance: ${provenance.status}${provenance.attestationSource === "rekor" ? " (from Rekor)" : ""}`,
    );
    if (options.previous !== false) {
      log("comparing with the provenance of the previous release");
      previous = await previousRelease(
        artifact,
        provenance,
        { ...registryOptions, registry },
        verifyOptions,
        deps,
      );
    }
  }

  const source = chooseSource(provenance, options, log);
  const release = readTarball(artifact.tarball);

  let rebuild: RebuildResult | undefined;
  let rebuilt: TarballContents | undefined;
  let diff: DiffResult | undefined;
  let rebuildDurationMs = 0;
  const skipRebuild = options.rebuild === false;
  if (skipRebuild) {
    log("not rebuilding: --no-rebuild");
  } else if (source) {
    log(`rebuilding from ${source.repository}@${source.commit.slice(0, 7)}`);
    const rebuildStarted = Date.now();
    rebuild = await deps.rebuildPackage(
      source,
      { name: artifact.name, version: artifact.version },
      {
        overrides: {
          image: options.image,
          nodeMajor: options.nodeMajor,
          buildCommand: options.buildCommand,
          sourcePackage: options.sourcePackage,
          packDir: options.packDir,
        },
        usePolicy: options.policy,
        keepVolume: options.keepVolume,
        timeouts: options.timeouts,
        memory: options.memory,
        log,
        signal: options.signal,
      },
    );
    rebuildDurationMs = Date.now() - rebuildStarted;
    if (rebuild.status === "ok" && rebuild.tarball) {
      rebuilt = readTarball(rebuild.tarball);
      diff = compareTarballs(release, rebuilt);
      log(
        `compared: ${diff.identical.length} identical, ${diff.changed.length} changed, ${diff.onlyInRelease.length} only in release, ${diff.onlyInRebuild.length} only in rebuild`,
      );
    } else {
      log(`rebuild failed: ${rebuild.failure ?? "unknown"}`);
    }
  } else {
    log("no source to rebuild from");
  }

  // The policy comes from the commit that was planned for the rebuild, and from nowhere
  // else. Without a plan there is no policy, whatever the release itself contains.
  const planned = rebuild?.plan?.policy;
  const policyRepository =
    options.repository === undefined && planned?.applied ? planned.policy.repository : undefined;
  if (policyRepository !== undefined) {
    log(`expecting ${policyRepository}, as ${planned?.file} in the source says`);
  }
  const verdict = buildVerdict({
    artifact,
    provenance,
    provenanceHidden,
    previous,
    source,
    rebuild,
    release,
    rebuilt,
    diff,
    rebuildSkipped: skipRebuild,
    expectations: {
      repository: options.repository ?? policyRepository,
      ...(policyRepository !== undefined ? { repositoryFrom: "policy" as const } : {}),
      workflow: expectedWorkflow,
      ref: expectedRef,
    },
    policy: rebuild?.plan
      ? {
          file: planned?.file,
          applied: planned?.applied ?? options.policy !== false,
          certified: source?.verified === true,
          text: planned?.text,
          problems: planned?.problems ?? [],
          acknowledge: planned?.policy.acknowledge ?? [],
        }
      : undefined,
  });
  const policy: PolicyReport | undefined = planned
    ? {
        file: planned.file,
        applied: planned.applied,
        used: inSettingsOrder([
          ...planned.used,
          ...(policyRepository !== undefined ? ["repository"] : []),
          ...((verdict.acknowledged ?? 0) > 0 ? ["acknowledge"] : []),
        ]),
        overridden: inSettingsOrder([
          ...planned.overridden,
          ...(options.repository !== undefined && planned.policy.repository !== undefined
            ? ["repository"]
            : []),
        ]),
        acknowledged: verdict.acknowledged ?? 0,
        problems: verdict.findings.filter((finding) => finding.id === "policy-problem").length,
      }
    : undefined;

  return {
    reportVersion: REPORT_VERSION,
    ...(options.toolVersion ? { releaseproof: options.toolVersion } : {}),
    package: {
      name: artifact.name,
      version: artifact.version,
      origin: artifact.origin.kind,
      ...(artifact.origin.kind === "local"
        ? { file: artifact.origin.file }
        : { registry: artifact.origin.registry }),
      sha256: artifact.digests.sha256Hex,
      sha512: artifact.digests.sha512Hex,
      files: [...release.entries.values()].filter((entry) => entry.kind !== "directory").length,
    },
    provenance,
    ...(previous ? { previous } : {}),
    source,
    rebuild: skipRebuild
      ? { status: "skipped", stages: [], durationMs: 0 }
      : rebuild
        ? rebuildReport(rebuild, rebuildDurationMs, options.keepVolume)
        : undefined,
    policy,
    diff: diff ? diffReport(diff) : undefined,
    verdict,
    durationMs: Date.now() - started,
  };
}
