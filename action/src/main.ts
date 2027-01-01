import {
  AbortedError,
  buildVerificationSummary,
  type CheckReport,
  ExitCode,
  formatReport,
  formatVerificationSummary,
  renderMarkdown,
  type runCheck,
  sortFindings,
  ToolError,
} from "@releaseproof/core";
import { type ActionContext, type ActionInputs, type GetInput, parseInputs } from "./inputs.js";
import {
  issueTitle,
  renderBadge,
  renderToolErrorBadge,
  renderToolErrorMarkdown,
} from "./report.js";

/** Everything the action touches outside pure computation. Faked in tests. */
export interface ActionIo {
  getInput: GetInput;
  context: ActionContext & { runUrl: string };
  setOutput(name: string, value: string): void;
  setFailed(message: string): void;
  info(message: string): void;
  warning(message: string): void;
  writeSummary(markdown: string): Promise<void>;
  writeFile(relativePath: string, contents: string): void;
  /** Removes a file in the workspace; a file that is not there is not an error. */
  removeFile(relativePath: string): void;
  findOpenIssue(args: {
    token: string;
    title: string;
    labels: string[];
  }): Promise<{ number: number; url: string } | undefined>;
  commentOnIssue(args: { token: string; issueNumber: number; body: string }): Promise<void>;
  createIssue(args: {
    token: string;
    title: string;
    body: string;
    labels: string[];
  }): Promise<string>;
  check(options: Parameters<typeof runCheck>[0]): Promise<CheckReport>;
  /** The time written into the verification summary. Defaults to now; set in tests. */
  now?: (() => Date) | undefined;
}

export interface ListedIssue {
  number: number;
  html_url: string;
  title: string;
  pull_request?: unknown;
  user?: { type?: string } | null;
  author_association?: string;
}

const TRUSTED_AUTHOR_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** Pick an existing open issue to comment on, ignoring pull requests and untrusted authors. */
export function selectReusableIssue(
  issues: readonly ListedIssue[],
  title: string,
): { number: number; url: string } | undefined {
  const match = issues.find(
    (issue) =>
      !issue.pull_request &&
      issue.title === title &&
      (issue.user?.type === "Bot" ||
        (issue.author_association !== undefined &&
          TRUSTED_AUTHOR_ASSOCIATIONS.has(issue.author_association))),
  );
  return match ? { number: match.number, url: match.html_url } : undefined;
}

