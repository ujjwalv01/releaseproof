import { readFileSync } from "node:fs";
import path from "node:path";
import {
  parseExpectedRef,
  parseExpectedWorkflow,
  parseMemoryLimit,
  parseNodeMajorOption,
  parsePackDirOption,
  parseSourcePackageOption,
  parseSpec,
  STAGE_ID_RE,
  ToolError,
  validateImageReference,
} from "@releaseproof/core";

export type FailOn = "non-zero" | "differs" | "never";

export interface ActionInputs {
  /** Undefined when a stage id or a tarball is given without a package spec to cross-check. */
  spec: string | undefined;
  stageId: string | undefined;
  /** Path of a tarball inside the workspace to check instead of a registry version. */
  tarballPath: string | undefined;
  rekor: boolean;
  /** False to leave the previous release out of the check. */
  comparePrevious: boolean;
  /** False to leave releaseproof.json in the source commit unused. */
  policy: boolean;
  /** False skips the rebuild: provenance and rules only, no Docker, never a match. */
  rebuild: boolean;
  repository: string | undefined;
  commit: string | undefined;
  /** Workflow file the release must have been built by. */
  workflow: string | undefined;
  /** Ref, or pattern for a ref, the release must have been built from. */
  ref: string | undefined;
  registry: string | undefined;
  nodeMajor: number | undefined;
  image: string | undefined;
  buildCommand: string | undefined;
  sourcePackage: string | undefined;
  packDir: string | undefined;
  memory: string | undefined;
  failOn: FailOn;
  createIssue: boolean;
  issueLabels: string[];
  reportPath: string;
  badgePath: string | undefined;
  /** Where to write the unsigned verification summary; undefined writes none. */
  vsaPath: string | undefined;
  token: string;
}

export interface ActionContext {
  eventName: string;
  /** `owner/repo` of the workflow run. */
  repository: string;
  serverUrl: string;
  sha: string;
  workspace: string;
}

export type GetInput = (name: string) => string;

const GITHUB_REPOSITORY_RE =
  /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9_.-]+$/;

/**
 * Events on which this action refuses to run. pull_request_target runs with the base
 * repository's secrets on a contributor-controlled pull request: it is the TanStack attack
 * vector, and a release check has no business there.
 */
export const FORBIDDEN_EVENTS = new Set(["pull_request_target"]);

function readWorkspaceManifest(workspace: string): {
  name?: string;
  version?: string;
  private?: boolean;
} {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(workspace, "package.json"), "utf8"));
    if (typeof parsed !== "object" || parsed === null) {
      return {};
    }
    const { name, version, private: isPrivate } = parsed as Record<string, unknown>;
    return {
      ...(typeof name === "string" ? { name } : {}),
      ...(typeof version === "string" ? { version } : {}),
      ...(typeof isPrivate === "boolean" ? { private: isPrivate } : {}),
    };
  } catch {
    return {};
  }
}

