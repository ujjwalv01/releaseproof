import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const coreSrcDir = path.join(root, "packages/core/src");
const docPath = path.join(root, "docs/architecture.md");

const folders = readdirSync(coreSrcDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

const sections = [...readFileSync(docPath, "utf8").matchAll(/^### `([a-z0-9-]+)\/`\r?$/gm)].map(
  (match) => match[1] as string,
);

describe("docs/architecture.md", () => {
  it("has a section for every folder in packages/core/src", () => {
    expect(folders.length).toBeGreaterThan(0);
    const missing = folders.filter((folder) => !sections.includes(folder));
    expect(missing).toEqual([]);
  });

  it("has no section for a folder that does not exist", () => {
    const extra = sections.filter((section) => !folders.includes(section));
    expect(extra).toEqual([]);
  });
});
