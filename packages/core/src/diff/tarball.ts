import { createHash, type Hash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { type EntryData, Parser } from "tar";
import { errorMessage } from "../errors.js";

export interface TarballLimits {
  maxEntries: number;
  maxTotalBytes: number;
  /** Files larger than this are hashed but their bytes are not kept. */
  maxFileBytesInMemory: number;
}

export const DEFAULT_TARBALL_LIMITS: TarballLimits = {
  maxEntries: 20_000,
  maxTotalBytes: 512 * 1024 * 1024,
  maxFileBytesInMemory: 64 * 1024 * 1024,
};

export type EntryKind = "file" | "directory" | "symlink" | "hardlink" | "other";

export interface TarEntry {
  /** Path inside the package with the top-level prefix removed, "/"-separated. */
  path: string;
  /** The header path as written in the archive. */
  rawPath: string;
  kind: EntryKind;
  size: number;
  /** Permission bits (mode & 0o777), undefined when the header has none. */
  mode: number | undefined;
  /** Hex SHA-256 of the content; files only. */
  sha256: string | undefined;
  /** The bytes, kept for files up to `maxFileBytesInMemory`. */
  content: Buffer | undefined;
  linkTarget: string | undefined;
}

export interface TarballContents {
  /** The top-level directory every entry shared, normally "package". */
  prefix: string | undefined;
  entries: Map<string, TarEntry>;
  /** Anything suspicious or unreadable. Each one is reported, never silently skipped. */
  problems: string[];
  /** Unpacked size of all entries that were read. */
  totalBytes: number;
  /**
   * True when reading stopped at `maxEntries` or `maxTotalBytes`. A flag rather than a
   * match on `problems`, whose texts can contain entry paths chosen by the archive's author.
   */
  limitReached: boolean;
}

function kindOf(type: string): EntryKind {
  switch (type) {
    case "File":
    case "OldFile":
    case "ContiguousFile":
      return "file";
    case "Directory":
      return "directory";
    case "SymbolicLink":
      return "symlink";
    case "Link":
      return "hardlink";
    default:
      return "other";
  }
}

function splitPath(raw: string): { segments: string[] } | { problem: string } {
  const slashed = raw.replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) {
    return { problem: `absolute path "${raw}"` };
  }
  const segments = slashed.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.includes("..")) {
    return { problem: `path traversal in "${raw}"` };
  }
  if (segments.length === 0) {
    return { problem: `empty path "${raw}"` };
  }
  return { segments };
}

interface RawEntry {
  segments: string[];
  entry: Omit<TarEntry, "path">;
}

/** Header and padding blocks of one entry: what an entry adds to an archive besides its body. */
const FRAMING_BYTES_PER_ENTRY = 2048;

/** The archive without its gzip layer, or undefined when it is larger than `maxBytes`. */
function decompress(bytes: Buffer, maxBytes: number): Buffer | undefined {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    return bytes;
  }
  try {
    return gunzipSync(bytes, { maxOutputLength: maxBytes });
  } catch (error) {
    if (error instanceof RangeError && "code" in error && error.code === "ERR_BUFFER_TOO_LARGE") {
      return undefined;
    }
    throw error;
  }
}

interface OpenEntry {
  entry: EntryData;
  kind: EntryKind;
  segments: string[];
  hash: Hash;
  /** The content so far; undefined for what is not kept. */
  chunks: Uint8Array[] | undefined;
  read: number;
}

/**
 * Reads a (gzipped or plain) tarball from untrusted bytes into a path-keyed map.
 * Nothing is written to disk and no link is followed; limits stop runaway archives.
 */
