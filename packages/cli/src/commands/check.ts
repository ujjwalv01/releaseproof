import { accessSync, constants, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { styleText } from "node:util";
import {
  AbortedError,
  buildVerificationSummary,
  type CheckOptions,
  type CheckReport,
  ExitCode,
  formatReport,
  formatVerificationSummary,
  parseMemoryLimit,
  parseNodeMajorOption,
  parsePackDirOption,
  parseSourcePackageOption,
  renderMarkdown,
  runCheck,
  ToolError,
  validateImageReference,
} from "@releaseproof/core";
import pkg from "../../package.json" with { type: "json" };

export interface CheckCommandOptions {
  stage?: string | undefined;
  tarball?: string | undefined;
  registry?: string | undefined;
  token?: string | undefined;
  repo?: string | undefined;
  commit?: string | undefined;
  workflow?: string | undefined;
  ref?: string | undefined;
  image?: string | undefined;
  node?: string | undefined;
  buildCommand?: string | undefined;
  sourcePackage?: string | undefined;
  packDir?: string | undefined;
  memory?: string | undefined;
  offline?: boolean | undefined;
  /** False with --no-rekor. */
  rekor?: boolean | undefined;
  /** False with --no-previous. */
  previous?: boolean | undefined;
  /** False with --no-policy. */
  policy?: boolean | undefined;
  keepVolume?: boolean | undefined;
  /** False with --no-rebuild. */
  rebuild?: boolean | undefined;
  json?: boolean | undefined;
  format?: string | undefined;
  report?: string | undefined;
  /** Where to write the unsigned verification summary (--vsa). */
  vsa?: string | undefined;
  patchLines?: string | undefined;
  quiet?: boolean | undefined;
}

export interface CommandIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  color?: boolean | undefined;
}

export interface CheckCommandDeps {
  runCheck: (options: CheckOptions) => Promise<CheckReport>;
  /** The time written into a verification summary. Injectable for tests. */
  now?: (() => Date) | undefined;
  /** Aborted when the user interrupts the check. */
  signal?: AbortSignal | undefined;
}

function colorVerdictLine(text: string, status: CheckReport["verdict"]["status"]): string {
  const color =
    status === "matches-source" ? "green" : status === "differs-from-source" ? "red" : "yellow";
  return text.replace(/^Verdict:.*$/m, (line) => styleText(color, line, { validateStream: false }));
}

type ReportFormat = "text" | "markdown" | "json";

/** `--format` resolution: `--json` is an alias for `--format json`; the two together with different values is a usage error. */
function resolveFormat(options: CheckCommandOptions): ReportFormat {
  const format = options.format;
  if (format !== undefined && format !== "text" && format !== "markdown" && format !== "json") {
    throw new ToolError(`--format expects text, markdown or json, got ${JSON.stringify(format)}`);
  }
  if (options.json && format !== undefined && format !== "json") {
    throw new ToolError(`--json and --format ${format} disagree; pass only one of them`);
  }
  return format ?? (options.json ? "json" : "text");
}

function parsePatchLines(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(value)) {
    throw new ToolError(
      `--patch-lines expects a whole number 0 or more, got ${JSON.stringify(value)}`,
    );
  }
  const count = Number(value);
  if (!Number.isSafeInteger(count)) {
    throw new ToolError(
      `--patch-lines expects a whole number 0 or more, got ${JSON.stringify(value)}`,
    );
  }
  return count;
}

/**
 * With --no-rebuild, an option that only configures the rebuild can do nothing. That is a
 * mistake in the command line, not something to ignore silently.
 */
function rejectRebuildOptions(options: CheckCommandOptions): void {
  if (options.rebuild !== false) {
    return;
  }
  const given = [
    options.image !== undefined ? "--image" : "",
    options.node !== undefined ? "--node" : "",
    options.buildCommand !== undefined ? "--build-command" : "",
    options.sourcePackage !== undefined ? "--source-package" : "",
    options.packDir !== undefined ? "--pack-dir" : "",
    options.memory !== undefined ? "--memory" : "",
    options.keepVolume ? "--keep-volume" : "",
  ].filter((flag) => flag !== "");
  if (given.length > 0) {
    throw new ToolError(
      `--no-rebuild cannot be combined with ${given.join(", ")}: ${given.length === 1 ? "that option only configures" : "those options only configure"} the rebuild`,
    );
  }
}

/**
 * `--tarball` checks a file on disk and asks no registry, so the options that only make
 * sense with a registry are refused instead of being silently ignored.
 */
function validateTarballOption(options: CheckCommandOptions): string | undefined {
  const value = options.tarball;
  if (value === undefined) {
    return undefined;
  }
  if (!value.trim() || value.includes("\0")) {
    throw new ToolError(`--tarball expects a file path, got ${JSON.stringify(value)}`);
  }
  const conflicts = [
    ["--stage", options.stage],
    ["--registry", options.registry],
    ["--token", options.token],
  ] as const;
  for (const [flag, given] of conflicts) {
    if (given !== undefined) {
      throw new ToolError(
        `--tarball cannot be combined with ${flag}: a tarball on disk is checked without a registry`,
      );
    }
  }
  return value;
}

/** The two files a check can write next to its output on stdout. */
type OutputFile =
  | { option: "--report"; what: "report" }
  | { option: "--vsa"; what: "verification summary" };
