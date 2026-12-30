import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

/** The Markdown outside fenced code blocks: links in an example are not links of the page. */
function prose(markdown: string): string {
  let fence: string | undefined;
  return markdown
    .split(/\r?\n/)
    .filter((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence) {
        if (marker?.startsWith(fence)) fence = undefined;
        return false;
      }
      fence = marker;
      return marker === undefined;
    })
    .join("\n");
}

/** Every link and image target: `[text](target)`, `![alt](target)`, `href="…"` and `src="…"`. */
function targets(markdown: string): string[] {
  const text = prose(markdown);
  return [
    ...[...text.matchAll(/\]\(\s*<?([^)\s>]+)/g)].map((match) => match[1] as string),
    ...[...text.matchAll(/\s(?:href|src)="([^"]*)"/g)].map((match) => match[1] as string),
  ];
}

describe("the README that ships in the npm package", () => {
  it("finds Markdown and HTML targets, and skips fenced examples", () => {
    const sample = [
      "[a](./docs/faq.md) ![b](https://example.com/b.png)",
      '<a href="#top"><img src="logo.svg"></a>',
      "```md",
      "[not a link](./ignored.md)",
      "```",
    ].join("\n");
    expect(targets(sample)).toEqual([
      "./docs/faq.md",
      "https://example.com/b.png",
      "#top",
      "logo.svg",
    ]);
  });

  it("points only at absolute https URLs", () => {
    // npmjs.com resolves a relative link or image against packages/cli in the repository,
    // where the docs and pictures are not, so it would lead nowhere on the package page.
    const all = targets(readme);
    expect(all.length).toBeGreaterThan(5);
    expect(all.filter((target) => !target.startsWith("https://"))).toEqual([]);
  });

  it("states the Node.js version that the manifest requires", () => {
    const required = /^>=(\d+\.\d+)\.\d+$/.exec(pkg.engines.node)?.[1];
    expect(required, `engines.node is ${pkg.engines.node}`).toBeDefined();
    expect(readme).toContain(`Node.js ${required} or newer`);
  });

  it("shows the command under the name the manifest publishes", () => {
    expect(Object.keys(pkg.bin)).toEqual([pkg.name]);
    expect(readme).toContain(`npx ${pkg.name} check `);
  });
});