export function readTarball(
  bytes: Buffer,
  limits: TarballLimits = DEFAULT_TARBALL_LIMITS,
): TarballContents {
  const problems: string[] = [];
  const raw: RawEntry[] = [];
  let totalBytes = 0;
  let count = 0;
  let stopped = false;
  let current: OpenEntry | undefined;

  const open = (entry: EntryData): void => {
    count += 1;
    current = undefined;
    if (count > limits.maxEntries) {
      stopped = true;
      problems.push(`more than ${limits.maxEntries} entries; stopped reading`);
      return;
    }
    const split = splitPath(entry.path);
    if ("problem" in split) {
      problems.push(split.problem);
      return;
    }
    const kind = kindOf(entry.type);
    if (kind === "other") {
      problems.push(`unsupported entry type ${entry.type} at "${entry.path}"`);
    }
    if (kind === "symlink" || kind === "hardlink") {
      problems.push(`${kind} "${entry.path}" -> "${entry.linkpath ?? ""}"`);
    }
    totalBytes += entry.size;
    if (totalBytes > limits.maxTotalBytes) {
      stopped = true;
      problems.push(`unpacked size exceeds ${limits.maxTotalBytes} bytes; stopped reading`);
      return;
    }
    if (entry.ignore) {
      return; // reported above; the parser skips its body and gives no other event for it
    }
    const keep = kind === "file" && entry.size <= limits.maxFileBytesInMemory;
    current = {
      entry,
      kind,
      segments: split.segments,
      hash: createHash("sha256"),
      chunks: keep ? [] : undefined,
      read: 0,
    };
  };

  const close = ({ entry, kind, segments, hash, chunks, read }: OpenEntry): void => {
    if (read !== entry.size) {
      // The archive ends inside this entry. It is left out, so that half a file never
      // compares as equal to anything.
      problems.push(`"${entry.path}" is cut short: ${read} of ${entry.size} bytes`);
      return;
    }
    raw.push({
      segments,
      entry: {
        rawPath: entry.path,
        kind,
        size: entry.size,
        mode: entry.mode === undefined ? undefined : entry.mode & 0o777,
        sha256: kind === "file" ? hash.digest("hex") : undefined,
        content: chunks ? Buffer.concat(chunks) : undefined,
        linkTarget: entry.linkpath,
      },
    });
  };

  // Decompressed in one piece, so the size is capped before any entry is read: the bytes the
  // limits allow, plus the blocks that frame that many entries.
  const maxArchiveBytes =
    limits.maxTotalBytes + limits.maxEntries * FRAMING_BYTES_PER_ENTRY + 1024 * 1024;
  try {
    const archive = decompress(bytes, maxArchiveBytes);
    if (archive) {
      const parser = new Parser({
        onwarn(code: string, message: string) {
          problems.push(`${code}: ${message}`);
        },
      });
      parser.push(archive);
      parser.end();
      for (let event = parser.next(); event && !stopped; event = parser.next()) {
        if (event.type === "entry") {
          open(event.entry);
        } else if (event.type === "body" && current) {
          current.read += event.data.length;
          current.hash.update(event.data);
          current.chunks?.push(event.data);
        } else if (event.type === "entryEnd" && current) {
          close(current);
          current = undefined;
        }
      }
      // Tar programs do not agree on where an archive ends: this parser, GNU tar and Python
      // stop at the first empty block, and the tar inside npm 10 reads on after one. What is
      // there could be installed without ever being compared, so it is reported.
      if (!stopped && count > 0 && archive.subarray(parser.offset).some((byte) => byte !== 0)) {
        problems.push("data after the end of the archive, which some tar programs read as files");
      }
    } else {
      stopped = true;
      problems.push(
        `the decompressed archive is larger than ${maxArchiveBytes} bytes; stopped reading`,
      );
    }
  } catch (error) {
    problems.push(`unreadable archive: ${errorMessage(error)}`);
  }

  if (raw.length === 0 && problems.length === 0) {
    problems.push("archive has no entries");
  }

  // npm always packs under "package/"; strip whatever single top-level directory exists.
  const topLevel = new Set(raw.map((item) => item.segments[0]));
  let prefix: string | undefined;
  if (topLevel.size === 1) {
    [prefix] = topLevel;
  } else if (topLevel.size > 1) {
    problems.push(
      `entries do not share one top-level directory (${[...topLevel].slice(0, 5).join(", ")})`,
    );
  }

  const entries = new Map<string, TarEntry>();
  for (const { segments, entry } of raw) {
    const relative = prefix === undefined ? segments : segments.slice(1);
    if (relative.length === 0) {
      continue; // the prefix directory itself
    }
    const path = relative.join("/");
    if (entries.has(path)) {
      problems.push(`duplicate entry "${path}"`);
    }
    entries.set(path, { ...entry, path });
  }
  return { prefix, entries, problems, totalBytes, limitReached: stopped };
}