const REPORT_FILE: OutputFile = { option: "--report", what: "report" };
const VSA_FILE: OutputFile = { option: "--vsa", what: "verification summary" };

function writeError(file: OutputFile, filePath: string, error: unknown): ToolError {
  if (error instanceof ToolError) {
    return error;
  }
  const detail = error instanceof Error ? error.message : String(error);
  return new ToolError(`could not write ${file.what} to ${filePath}: ${detail}`);
}

function validateOutputPath(
  value: string | undefined,
  file: OutputFile = REPORT_FILE,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!value.trim() || value.includes("\0")) {
    throw new ToolError(`${file.option} expects a file path, got ${JSON.stringify(value)}`);
  }
  try {
    const dir = path.dirname(value);
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    try {
      const existing = statSync(value);
      if (existing.isDirectory()) {
        throw new ToolError(`could not write ${file.what} to ${value}: path is a directory`);
      }
      accessSync(value, constants.W_OK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  } catch (error) {
    throw writeError(file, value, error);
  }
  return value;
}

function writeOutputFile(filePath: string, jsonText: string, file: OutputFile = REPORT_FILE): void {
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, jsonText, "utf8");
  } catch (error) {
    throw writeError(file, filePath, error);
  }
}

/**
 * `releaseproof check <name>@<version>` (or `--stage <id>`, or `--tarball <file>`). Progress
 * goes to stderr, the report to stdout,
 * and the exit code is the verdict's: 0 match, 1 differs, 2 could not verify / tool error.
 * Rejects with AbortedError, and writes nothing, when `deps.signal` aborts.
 */
export async function runCheckCommand(
  spec: string | undefined,
  options: CheckCommandOptions,
  io: CommandIo,
  deps: CheckCommandDeps = { runCheck },
): Promise<ExitCode> {
  if (options.token !== undefined && !options.quiet) {
    // Never echo the token itself.
    io.stderr(
      "warning: --token is visible in shell history and process lists; prefer npm login (.npmrc), or NPM_TOKEN for registry.npmjs.org\n",
    );
  }
  let vsaPath: string | undefined;
  try {
    rejectRebuildOptions(options);
    const maxPatchLines = parsePatchLines(options.patchLines);
    const format = resolveFormat(options);
    const tarballPath = validateTarballOption(options);
    const reportPath = validateOutputPath(options.report);
    vsaPath = validateOutputPath(options.vsa, VSA_FILE);
    const report = await deps.runCheck({
      spec,
      toolVersion: pkg.version,
      stageId: options.stage,
      tarballPath,
      registry: options.registry,
      token: options.token,
      repository: options.repo,
      commit: options.commit,
      workflow: options.workflow,
      ref: options.ref,
      image: options.image === undefined ? undefined : validateImageReference(options.image),
      nodeMajor: parseNodeMajorOption(options.node),
      buildCommand: options.buildCommand,
      sourcePackage: parseSourcePackageOption(options.sourcePackage),
      packDir: parsePackDirOption(options.packDir),
      memory: parseMemoryLimit(options.memory),
      offline: options.offline,
      rekor: options.rekor,
      previous: options.previous,
      policy: options.policy,
      keepVolume: options.keepVolume,
      rebuild: options.rebuild,
      log: options.quiet ? undefined : (line) => io.stderr(`… ${line}\n`),
      signal: deps.signal,
    });
    const jsonReport =
      format === "json" || reportPath !== undefined
        ? `${JSON.stringify(report, null, 2)}\n`
        : undefined;
    if (reportPath !== undefined && jsonReport !== undefined) {
      writeOutputFile(reportPath, jsonReport);
    }
    if (vsaPath !== undefined) {
      // Written for every verdict: a FAILED summary is as true as a PASSED one. It is
      // unsigned; whoever ran the check decides whether to sign it.
      const statement = buildVerificationSummary(report, {
        timeVerified: deps.now?.() ?? new Date(),
      });
      writeOutputFile(vsaPath, formatVerificationSummary(statement), VSA_FILE);
    }
    const plainTextReport = formatReport(
      report,
      maxPatchLines === undefined ? {} : { maxPatchLines },
    );
    const textReport =
      format === "json" && jsonReport !== undefined
        ? jsonReport
        : format === "markdown"
          ? renderMarkdown(report, plainTextReport)
          : io.color
            ? colorVerdictLine(plainTextReport, report.verdict.status)
            : plainTextReport;
    io.stdout(textReport);
    return report.verdict.exitCode;
  } catch (error) {
    if (vsaPath !== undefined && (error instanceof ToolError || error instanceof AbortedError)) {
      // No report means no summary. A file left at this path by an earlier run must not be
      // taken for this run's, least of all by a step that signs whatever is there.
      rmSync(vsaPath, { force: true });
    }
    if (error instanceof ToolError) {
      io.stderr(`error: ${error.message}\n`);
      if (options.json || options.format === "json") {
        // A script piping stdout to jq still gets one JSON object; the `error` key
        // tells it apart from a report. See docs/json-report.md.
        io.stdout(`${JSON.stringify({ error: { message: error.message } }, null, 2)}\n`);
      }
      return ExitCode.ToolError;
    }
    throw error;
  }
}
