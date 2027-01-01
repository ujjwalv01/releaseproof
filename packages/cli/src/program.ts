import { AbortedError, catchInterrupts, ExitCode, runCheck } from "@releaseproof/core";
import { Command } from "commander";
import pkg from "../package.json" with { type: "json" };
import { type CheckCommandOptions, runCheckCommand } from "./commands/check.js";

export function createProgram(): Command {
  const program = new Command()
    .exitOverride()
    .name("releaseproof")
    .description("Verify that an npm release matches its source before you approve it.")
    .version(pkg.version, "-v, --version");

  program
    .command("check")
    .description(
      "Rebuild a published or staged version, or a tarball on disk, from its source and compare the two",
    )
    .argument("[package]", "<name>@<version>, for example sigstore@5.0.0")
    .option(
      "--stage <id>",
      "check a staged version by its stage id instead (needs a registry token)",
    )
    .option(
      "--tarball <file>",
      "check a tarball file on disk instead, for example before publishing it (needs --repo and --commit; no registry is contacted)",
    )
    .option("--registry <url>", "registry base URL (default: https://registry.npmjs.org/)")
    .option(
      "--token <token>",
      "registry token (default: .npmrc; NPM_TOKEN or NODE_AUTH_TOKEN for registry.npmjs.org only)",
    )
    .option(
      "--repo <url>",
      "repository you expect; with --commit, the source to rebuild from when there is no provenance",
    )
    .option("--commit <sha>", "full commit SHA to rebuild from when there is no provenance")
    .option(
      "--workflow <path>",
      "workflow file the release must have been built by, such as .github/workflows/release.yml; another one is a critical finding",
    )
    .option(
      "--ref <pattern>",
      "ref the release must have been built from, such as refs/heads/main or refs/tags/v* (* inside a path segment, ** across them); another one is a high finding",
    )
    .option("--image <image>", "Docker image for the build (default: node:<major>-bookworm)")
    .option("--node <major>", "Node.js major to build with (default: from the release workflow)")
    .option("--build-command <command>", "shell command to build with instead of the detected one")
    .option(
      "--source-package <name>",
      "the package's name in the source, when the release publishes it under another name",
    )
    .option(
      "--pack-dir <dir>",
      "directory to pack, relative to the repository root, when the release publishes one the build creates",
    )
    .option(
      "--memory <size>",
      "Docker memory limit with k/m/g unit for the build containers, at least 6m (default: 4g)",
    )
    .option(
      "--offline",
      "prefer the cached Sigstore trust root (still fetched when missing or expired); registry, GitHub, Docker, dependencies and Rekor may still use network",
    )
    .option(
      "--no-rekor",
      "skip looking up a staged version's provenance in the Rekor transparency log (the lookup sends Rekor the tarball's SHA-512)",
    )
    .option(
      "--no-previous",
      "do not compare the provenance with that of the previous release on the registry",
    )
    .option(
      "--no-policy",
      "do not use releaseproof.json from the source commit (its build settings, expected repository and acknowledged differences)",
    )
    .option(
      "--no-rebuild",
      "skip the rebuild: verify provenance and run the rules that need no rebuild, without Docker; the verdict is then always COULD NOT VERIFY (exit code 2)",
    )
    .option("--keep-volume", "keep the Docker volume after the run, for debugging")
    .option("--json", "print the full report as JSON (alias for --format json)")
    .option(
      "--format <format>",
      "output format: text (default), markdown (the Action's job-summary report, without the run link) or json",
    )
    .option(
      "--report <path>",
      "write the full JSON report to <path> alongside stdout (path is taken as given)",
    )
    .option(
      "--vsa <path>",
      "write an unsigned SLSA Verification Summary Attestation (in-toto statement) for the verdict to <path>",
    )
    .option(
      "--patch-lines <n>",
      "diff lines to show per changed file in the text report, 0 for none (default: 40; has no effect with --json)",
    )
    .option("--quiet", "no progress output on stderr")
    .addHelpText(
      "after",
      `
Examples:
  A published version with provenance:
    releaseproof check sigstore@5.0.0

  No provenance: name the repository and the full commit SHA to rebuild from:
    releaseproof check <name>@<version> --repo https://github.com/<owner>/<repo> --commit <sha>

  A staged version, before you approve it (the id comes from "npm stage list"):
    releaseproof check --stage <id> --repo https://github.com/<owner>/<repo> --commit <sha>

  Also write the full JSON report to a file:
    releaseproof check sigstore@5.0.0 --report report.json

  JSON on stdout, for scripts:
    releaseproof check sigstore@5.0.0 --json

Exit codes:
  ${ExitCode.Match}  MATCHES SOURCE: rebuilt from the source and identical, nothing high or critical
  ${ExitCode.Differs}  DIFFERS FROM SOURCE: look at the findings before you approve
  ${ExitCode.ToolError}  COULD NOT VERIFY, or a tool error; never read this as "safe"

An interrupted check prints no verdict. It removes its container and volume, then exits with
130 (Ctrl+C) or 143 (SIGTERM).`,
    )
    .action(async (spec: string | undefined, options: CheckCommandOptions) => {
      const interrupts = catchInterrupts(() => {
        process.stderr.write("\ninterrupted, cleaning up; press Ctrl+C again to exit right away\n");
      });
      try {
        process.exitCode = await runCheckCommand(
          spec,
          options,
          {
            stdout: (text) => process.stdout.write(text),
            stderr: (text) => process.stderr.write(text),
            color: Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined,
          },
          { runCheck, signal: interrupts.signal },
        );
      } catch (error) {
        if (error instanceof AbortedError) {
          // An abandoned download would keep the process alive until it times out.
          process.exit(interrupts.exitCode());
        }
        throw error;
      } finally {
        interrupts.release();
      }
    });

  return program;
}
