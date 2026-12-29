import { normalizeGithubRepository } from "../rules/repository.js";

/**
 * The optional policy file of a package. It is only ever read from the source commit that is
 * rebuilt (the one provenance certifies, or the one the user named), never from the release:
 * whoever can publish a tarball can put any file into it.
 */
export const POLICY_FILE = "releaseproof.json";
export const POLICY_SCHEMA_URL = "https://ujjwalv01.github.io/releaseproof/schema/v1.json";
/** Larger files are not read at all. */
export const MAX_POLICY_BYTES = 64 * 1024;
export const MAX_ACKNOWLEDGEMENTS = 200;
export const MAX_REASON_LENGTH = 300;
const MAX_COMMAND_LENGTH = 2000;
const MAX_KEY_LENGTH = 300;

/** What an `acknowledge` entry names: a file in the package, or a field of its package.json. */
export type AcknowledgeKind = "path" | "field";

/**
 * The findings a policy may acknowledge: differences between the release and the rebuild that
 * name a file or a package.json field. Anything that is not listed here cannot be
 * acknowledged, and neither can a listed finding while its severity is critical.
 */
export const ACKNOWLEDGEABLE_RULES: ReadonlyMap<string, AcknowledgeKind> = new Map<
  string,
  AcknowledgeKind
>([
  ["file-added", "path"],
  ["file-changed", "path"],
  ["file-changed-whitespace", "path"],
  ["file-missing", "path"],
  ["binary-added", "path"],
  ["minified-code-added", "path"],
  ["unexpected-path", "path"],
  ["manifest-formatting-changed", "path"],
  ["manifest-field-changed", "field"],
  ["script-changed", "field"],
  ["entry-point-changed", "field"],
  ["dependency-added", "field"],
  ["dependency-changed", "field"],
  ["dependency-removed", "field"],
  ["lifecycle-script-added", "field"],
  ["lifecycle-script-changed", "field"],
]);

export interface Acknowledgement {
  rule: string;
  kind: AcknowledgeKind;
  /** An exact package path or one ending in a single `*`; or a package.json field. */
  target: string;
  reason: string;
  /** Position in the file's `acknowledge` list, for messages. */
  index: number;
}

export interface Policy {
  /** The repository releases are expected to be built from, as written in the file. */
  repository?: string | undefined;
  build: {
    command?: string | undefined;
    node?: number | undefined;
  };
  acknowledge: Acknowledgement[];
}

export interface PolicyRead {
  policy: Policy;
  /** Everything in the file that was not understood. Those parts are not used. */
  problems: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** C0 and C1 controls, DEL, line and paragraph separators, and bidirectional overrides. */
const UNPRINTABLE = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const UNPRINTABLE_ALL = new RegExp(UNPRINTABLE.source, "gu");

/** A value from the file, shortened and escaped so that it is safe to print. */
function show(value: unknown): string {
  const text = (JSON.stringify(value) ?? String(value)).replace(UNPRINTABLE_ALL, "?");
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}

function plainText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === "" || trimmed.length > maxLength || UNPRINTABLE.test(trimmed)
    ? undefined
    : trimmed;
}

/**
 * Why a path pattern is refused, or undefined when it is fine. Paths are relative to the
 * package root, as in the report. One `*` is allowed, as the last character, and it stands
 * for the rest of one file name: `dist/chunk-*` covers `dist/chunk-3fa9.js` but nothing in a
 * directory below `dist`. Nothing can stand for every file.
 */
export function pathPatternProblem(pattern: string): string | undefined {
  if (pattern.includes("\\")) {
    return 'use "/" between directories';
  }
  if (pattern.startsWith("/") || pattern.startsWith("./")) {
    return "paths are relative to the package root, like dist/build-info.json";
  }
  const segments = pattern.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return 'paths cannot have empty, "." or ".." parts';
  }
  const stars = pattern.split("*").length - 1;
  if (stars > 1 || (stars === 1 && !pattern.endsWith("*"))) {
    return 'only one "*" is allowed, as the last character';
  }
  if (pattern === "*") {
    return 'a lone "*" would cover every file';
  }
  return undefined;
}

/** Whether a (validated) path pattern covers a package path. */
export function pathMatches(pattern: string, path: string): boolean {
  if (!pattern.endsWith("*")) {
    return pattern === path;
  }
  const prefix = pattern.slice(0, -1);
  return path.startsWith(prefix) && !path.slice(prefix.length).includes("/");
}

