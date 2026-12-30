import { parsePatch } from "diff";
import { DYNAMIC_EVAL } from "./code.js";

/**
 * What an attacker's few lines tend to do once they are inside an existing file. Each
 * pattern is a fixed regular expression without nested repetition, so scanning is linear in
 * the text. The `label` is what reports show: never text taken from the package.
 */
type Category = "commands" | "eval" | "encoded" | "environment" | "network";

interface RiskyPattern {
  category: Category;
  label: string;
  regex: RegExp;
}

const PATTERNS: readonly RiskyPattern[] = [
  { category: "commands", label: "child_process", regex: /\bchild_process\b/g },
  { category: "commands", label: "execSync(", regex: /\bexec(?:File)?Sync\s*\(/g },
  { category: "commands", label: "spawn(", regex: /\bspawn(?:Sync)?\s*\(/g },
  {
    category: "eval",
    label: "eval( / new Function(",
    regex: new RegExp(DYNAMIC_EVAL.source, "g"),
  },
  {
    category: "eval",
    label: "vm.runIn…",
    regex: /\bvm\.runIn(?:Context|NewContext|ThisContext)\b/g,
  },
  {
    category: "encoded",
    label: 'Buffer.from(…, "base64")',
    regex: /\bBuffer\.from\s*\([^)]{0,200}["'`]base64["'`]\s*\)/g,
  },
  { category: "encoded", label: "atob(", regex: /\batob\s*\(/g },
  { category: "environment", label: "process.env", regex: /\bprocess\.env\b/g },
  { category: "network", label: "fetch(", regex: /\bfetch\s*\(/g },
  { category: "network", label: "http(s).request", regex: /\bhttps?\.(?:request|get)\s*\(/g },
  { category: "network", label: "net.connect", regex: /\bnet\.(?:connect|createConnection)\s*\(/g },
  { category: "network", label: "dns.", regex: /\bdns\.[A-Za-z]\w*/g },
];

/** Shown next to each match: why that kind of line deserves a look. */
export const ADDED_CODE_REASONS = {
  commands: "runs commands",
  eval: "runs strings as code",
  encoded: "decodes a payload next to code that runs it",
  exfiltration: "reads the environment and talks to the network",
  endpoint: "a URL host the source's file does not have",
} as const;

/** `scheme://host`: the host is letters, digits, dots and hyphens, so it is safe to print. */
const URL_HOST = /\b(?:https?|wss?):\/\/([A-Za-z0-9][A-Za-z0-9.-]{0,252})/gi;

/** Added lines looked at per file. A release that adds more than this is read by a person. */
export const MAX_ADDED_LINES_SCANNED = 5_000;
/** Largest file (bytes of text) still scanned when it had no line diff. */
export const MAX_WHOLE_FILE_SCAN_BYTES = 8 * 1024 * 1024;

export interface AddedCodeMatch {
  /** Line in the released file. Undefined when the file was too large for a line diff. */
  line: number | undefined;
  /** A fixed label, or the host name for a new endpoint. */
  pattern: string;
  why: string;
}

export interface AddedCodeResult {
  matches: AddedCodeMatch[];
  /** Not every added line was looked at. */
  truncated: boolean;
}

function count(text: string, regex: RegExp): number {
  return text.match(regex)?.length ?? 0;
}

function hostsIn(text: string): string[] {
  const hosts = new Set<string>();
  for (const match of text.matchAll(URL_HOST)) {
    const host = (match[1] ?? "").toLowerCase().replace(/[.-]+$/, "");
    if (host !== "") {
      hosts.add(host);
    }
  }
  return [...hosts];
}

interface Hit {
  line: number | undefined;
  pattern: RiskyPattern;
}

/**
 * One run of removed lines and the added lines that replace them. A pattern counts when the
 * added lines use it more often than the removed ones: an edit next to an existing `eval(`
 * is not a new `eval(`, also when a minified file is one long line.
 */
function hitsInGroup(added: Array<{ line: number; text: string }>, removed: string[]): Hit[] {
  if (added.length === 0) {
    return [];
  }
  const hits: Hit[] = [];
  const removedText = removed.join("\n");
  const addedText = added.map((entry) => entry.text).join("\n");
  for (const pattern of PATTERNS) {
    if (count(addedText, pattern.regex) <= count(removedText, pattern.regex)) {
      continue;
    }
    for (const entry of added) {
      if (count(entry.text, pattern.regex) > 0) {
        hits.push({ line: entry.line, pattern });
      }
    }
  }
  return hits;
}

/**
 * Turns raw hits into what gets reported. Command and eval hits always count. A decoding call
 * only counts in a file that also gained one of those, and `process.env` only together with a
 * network call: on their own both are ordinary code.
 */
function report(hits: Hit[], endpoints: AddedCodeMatch[]): AddedCodeMatch[] {
  const has = (category: Category) => hits.some((hit) => hit.pattern.category === category);
  const runsCode = has("commands") || has("eval");
  const exfiltrates = has("environment") && has("network");
  const matches: AddedCodeMatch[] = [];
  for (const { line, pattern } of hits) {
    const { category, label } = pattern;
    if (category === "commands" || category === "eval") {
      matches.push({ line, pattern: label, why: ADDED_CODE_REASONS[category] });
    } else if (category === "encoded" && runsCode) {
      matches.push({ line, pattern: label, why: ADDED_CODE_REASONS.encoded });
    } else if ((category === "environment" || category === "network") && exfiltrates) {
      matches.push({ line, pattern: label, why: ADDED_CODE_REASONS.exfiltration });
    }
  }
  matches.push(...endpoints);
  const seen = new Set<string>();
  return matches
    .filter((match) => {
      const key = `${match.line}\u0000${match.pattern}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .sort(
      (a, b) =>
        (a.line ?? 0) - (b.line ?? 0) ||
        a.pattern.localeCompare(b.pattern) ||
        a.why.localeCompare(b.why),
    );
}

/**
 * Looks at the lines a release added to a file that also exists in the rebuild, and reports
 * the risky ones with their line numbers in the released file.
 *
 * `patch` is the unified diff from the rebuilt file to the released one (see `unifiedDiff`).
 * A file that was too large to get one is compared as a whole instead: a pattern counts when
 * the released file uses it more often than the rebuilt one, and no line is given.
 *
 * Pure and deterministic. It only helps a reviewer find the lines; the file already differs,
 * so it never changes whether a release matches.
 */
export function scanAddedCode(
  patch: string | undefined,
  released: string,
  rebuilt: string,
): AddedCodeResult {
  const rebuiltLower = rebuilt.toLowerCase();
  const isNewHost = (host: string) => !rebuiltLower.includes(host);
  const endpoint = (line: number | undefined, host: string): AddedCodeMatch => ({
    line,
    pattern: host,
    why: ADDED_CODE_REASONS.endpoint,
  });

  if (patch === undefined) {
    if (released.length > MAX_WHOLE_FILE_SCAN_BYTES || rebuilt.length > MAX_WHOLE_FILE_SCAN_BYTES) {
      return { matches: [], truncated: true };
    }
    const hits: Hit[] = PATTERNS.filter(
      (pattern) => count(released, pattern.regex) > count(rebuilt, pattern.regex),
    ).map((pattern) => ({ line: undefined, pattern }));
    const endpoints = hostsIn(released)
      .filter(isNewHost)
      .map((host) => endpoint(undefined, host));
    return { matches: report(hits, endpoints), truncated: false };
  }

  const hits: Hit[] = [];
  const endpoints: AddedCodeMatch[] = [];
  let scanned = 0;
  let truncated = false;
  for (const hunk of parsePatch(patch)[0]?.hunks ?? []) {
    let line = hunk.newStart;
    let added: Array<{ line: number; text: string }> = [];
    let removed: string[] = [];
    const flush = () => {
      hits.push(...hitsInGroup(added, removed));
      for (const entry of added) {
        for (const host of hostsIn(entry.text).filter(isNewHost)) {
          endpoints.push(endpoint(entry.line, host));
        }
      }
      added = [];
      removed = [];
    };
    for (const raw of hunk.lines) {
      const text = raw.slice(1);
      if (raw.startsWith("+")) {
        if (scanned < MAX_ADDED_LINES_SCANNED) {
          added.push({ line, text });
          scanned += 1;
        } else {
          truncated = true;
        }
        line += 1;
      } else if (raw.startsWith("-")) {
        removed.push(text);
      } else if (raw.startsWith(" ")) {
        flush();
        line += 1;
      }
      // "\ No newline at end of file" belongs to neither side.
    }
    flush();
  }
  return { matches: report(hits, endpoints), truncated };
}