/** Parses and validates every input. Throws ToolError with a message a maintainer can act on. */
export function parseInputs(getInput: GetInput, context: ActionContext): ActionInputs {
  if (FORBIDDEN_EVENTS.has(context.eventName)) {
    throw new ToolError(
      `releaseproof refuses to run on ${context.eventName}: that event exposes repository secrets to contributor-controlled code. Run it on release, push, workflow_dispatch or workflow_run instead.`,
    );
  }
  const stageInput = getInput("stage").trim().toLowerCase();
  if (stageInput && !STAGE_ID_RE.test(stageInput)) {
    throw new ToolError(`Input "stage" must be a stage id (UUID), got "${stageInput}"`);
  }
  const rekorInput = getInput("rekor").trim().toLowerCase() || "true";
  if (!["true", "false"].includes(rekorInput)) {
    throw new ToolError(`Input "rekor" must be true or false, got "${rekorInput}"`);
  }
  const previousInput = getInput("compare-previous").trim().toLowerCase() || "true";
  if (!["true", "false"].includes(previousInput)) {
    throw new ToolError(`Input "compare-previous" must be true or false, got "${previousInput}"`);
  }
  const policyInput = getInput("policy").trim().toLowerCase() || "true";
  if (!["true", "false"].includes(policyInput)) {
    throw new ToolError(`Input "policy" must be true or false, got "${policyInput}"`);
  }
  const rebuildInput = getInput("rebuild").trim().toLowerCase() || "true";
  if (!["true", "false"].includes(rebuildInput)) {
    throw new ToolError(`Input "rebuild" must be true or false, got "${rebuildInput}"`);
  }
  if (rebuildInput === "false") {
    // An input that only configures the rebuild can do nothing here: a mistake, not a no-op.
    const given = ["node", "image", "build-command", "source-package", "pack-dir", "memory"].filter(
      (name) => getInput(name).trim() !== "",
    );
    if (given.length > 0) {
      throw new ToolError(
        `Input "rebuild" is false, so ${given.map((name) => `"${name}"`).join(", ")} must be empty: ${given.length === 1 ? "that input only configures" : "those inputs only configure"} the rebuild`,
      );
    }
  }
  const tarballInput = getInput("tarball").trim();
  if (tarballInput) {
    if (stageInput) {
      throw new ToolError(
        'Inputs "tarball" and "stage" cannot be combined: one check is about one tarball',
      );
    }
    if (path.isAbsolute(tarballInput) || tarballInput.split(/[\\/]/).includes("..")) {
      throw new ToolError(
        `Input "tarball" must be a relative path inside the workspace, got "${tarballInput}"`,
      );
    }
  }
  const packageInput = getInput("package").trim();
  const versionInput = getInput("version").trim();
  // A tarball names its own package and version, so the checkout's package.json is not
  // consulted: in a monorepo it would be the wrong package. Explicit inputs still cross-check.
  const manifest: ReturnType<typeof readWorkspaceManifest> = tarballInput
    ? {}
    : readWorkspaceManifest(context.workspace);
  if (tarballInput && Boolean(packageInput) !== Boolean(versionInput)) {
    throw new ToolError(
      'With "tarball", set both "package" and "version" to cross-check the file, or neither',
    );
  }
  if (
    manifest.private &&
    (!packageInput || !versionInput) &&
    (!stageInput || packageInput || versionInput)
  ) {
    throw new ToolError(
      'The root package.json is private (a monorepo?); set the "package" and "version" inputs to the package you publish',
    );
  }
  // A stage-only check does not need a spec. Never use a private root as its cross-check.
  const name = packageInput || (manifest.private ? undefined : manifest.name);
  const version = versionInput || (manifest.private ? undefined : manifest.version);
  let spec: string | undefined;
  if (name && version) {
    const parsed = parseSpec(`${name}@${version}`);
    spec = `${parsed.name}@${parsed.version}`;
  } else if (!stageInput && !tarballInput) {
    throw new ToolError(
      'Inputs "package" and "version" are required when the checkout has no package.json with a name and version',
    );
  }

  const repoInput = getInput("repo")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  if (repoInput && !GITHUB_REPOSITORY_RE.test(repoInput)) {
    throw new ToolError(
      `Input "repo" must look like https://github.com/<owner>/<repo>, got "${repoInput}"`,
    );
  }
  const commitInput = getInput("commit").trim().toLowerCase();
  if (commitInput && !/^[0-9a-f]{40}$/.test(commitInput)) {
    throw new ToolError(`Input "commit" must be a full 40-character SHA, got "${commitInput}"`);
  }
  // Empty means "not given"; anything else has to be usable as an expectation.
  const workflowInput = getInput("workflow").trim();
  const workflow =
    workflowInput === "" ? undefined : parseExpectedWorkflow(workflowInput, 'Input "workflow"');
  const refInput = getInput("ref").trim();
  const ref = refInput === "" ? undefined : parseExpectedRef(refInput, 'Input "ref"');
  const nodeMajor = parseNodeMajorOption(getInput("node"), 'Input "node"');
  const memoryInput = parseMemoryLimit(getInput("memory"), 'Input "memory"');
  const imageInput = getInput("image");
  const failOnInput = (getInput("fail-on").trim() || "non-zero") as FailOn;
  if (!["non-zero", "differs", "never"].includes(failOnInput)) {
    throw new ToolError(`Input "fail-on" must be non-zero, differs or never, got "${failOnInput}"`);
  }
  const createIssueInput = getInput("create-issue").trim().toLowerCase();
  if (createIssueInput && !["true", "false"].includes(createIssueInput)) {
    throw new ToolError(`Input "create-issue" must be true or false, got "${createIssueInput}"`);
  }
  const reportPath = getInput("report-path").trim() || "releaseproof-report.json";
  if (path.isAbsolute(reportPath) || reportPath.split(/[\\/]/).includes("..")) {
    throw new ToolError(
      `Input "report-path" must be a relative path inside the workspace, got "${reportPath}"`,
    );
  }
  const badgePathInput = getInput("badge-path").trim();
  if (
    badgePathInput &&
    (path.isAbsolute(badgePathInput) || badgePathInput.split(/[\\/]/).includes(".."))
  ) {
    throw new ToolError(
      `Input "badge-path" must be a relative path inside the workspace, got "${badgePathInput}"`,
    );
  }
  const vsaPathInput = getInput("vsa-path").trim();
  if (
    vsaPathInput &&
    (path.isAbsolute(vsaPathInput) || vsaPathInput.split(/[\\/]/).includes(".."))
  ) {
    throw new ToolError(
      `Input "vsa-path" must be a relative path inside the workspace, got "${vsaPathInput}"`,
    );
  }

  return {
    spec,
    stageId: stageInput || undefined,
    tarballPath: tarballInput ? path.join(context.workspace, tarballInput) : undefined,
    rekor: rekorInput === "true",
    comparePrevious: previousInput === "true",
    policy: policyInput === "true",
    rebuild: rebuildInput === "true",
    repository: repoInput || undefined,
    commit: commitInput || undefined,
    workflow,
    ref,
    registry: getInput("registry").trim() || undefined,
    nodeMajor,
    image: imageInput === "" ? undefined : validateImageReference(imageInput, 'Input "image"'),
    buildCommand: getInput("build-command").trim() || undefined,
    sourcePackage: parseSourcePackageOption(
      getInput("source-package").trim() || undefined,
      'Input "source-package"',
    ),
    packDir: parsePackDirOption(getInput("pack-dir").trim() || undefined, 'Input "pack-dir"'),
    memory: memoryInput,
    failOn: failOnInput,
    createIssue: createIssueInput === "true",
    issueLabels: getInput("issue-labels")
      .split(",")
      .map((label) => label.trim())
      .filter((label) => label !== ""),
    reportPath,
    badgePath: badgePathInput || undefined,
    vsaPath: vsaPathInput || undefined,
    token: getInput("token"),
  };
}
