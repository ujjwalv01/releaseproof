import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { Header } from "tar";
import { describe, expect, it } from "vitest";
import { fixtureDir, listFiles, packFixture, rawTar } from "../../test/tarballs.js";
import { readTarball } from "./tarball.js";

/** A PAX header with one record, or a GNU long name: they describe the entry after them. */
function meta(
  type: "ExtendedHeader" | "GlobalExtendedHeader" | "NextFileHasLongPath",
  body: string,
) {
  const header = Buffer.alloc(512);
  new Header({ path: "meta", type, size: body.length, mode: 0o644, mtime: new Date(0) }).encode(
    header,
    0,
  );
  const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
  padded.write(body, "latin1");
  return Buffer.concat([header, padded]);
}

function pax(
  key: string,
  value: string,
  type: "ExtendedHeader" | "GlobalExtendedHeader" = "ExtendedHeader",
) {
  // "<length> key=value\n", where the length counts its own digits.
  const rest = ` ${key}=${value}\n`;
  let length = rest.length;
  while (length !== rest.length + String(length).length) {
    length = rest.length + String(length).length;
  }
  return meta(type, `${length}${rest}`);
}

const gnuLongName = (name: string) => meta("NextFileHasLongPath", `${name}\0`);

describe("readTarball", () => {
  it("reads the clean fixture: paths, hashes, content, prefix", async () => {
    const contents = readTarball(await packFixture("clean"));
    expect(contents.problems).toEqual([]);
    expect(contents.prefix).toBe("package");
    expect([...contents.entries.keys()].sort()).toEqual(listFiles(fixtureDir("clean")));

    const index = contents.entries.get("index.js");
    const bytes = readFileSync(path.join(fixtureDir("clean"), "index.js"));
    expect(index?.kind).toBe("file");
    expect(index?.size).toBe(bytes.length);
    expect(index?.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(index?.content?.equals(bytes)).toBe(true);
    expect(index?.mode).toBe(0o644);
    expect(contents.totalBytes).toBeGreaterThan(0);
  });

  it("reads uncompressed archives too and strips any single top-level directory", () => {
    const contents = readTarball(
      rawTar([
        { path: "pkg/a.txt", content: "a" },
        { path: "pkg/b/c.txt", content: "c" },
      ]),
    );
    expect(contents.prefix).toBe("pkg");
    expect([...contents.entries.keys()]).toEqual(["a.txt", "b/c.txt"]);
    expect(contents.problems).toEqual([]);
  });

  it("reports absolute paths and path traversal instead of using them", () => {
    const contents = readTarball(
      rawTar([
        { path: "package/ok.txt", content: "ok" },
        { path: "/etc/passwd", content: "x" },
        { path: "package/../../escape.txt", content: "x" },
      ]),
    );
    expect([...contents.entries.keys()]).toEqual(["ok.txt"]);
    expect(contents.problems).toEqual([
      'absolute path "/etc/passwd"',
      'path traversal in "package/../../escape.txt"',
    ]);
  });

  it("keeps links as entries but flags them; npm never packs links", () => {
    const contents = readTarball(
      rawTar([
        { path: "package/real.txt", content: "x" },
        { path: "package/link.txt", type: "SymbolicLink", linkpath: "/etc/passwd" },
        { path: "package/hard.txt", type: "Link", linkpath: "package/real.txt" },
      ]),
    );
    expect(contents.entries.get("link.txt")).toMatchObject({
      kind: "symlink",
      linkTarget: "/etc/passwd",
    });
    expect(contents.entries.get("hard.txt")?.kind).toBe("hardlink");
    expect(contents.problems).toEqual([
      'symlink "package/link.txt" -> "/etc/passwd"',
      'hardlink "package/hard.txt" -> "package/real.txt"',
    ]);
  });

  it("flags unsupported entry types, duplicates and mixed top-level directories", () => {
    const contents = readTarball(
      rawTar([
        { path: "package/a.txt", content: "1" },
        { path: "package/a.txt", content: "2" },
        { path: "other/b.txt", content: "3" },
        { path: "package/fifo", type: "FIFO" },
      ]),
    );
    expect(contents.prefix).toBeUndefined();
    expect(contents.problems).toEqual(
      expect.arrayContaining([
        'unsupported entry type FIFO at "package/fifo"',
        "entries do not share one top-level directory (package, other)",
        'duplicate entry "package/a.txt"',
      ]),
    );
    // The later duplicate wins, as tar extraction would do.
    expect(contents.entries.get("package/a.txt")?.content?.toString()).toBe("2");
  });

  it("stops at the entry and size limits and says so", () => {
    const many = rawTar(
      Array.from({ length: 5 }, (_, i) => ({ path: `package/${i}.txt`, content: "x" })),
    );
    const limited = readTarball(many, {
      maxEntries: 3,
      maxTotalBytes: 1024,
      maxFileBytesInMemory: 1024,
    });
    expect(limited.entries.size).toBe(3);
    expect(limited.problems).toEqual(["more than 3 entries; stopped reading"]);
    expect(limited.limitReached).toBe(true);

    const big = rawTar([
      { path: "package/a.bin", content: Buffer.alloc(600) },
      { path: "package/b.bin", content: Buffer.alloc(600) },
    ]);
    const sized = readTarball(big, {
      maxEntries: 100,
      maxTotalBytes: 1000,
      maxFileBytesInMemory: 1024,
    });
    expect([...sized.entries.keys()]).toEqual(["a.bin"]);
    expect(sized.problems).toEqual(["unpacked size exceeds 1000 bytes; stopped reading"]);
    expect(sized.limitReached).toBe(true);

    // Under the limits nothing stops, whatever the entries are called.
    const named = readTarball(rawTar([{ path: "package/x; stopped reading", content: "x" }]));
    expect(named.limitReached).toBe(false);
  });

  it("hashes but does not keep files above the in-memory limit", () => {
    const content = Buffer.alloc(2000, 7);
    const contents = readTarball(rawTar([{ path: "package/big.bin", content }]), {
      maxEntries: 100,
      maxTotalBytes: 1_000_000,
      maxFileBytesInMemory: 1000,
    });
    const entry = contents.entries.get("big.bin");
    expect(entry?.content).toBeUndefined();
    expect(entry?.sha256).toBe(createHash("sha256").update(content).digest("hex"));
    expect(contents.problems).toEqual([]);
  });

  it("reports garbage or empty input as a problem with no entries", () => {
    for (const bytes of [Buffer.from("definitely not a tarball, just text"), Buffer.alloc(0)]) {
      const contents = readTarball(bytes);
      expect(contents.entries.size).toBe(0);
      expect(contents.problems).toEqual(["TAR_BAD_ARCHIVE: Unrecognized archive format"]);
    }
  });

  it("reports entries after an empty block, which npm 10 would install", () => {
    const end = Buffer.alloc(1024);
    const visible = rawTar([{ path: "package/a.js", content: "a" }]).subarray(0, -end.length);
    const hidden = rawTar([{ path: "package/hidden.js", content: "h" }]);
    const contents = readTarball(gzipSync(Buffer.concat([visible, end.subarray(512), hidden])));
    expect([...contents.entries.keys()]).toEqual(["a.js"]);
    expect(contents.problems).toEqual([
      "data after the end of the archive, which some tar programs read as files",
    ]);
  });

  it("accepts any amount of empty padding after the archive", () => {
    const archive = rawTar([{ path: "package/a.js", content: "a" }]);
    for (const padding of [0, 512, 10_240, 100]) {
      const contents = readTarball(Buffer.concat([archive, Buffer.alloc(padding)]));
      expect(contents.problems).toEqual([]);
    }
  });

  // Each of these moves the place where the next header is read, or names the file twice. Tar
  // programs disagree about them, so none may pass as a readable archive.
  it.each([
    ["two PAX headers for one entry", [pax("size", "1"), pax("path", "package/b.js")]],
    ["a GNU long name after a PAX header", [pax("size", "1"), gnuLongName("package/b.js")]],
    ["a size in a global PAX header", [pax("size", "1", "GlobalExtendedHeader")]],
    ["a PAX size of Infinity", [pax("size", "Infinity")]],
    ["a PAX size with an exponent", [pax("size", "1e0")]],
    ["a hexadecimal PAX size", [pax("size", "0x1")]],
    ["a negative PAX size", [pax("size", "-1")]],
  ])("refuses to guess about %s", (_, meta) => {
    const file = rawTar([{ path: "package/a.js", content: "a" }]);
    const contents = readTarball(Buffer.concat([...meta, file]));
    expect(contents.problems.join()).toContain("unreadable archive: TAR_BAD_ARCHIVE");
  });

  it("uses a PAX path and size that are clear", () => {
    const file = rawTar([{ path: "package/a.js", content: "a" }]);
    const contents = readTarball(
      Buffer.concat([pax("path", `package/${"d/".repeat(80)}b.js`), file]),
    );
    expect([...contents.entries.keys()]).toEqual([`${"d/".repeat(80)}b.js`]);
    expect(contents.problems).toEqual([]);
  });

  it("leaves out a file that the archive cuts short", () => {
    const whole = rawTar([
      { path: "package/a.js", content: "a" },
      { path: "package/b.js", content: "b".repeat(600) },
    ]);
    const contents = readTarball(whole.subarray(0, 512 * 3 + 100));
    expect([...contents.entries.keys()]).toEqual(["a.js"]);
    expect(contents.problems.join()).toContain('"package/b.js" is cut short: 100 of 600 bytes');
  });

  it("reports an entry of an unknown type instead of skipping it", () => {
    const archive = rawTar([{ path: "package/a.js", content: "a" }]);
    archive.write("Z", 156, "latin1");
    archive.fill(" ", 148, 156);
    const sum = archive.subarray(0, 512).reduce((total, byte) => total + byte, 0);
    archive.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
    expect(readTarball(archive).problems.join()).toContain("unsupported entry type");
  });

  it("stops a compressed archive that is larger than the limits allow", () => {
    const bomb = gzipSync(Buffer.alloc(3 * 1024 * 1024));
    const contents = readTarball(bomb, {
      maxEntries: 10,
      maxTotalBytes: 1024,
      maxFileBytesInMemory: 1024,
    });
    expect(contents.entries.size).toBe(0);
    expect(contents.limitReached).toBe(true);
    expect(contents.problems.join()).toMatch(/decompressed archive is larger than \d+ bytes/);
  });

  it("reports a damaged gzip stream", () => {
    const damaged = gzipSync(rawTar([{ path: "package/a.js", content: "a" }])).subarray(0, 60);
    expect(readTarball(damaged).problems.join()).toContain("unreadable archive");
  });
});