async function reportIssue(
  io: ActionIo,
  args: { token: string; title: string; body: string; labels: string[] },
): Promise<void> {
  let existing: { number: number; url: string } | undefined;
  try {
    existing = await io.findOpenIssue({
      token: args.token,
      title: args.title,
      labels: args.labels,
    });
  } catch (error) {
    io.warning(
      `could not check for an existing issue: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    if (existing) {
      await io.commentOnIssue({
        token: args.token,
        issueNumber: existing.number,
        body: args.body,
      });
      io.setOutput("issue-url", existing.url);
      io.info(`commented on ${existing.url}`);
    } else {
      const url = await io.createIssue(args);
      io.setOutput("issue-url", url);
      io.info(`opened ${url}`);
    }
  } catch (error) {
    io.warning(
      `could not open an issue (does the job have "issues: write"?): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function shouldFail(exitCode: ExitCode, failOn: ActionInputs["failOn"]): boolean {
  switch (failOn) {
    case "never":
      return false;
    case "differs":
      return exitCode === ExitCode.Differs;
    default:
      return exitCode !== ExitCode.Match;
  }
}

/**
 * The action's whole behaviour, independent of @actions/* so it can be tested directly. Rejects
 * with AbortedError when the run was cancelled: no outputs, no summary and no issue then.
 */
export async function runAction(io: ActionIo): Promise<void> {
  let inputs: ActionInputs;
  try {
    inputs = parseInputs(io.getInput, io.context);
  } catch (error) {
    if (error instanceof ToolError) {
      io.setFailed(error.message);
      return;
    }
    throw error;
  }

  let report: CheckReport;
  try {
    report = await io.check({
      spec: inputs.spec,
      stageId: inputs.stageId,
      tarballPath: inputs.tarballPath,
      rekor: inputs.rekor,
      previous: inputs.comparePrevious,
      policy: inputs.policy,
      rebuild: inputs.rebuild,
      // The registry input has a default, so it is always set; a tarball check asks none.
      registry: inputs.tarballPath ? undefined : inputs.registry,
      repository: inputs.repository,
      commit: inputs.commit,
      workflow: inputs.workflow,
      ref: inputs.ref,
      nodeMajor: inputs.nodeMajor,
      image: inputs.image,
      buildCommand: inputs.buildCommand,
      sourcePackage: inputs.sourcePackage,
      packDir: inputs.packDir,
      memory: inputs.memory,
      log: (line) => io.info(line),
    });
  } catch (error) {
    if (error instanceof AbortedError && inputs.vsaPath) {
      // As below: one from an earlier run must not pass for this run's.
      io.removeFile(inputs.vsaPath);
    }
    if (error instanceof ToolError) {
      // Environment problems (registry, Docker, bad options) still leave outputs, a summary
      // and an issue behind before the job fails closed with the reason.
      io.setOutput("verdict", "could-not-verify");
      io.setOutput("exit-code", String(ExitCode.ToolError));
      io.setOutput("summary", error.message);
      const markdown = renderToolErrorMarkdown(error.message, { runUrl: io.context.runUrl });
      await io.writeSummary(markdown);
      if (inputs.badgePath) {
        io.writeFile(inputs.badgePath, `${JSON.stringify(renderToolErrorBadge(), null, 2)}\n`);
      }
      if (inputs.vsaPath) {
        // No report means no summary. One left by an earlier run must not pass for this run's.
        io.removeFile(inputs.vsaPath);
      }
      if (inputs.createIssue) {
        await reportIssue(io, {
          token: inputs.token,
          title: "releaseproof: could not verify",
          body: markdown,
          labels: inputs.issueLabels,
        });
      }
      io.setFailed(`could not verify: ${error.message}`);
      return;
    }
    throw error;
  }

  const text = formatReport(report);
  io.writeFile(inputs.reportPath, `${JSON.stringify(report, null, 2)}\n`);
  if (inputs.badgePath) {
    io.writeFile(inputs.badgePath, `${JSON.stringify(renderBadge(report), null, 2)}\n`);
  }
  io.setOutput("verdict", report.verdict.status);
  io.setOutput("exit-code", String(report.verdict.exitCode));
  io.setOutput("summary", report.verdict.summary);
  io.setOutput("findings", String(report.verdict.findings.length));
  io.setOutput("highest-severity", sortFindings(report.verdict.findings)[0]?.severity ?? "none");
  io.setOutput("report-path", inputs.reportPath);
  // The verification summary, unsigned. This action never signs anything: a later step of
  // the caller's workflow (actions/attest) does, with the caller's identity and permissions.
  const summary = buildVerificationSummary(report, { timeVerified: io.now?.() ?? new Date() });
  if (inputs.vsaPath) {
    io.writeFile(inputs.vsaPath, formatVerificationSummary(summary));
    io.setOutput("vsa-path", inputs.vsaPath);
  }
  io.setOutput("vsa-subject-name", summary.subject[0]?.name ?? "");
  io.setOutput("vsa-subject-digest", `sha256:${summary.subject[0]?.digest.sha256 ?? ""}`);
  io.setOutput("vsa-predicate", JSON.stringify(summary.predicate));
  io.info(text);

  const markdown = renderMarkdown(report, text, {
    runUrl: io.context.runUrl,
    reportPath: inputs.reportPath,
  });
  await io.writeSummary(markdown);

  if (inputs.createIssue && report.verdict.status !== "matches-source") {
    await reportIssue(io, {
      token: inputs.token,
      title: issueTitle(report),
      body: markdown,
      labels: inputs.issueLabels,
    });
  }

  if (shouldFail(report.verdict.exitCode, inputs.failOn)) {
    io.setFailed(report.verdict.summary);
  }
}