function parseAcknowledgement(
  value: unknown,
  index: number,
  problems: string[],
): Acknowledgement | undefined {
  const where = `acknowledge[${index}]`;
  if (!isRecord(value)) {
    problems.push(`${where} must be an object with "rule", "path" or "field", and "reason"`);
    return undefined;
  }
  const unknown = Object.keys(value).filter(
    (key) => !["rule", "path", "field", "reason"].includes(key),
  );
  if (unknown.length > 0) {
    problems.push(`${where} has an unknown key ${show(unknown[0])}; the entry is not used`);
    return undefined;
  }
  const rule = typeof value.rule === "string" ? value.rule : undefined;
  const kind = rule === undefined ? undefined : ACKNOWLEDGEABLE_RULES.get(rule);
  if (rule === undefined || kind === undefined) {
    problems.push(
      `${where}: ${show(value.rule)} is not a finding that can be acknowledged; critical findings and findings about provenance never can`,
    );
    return undefined;
  }
  const reason = plainText(value.reason, MAX_REASON_LENGTH);
  if (reason === undefined) {
    problems.push(
      `${where} (${rule}) needs a "reason": one line of plain text, at most ${MAX_REASON_LENGTH} characters`,
    );
    return undefined;
  }
  const other = kind === "path" ? "field" : "path";
  if (value[other] !== undefined) {
    problems.push(
      `${where}: ${rule} is acknowledged by "${kind}", not by "${other}"; the entry is not used`,
    );
    return undefined;
  }
  const target = plainText(value[kind], MAX_KEY_LENGTH);
  if (target === undefined) {
    problems.push(
      kind === "path"
        ? `${where} (${rule}) needs a "path": a file in the package, such as dist/build-info.json`
        : `${where} (${rule}) needs a "field": a package.json field, such as gitHead or dependencies.left-pad`,
    );
    return undefined;
  }
  if (kind === "path") {
    const problem = pathPatternProblem(target);
    if (problem) {
      problems.push(`${where}: path ${show(target)} is not used: ${problem}`);
      return undefined;
    }
  }
  return { rule, kind, target, reason, index };
}

/**
 * Reads a policy file without trusting it. Never throws: whatever is malformed is listed in
 * `problems` and left out, and the rest is used. A problem never widens what the policy
 * allows, because an unreadable acknowledgement acknowledges nothing.
 */
export function parsePolicy(text: string): PolicyRead {
  const policy: Policy = { build: {}, acknowledge: [] };
  const problems: string[] = [];
  if (Buffer.byteLength(text, "utf8") > MAX_POLICY_BYTES) {
    return { policy, problems: [`is larger than ${MAX_POLICY_BYTES / 1024} KiB and was not read`] };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { policy, problems: ["is not valid JSON; nothing in it is used"] };
  }
  if (!isRecord(json)) {
    return { policy, problems: ["must be a JSON object; nothing in it is used"] };
  }

  for (const key of Object.keys(json)) {
    if (!["$schema", "repository", "build", "acknowledge"].includes(key)) {
      problems.push(`unknown key ${show(key)}; this version of releaseproof does not use it`);
    }
  }
  if (json.$schema !== undefined && typeof json.$schema !== "string") {
    problems.push('"$schema" must be a string');
  }

  if (json.repository !== undefined) {
    if (
      typeof json.repository === "string" &&
      normalizeGithubRepository(json.repository) !== undefined
    ) {
      policy.repository = json.repository.trim();
    } else {
      problems.push(
        `"repository" must be a GitHub repository such as https://github.com/owner/repo, got ${show(json.repository)}; it is not checked`,
      );
    }
  }

  if (json.build !== undefined) {
    if (!isRecord(json.build)) {
      problems.push('"build" must be an object with "command" and/or "node"');
    } else {
      for (const key of Object.keys(json.build)) {
        if (!["command", "node"].includes(key)) {
          problems.push(`unknown key ${show(key)} in "build"`);
        }
      }
      const { command, node } = json.build;
      if (command !== undefined) {
        const plain = plainText(command, MAX_COMMAND_LENGTH);
        if (plain === undefined) {
          problems.push(
            `"build.command" must be one line of text, at most ${MAX_COMMAND_LENGTH} characters; the build command is detected instead`,
          );
        } else {
          policy.build.command = plain;
        }
      }
      if (node !== undefined) {
        if (typeof node === "number" && Number.isInteger(node) && node >= 10 && node <= 40) {
          policy.build.node = node;
        } else {
          problems.push(
            `"build.node" must be a Node.js major version as a number, such as 22, got ${show(node)}; the Node.js version is detected instead`,
          );
        }
      }
    }
  }

  if (json.acknowledge !== undefined) {
    if (!Array.isArray(json.acknowledge)) {
      problems.push('"acknowledge" must be a list');
    } else {
      if (json.acknowledge.length > MAX_ACKNOWLEDGEMENTS) {
        problems.push(
          `"acknowledge" has ${json.acknowledge.length} entries; only the first ${MAX_ACKNOWLEDGEMENTS} are read`,
        );
      }
      json.acknowledge.slice(0, MAX_ACKNOWLEDGEMENTS).forEach((entry, index) => {
        const parsed = parseAcknowledgement(entry, index, problems);
        if (parsed) {
          policy.acknowledge.push(parsed);
        }
      });
    }
  }
  return { policy, problems };
}

/** `file-added dist/build-info.json`, for messages about one entry. */
export function describeAcknowledgement(entry: Acknowledgement): string {
  return `acknowledge[${entry.index}] (${entry.rule} ${entry.target})`;
}
