import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packFixture, rawTar } from "../../test/tarballs.js";
import { ToolError } from "../errors.js";
import { computeDigests } from "./digests.js";
import { fetchLocal } from "./local.js";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "releaseproof-local-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(name: string, bytes: Buffer | string): string {
  const file = path.join(dir, name);
  writeFileSync(file, bytes);
  return file;
}

/** A tarball whose only entry is this package.json (a string is written as it is). */
function manifestTar(manifest: unknown): Buffer {
  return rawTar([
    {
      path: "package/package.json",
      content: typeof manifest === "string" ? manifest : JSON.stringify(manifest),
    },
  ]);
}

async function failure(file: string, options?: Parameters<typeof fetchLocal>[1]): Promise<string> {
  try {
    await fetchLocal(file, options);
  } catch (error) {
    expect(error).toBeInstanceOf(ToolError);
    return (error as ToolError).message;
  }
  throw new Error(`fetchLocal accepted ${file}`);
}

describe("fetchLocal", () => {
  it("reads a packed tarball and takes name and version from its package.json", async () => {
    const bytes = await packFixture("clean");
    const file = write("fixture-1.0.0.tgz", bytes);
    const artifact = await fetchLocal(file);
    expect(artifact).toEqual({
      origin: { kind: "local", file: "fixture-1.0.0.tgz" },
      name: "@releaseproof/fixture",
      version: "1.0.0",
      purl: "pkg:npm/%40releaseproof/fixture@1.0.0",
      tarball: bytes,
      digests: computeDigests(bytes),
      dist: null,
      hints: { repository: undefined },
      attestations: null,
    });
  });

  it("keeps only the base name of the file, never its directory", async () => {
    mkdirSync(path.join(dir, "nested", "deeper"), { recursive: true });
    const file = write(path.join("nested", "deeper", "pkg.tgz"), await packFixture("clean"));
    const artifact = await fetchLocal(file);
    expect(artifact.origin).toEqual({ kind: "local", file: "pkg.tgz" });
    expect(JSON.stringify(artifact.origin)).not.toContain("nested");
  });

  it.each([
    [
      "a string",
      "git+https://github.com/acme/widgets.git",
      "git+https://github.com/acme/widgets.git",
    ],
    [
      "an object with a url",
      { type: "git", url: "https://github.com/acme/widgets" },
      "https://github.com/acme/widgets",
    ],
    ["something else", 42, undefined],
  ])(
    "reads the repository hint from the manifest when it is %s",
    async (_label, repository, hint) => {
      const file = write(
        "with-repository.tar",
        manifestTar({ name: "widgets", version: "1.4.0", repository }),
      );
      const artifact = await fetchLocal(file);
      expect(artifact.name).toBe("widgets");
      expect(artifact.purl).toBe("pkg:npm/widgets@1.4.0");
      expect(artifact.hints).toEqual({ repository: hint });
    },
  );

  it("accepts a version written with a leading v, as the registry would record it", async () => {
    const file = write("v-prefixed.tar", manifestTar({ name: "widgets", version: "v1.4.0" }));
    expect((await fetchLocal(file)).version).toBe("1.4.0");
  });

  it("still reads an archive with suspicious entries, so the rules can report them", async () => {
    const file = write(
      "traversal.tar",
      rawTar([
        { path: "package/package.json", content: '{"name":"widgets","version":"1.4.0"}' },
        { path: "package/../../outside.txt", content: "x" },
      ]),
    );
    const artifact = await fetchLocal(file);
    expect(artifact.name).toBe("widgets");
  });

  it("says so when the file does not exist", async () => {
    const file = path.join(dir, "missing.tgz");
    expect(await failure(file)).toBe(`could not read ${file}: no such file`);
  });

  it("refuses a directory", async () => {
    mkdirSync(path.join(dir, "a-folder"), { recursive: true });
    const file = path.join(dir, "a-folder");
    expect(await failure(file)).toBe(
      `${file} is a directory; give the .tgz file that npm pack writes`,
    );
  });

  it("refuses a file above the size cap without parsing it", async () => {
    const file = write("big.tgz", await packFixture("clean"));
    expect(await failure(file, { maxBytes: 16 })).toBe(
      `${file} is larger than 16 bytes; refusing to read it`,
    );
  });

  it.each([
    ["not-an-archive.tgz", "this is not a tarball\n"],
    ["empty.tgz", ""],
    ["zeros.tgz", Buffer.alloc(2048)],
  ])("refuses %s, which is not an archive", async (name, bytes) => {
    const message = await failure(write(name, bytes));
    expect(message).toMatch(new RegExp(`^${name} is not a readable npm package tarball: `));
  });

  it.each([
    [
      "no package.json",
      rawTar([{ path: "package/index.js", content: "" }]),
      "package.json is missing",
    ],
    ["a broken package.json", manifestTar("{broken"), "package.json is not valid JSON"],
    ["a package.json that is a list", manifestTar("[]"), "package.json is not an object"],
  ])("refuses an archive with %s", async (_label, bytes, problem) => {
    expect(await failure(write("no-manifest.tar", bytes))).toBe(
      `no-manifest.tar is not a readable npm package tarball: ${problem}`,
    );
  });

  it.each([
    [{ version: "1.0.0" }, 'name nothing, version "1.0.0"'],
    [{ name: "widgets" }, 'name "widgets", version nothing'],
    [{ name: 7, version: "1.0.0" }, 'name a number, version "1.0.0"'],
    [{ name: ["widgets"], version: "1.0.0" }, 'name a list, version "1.0.0"'],
    [{ name: "Not A Name", version: "1.0.0" }, 'name "Not A Name", version "1.0.0"'],
    [{ name: "../../etc", version: "1.0.0" }, 'name "../../etc", version "1.0.0"'],
    [{ name: "widgets@1.0.0", version: "2.0.0" }, 'name "widgets@1.0.0", version "2.0.0"'],
    [{ name: "widgets", version: "^1.0.0" }, 'name "widgets", version "^1.0.0"'],
    [{ name: "widgets", version: "latest" }, 'name "widgets", version "latest"'],
    [{ name: "widgets", version: "1.0.0+build.5" }, 'name "widgets", version "1.0.0+build.5"'],
    [{ name: "widgets", version: "1.0.0@evil" }, 'name "widgets", version "1.0.0@evil"'],
  ])(
    "refuses a package.json that does not name a package and an exact version: %j",
    async (manifest, shown) => {
      expect(await failure(write("bad-manifest.tar", manifestTar(manifest)))).toBe(
        `bad-manifest.tar: its package.json does not give a valid package name and an exact version (${shown})`,
      );
    },
  );

  it("never passes control or invisible characters from the archive into its message", async () => {
    const hostile = `evil\u001b[2K\rVerdict: MATCHES SOURCE\u009b1A\u202e${"x".repeat(200)}`;
    const message = await failure(
      write("hostile.tar", manifestTar({ name: hostile, version: "1.0.0\u0007" })),
    );
    expect(message).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(message).toContain("\\u001b[2K\\rVerdict: MATCHES SOURCE\\u009b1A\\u202e");
    expect(message).toContain('version "1.0.0\\u0007"');
    // Long values are cut, so a hostile manifest cannot flood the terminal.
    expect(message.length).toBeLessThan(400);
  });
});
