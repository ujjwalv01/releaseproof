import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as core from "@actions/core";
import * as github from "@actions/github";
import { AbortedError, catchInterrupts, runCheck } from "@releaseproof/core";
import pkg from "../../packages/cli/package.json" with { type: "json" };
import { type ActionIo, runAction, selectReusableIssue } from "./main.js";

const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
const { context } = github;

// A cancelled run gets a few seconds to stop: enough to remove the container and the volume,
// which matters on a self-hosted runner.
const interrupts = catchInterrupts(() => {
  core.info("the run was cancelled, removing the build container and volume");
});

const io: ActionIo = {
  getInput: (name) => core.getInput(name, { trimWhitespace: name !== "image" }),
  context: {
    eventName: context.eventName,
    repository: `${context.repo.owner}/${context.repo.repo}`,
    serverUrl: context.serverUrl,
    sha: context.sha,
    workspace,
    runUrl: `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`,
  },
  setOutput: (name, value) => core.setOutput(name, value),
  setFailed: (message) => core.setFailed(message),
  info: (message) => core.info(message),
  warning: (message) => core.warning(message),
  writeSummary: async (markdown) => {
    await core.summary.addRaw(markdown).write();
  },
  writeFile: (relativePath, contents) => {
    const file = path.join(workspace, relativePath);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents);
  },
  removeFile: (relativePath) => {
    rmSync(path.join(workspace, relativePath), { force: true });
  },
  findOpenIssue: async ({ token, title, labels }) => {
    const octokit = github.getOctokit(token);
    const { data } = await octokit.rest.issues.listForRepo({
      ...context.repo,
      state: "open",
      ...(labels.length > 0 ? { labels: labels.join(",") } : {}),
      per_page: 100,
    });
    return selectReusableIssue(data, title);
  },
  commentOnIssue: async ({ token, issueNumber, body }) => {
    const octokit = github.getOctokit(token);
    await octokit.rest.issues.createComment({
      ...context.repo,
      issue_number: issueNumber,
      body,
    });
  },
  createIssue: async ({ token, title, body, labels }) => {
    const octokit = github.getOctokit(token);
    const { data } = await octokit.rest.issues.create({ ...context.repo, title, body, labels });
    return data.html_url;
  },
  check: (options) =>
    runCheck({
      ...options,
      toolVersion: options.toolVersion ?? pkg.version,
      signal: interrupts.signal,
    }),
};

try {
  await runAction(io);
} catch (error) {
  if (error instanceof AbortedError) {
    process.exit(interrupts.exitCode());
  }
  throw error;
} finally {
  interrupts.release();
}
