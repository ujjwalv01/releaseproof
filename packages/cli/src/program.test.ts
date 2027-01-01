import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { createProgram } from "./program.js";

function run(args: string[]): { output: string; exitCode: number | undefined } {
  let output = "";
  const program = createProgram()
    .exitOverride()
    .configureOutput({ writeOut: (s) => (output += s), writeErr: (s) => (output += s) });
  try {
    program.parse(args, { from: "user" });
  } catch (error) {
    return { output, exitCode: (error as { exitCode?: number }).exitCode };
  }
  return { output, exitCode: undefined };
}

describe("releaseproof CLI", () => {
  it("describes --offline as a trust-root cache preference in check --help", () => {
    const check = createProgram().commands.find((command) => command.name() === "check");
    const help = check?.helpInformation().replace(/\s+/g, " ");
    expect(help).toContain(
      "prefer the cached Sigstore trust root (still fetched when missing or expired)",
    );
    expect(help).toContain(
      "registry, GitHub, Docker, dependencies and Rekor may still use network",
    );
  });

  it.each(["--version", "-v"])("prints the package version for %s", (flag) => {
    const { output, exitCode } = run([flag]);
    expect(output.trim()).toBe(pkg.version);
    expect(exitCode).toBe(0);
  });

  it("lists the exit codes in check --help", () => {
    const check = createProgram().commands.find((command) => command.name() === "check");
    let output = "";
    check?.configureOutput({ writeOut: (s) => (output += s) }).outputHelp();
    expect(output).toContain("Exit codes:");
    expect(output).toMatch(/^ {2}0 {2}MATCHES SOURCE/m);
    expect(output).toMatch(/^ {2}1 {2}DIFFERS FROM SOURCE/m);
    expect(output).toMatch(/^ {2}2 {2}COULD NOT VERIFY, or a tool error/m);
  });

  it("shows usage examples before the exit codes in check --help", () => {
    const check = createProgram().commands.find((command) => command.name() === "check");
    let output = "";
    check?.configureOutput({ writeOut: (s) => (output += s) }).outputHelp();
    const start = output.indexOf("\nExamples:\n");
    const end = output.indexOf("\nExit codes:\n");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const examples = output.slice(start, end);
    for (const command of [
      "releaseproof check sigstore@5.0.0\n",
      "releaseproof check <name>@<version> --repo https://github.com/<owner>/<repo> --commit <sha>\n",
      "releaseproof check --stage <id> --repo https://github.com/<owner>/<repo> --commit <sha>\n",
      "releaseproof check sigstore@5.0.0 --report report.json\n",
      "releaseproof check sigstore@5.0.0 --json\n",
    ]) {
      expect(examples).toContain(`    ${command}`);
    }

    const known = check?.options.map((option) => option.long);
    for (const option of examples.match(/--[a-z-]+/g) ?? []) {
      expect(known).toContain(option);
    }
  });

  it("documents --tarball in check --help and parses it", () => {
    const check = createProgram().commands.find((command) => command.name() === "check");
    const help = check?.helpInformation().replace(/\s+/g, " ");
    expect(help).toContain("--tarball <file>");
    expect(help).toContain("needs --repo and --commit; no registry is contacted");
    expect(check?.options.map((option) => option.long)).toContain("--tarball");
  });

  it("documents --no-rekor, --report and --patch-lines in check --help", () => {
    const check = createProgram().commands.find((command) => command.name() === "check");
    const help = check?.helpInformation();
    expect(help).toContain("--no-rekor");
    expect(help).toContain("--report <path>");
    expect(help).toContain("--vsa <path>");
    expect(help).toContain("--patch-lines <n>");
  });

  it("has --no-policy, which is on unless the option is given", async () => {
    const check = createProgram().commands.find((command) => command.name() === "check");
    expect(check?.helpInformation()).toContain("--no-policy");
    const parse = async (...args: string[]) => {
      const program = createProgram();
      const command = program.commands.find((candidate) => candidate.name() === "check");
      let seen: unknown;
      command?.action((_spec: unknown, options: { policy?: boolean }) => {
        seen = options.policy;
      });
      await program.parseAsync(["node", "releaseproof", "check", "x@1.0.0", ...args]);
      return seen;
    };
    expect(await parse()).toBe(true);
    expect(await parse("--no-policy")).toBe(false);
  });

  it("has --no-previous, which is on unless the option is given", async () => {
    const parse = async (...args: string[]) => {
      const program = createProgram();
      const command = program.commands.find((candidate) => candidate.name() === "check");
      expect(command?.helpInformation()).toContain("--no-previous");
      let seen: unknown;
      command?.action((_spec: unknown, options: { previous?: boolean }) => {
        seen = options.previous;
      });
      await program.parseAsync(["node", "releaseproof", "check", "x@1.0.0", ...args]);
      return seen;
    };
    expect(await parse()).toBe(true);
    expect(await parse("--no-previous")).toBe(false);
  });

  it("offers --workflow and --ref with what a mismatch means", () => {
    const check = createProgram().commands.find((command) => command.name() === "check");
    const help = check?.helpInformation().replace(/\s+/g, " ");
    expect(help).toContain("--workflow <path>");
    expect(help).toContain("another one is a critical finding");
    expect(help).toContain("--ref <pattern>");
    expect(help).toContain("another one is a high finding");
  });

  it("parses --no-rebuild to rebuild: false, leaves it true otherwise, and says what its verdict is", () => {
    const parse = (args: string[]): unknown => {
      const program = createProgram();
      const check = program.commands.find((command) => command.name() === "check");
      let seen: unknown;
      check?.action((_spec: unknown, options: unknown) => {
        seen = options;
      });
      program.parse(args, { from: "user" });
      return seen;
    };
    expect(parse(["check", "x@1.0.0", "--no-rebuild"])).toMatchObject({ rebuild: false });
    expect(parse(["check", "x@1.0.0"])).toMatchObject({ rebuild: true });

    const check = createProgram().commands.find((command) => command.name() === "check");
    expect(check?.helpInformation().replace(/\s+/g, " ")).toContain(
      "the verdict is then always COULD NOT VERIFY (exit code 2)",
    );
  });

  it("documents every check option in README.md", () => {
    const check = createProgram().commands.find((command) => command.name() === "check");
    if (!check) throw new Error("check command is missing");
    const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");
    const documented = new Set(readme.match(/--[a-z][a-z-]*/g));
    const missing = check.options
      .map((option) => option.long)
      .filter(
        (option) =>
          option !== undefined &&
          !["--help", "--version"].includes(option) &&
          !documented.has(option),
      );
    expect(missing, `README.md is missing check options: ${missing.join(", ")}`).toEqual([]);
  });
});
