// Builds the releaseproof website into website/dist: the Markdown in docs/, the root README,
// CONTRIBUTING and SECURITY, and the CLI changelog, styled like an old printed manual.
//
// The Markdown stays the single source. Nothing here repeats what the docs say, so the tests
// that keep docs/ in sync with the code keep the site in sync too. Pages ship no JavaScript
// and load nothing from other hosts (see CONTENT_SECURITY_POLICY), and the build fails on a
// link or anchor that points nowhere.

import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Marked } from "marked";

export const REPOSITORY = "https://github.com/ujjwalv01/releaseproof";
export const SITE_URL = "https://ujjwalv01.github.io/releaseproof/";
/** What search results and shared links call the home page. */
export const HOME_TITLE = "Verify an npm package matches its source · releaseproof";
/** The picture of a shared link, rendered from images/share.svg: previews do not show SVG. */
export const SHARE_IMAGE = {
  file: "images/share.png",
  width: 1200,
  height: 630,
  alt: "releaseproof: does this npm package match its source code? A check of sigstore@5.0.0 found 9 identical files, 0 changed. Verdict: MATCHES SOURCE.",
};
export const SPONSOR_URL = "https://github.com/sponsors/ujjwalv01";
/** Proves to Google Search Console who owns the site. Google checks again, so it must stay. */
export const GOOGLE_VERIFICATION_FILE = "google0b4ac7ac2a6bfeb4.html";
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, "..");

/**
 * The stylesheet with a fingerprint of its contents. Browsers keep style.css for a while, and a
 * new page with the old styles can look broken; a changed stylesheet has a new address instead.
 */
export const STYLESHEET = `style.css?v=${createHash("sha256")
  .update(readFileSync(path.join(HERE, "style.css")))
  .digest("hex")
  .slice(0, 12)}`;

/**
 * The groups of the menu, each named after the heading it has on a phone, with the page it
 * starts at. A group goes on until the next one starts.
 */
export const MENU_GROUPS = [
  { heading: "Start here", first: "index.html" },
  { heading: "Reference", first: "rules.html" },
  { heading: "Project", first: "architecture.html" },
];

/**
 * Every page of the site, in menu order. `source` is relative to the repository root. A new
 * Markdown file in docs/ must be added here; a test fails until it is.
 */
export const PAGES = [
  { source: "README.md", output: "index.html", label: "Home" },
  { source: "docs/faq.md", output: "faq.html", label: "FAQ" },
  { source: "docs/troubleshooting.md", output: "troubleshooting.html", label: "Troubleshooting" },
  { source: "docs/rules.md", output: "rules.html", label: "Rules" },
  { source: "docs/policy.md", output: "policy.html", label: "Policy file" },
  { source: "docs/json-report.md", output: "json-report.html", label: "JSON report" },
  { source: "docs/vsa.md", output: "vsa.html", label: "Verification summary" },
  {
    source: "docs/real-world-results.md",
    output: "real-world-results.html",
    label: "Results",
  },
  { source: "docs/architecture.md", output: "architecture.html", label: "Code map" },
  { source: "docs/design-rebuild.md", output: "design-rebuild.html", label: "Design: rebuild" },
  { source: "docs/design-action.md", output: "design-action.html", label: "Design: Action" },
  { source: "docs/spike-npm.md", output: "spike-npm.html", label: "npm notes" },
  { source: "CONTRIBUTING.md", output: "contributing.html", label: "Contributing" },
  { source: "SECURITY.md", output: "security.html", label: "Security" },
  { source: "packages/cli/CHANGELOG.md", output: "changelog.html", label: "What's new" },
];

/** No scripts, no other hosts, no forms: the pages are documents and nothing else. */
export const CONTENT_SECURITY_POLICY =
  "default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'";

const ABSOLUTE_URL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const RULE_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/**
 * The anchor GitHub gives a heading, so links written for GitHub work on the site as well.
 * Same rule as headingSlugs() in packages/core/src/docs-links.test.ts.
 */
export function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

function uniqueSlugger() {
  const seen = new Set();
  return (text) => {
    const base = slugify(text);
    let slug = base;
    for (let suffix = 1; seen.has(slug); suffix++) {
      slug = `${base}-${suffix}`;
    }
    seen.add(slug);
    return slug;
  };
}

const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };

/** The text a reader sees in inline tokens: code spans and link texts included, HTML dropped. */
function plainText(tokens) {
  return tokens
    .map((token) => {
      if (token.type === "html") {
        return "";
      }
      if (Array.isArray(token.tokens)) {
        return plainText(token.tokens);
      }
      return typeof token.text === "string" ? token.text : "";
    })
    .join("")
    .replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity]);
}

export function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function isDirectoryIn(root) {
  return (file) => {
    try {
      return statSync(path.join(root, file)).isDirectory();
    } catch {
      return false;
    }
  };
}

/**
 * Where a relative link in `source` (a repository-relative path) points on the site: the page
 * made from the target, or the file on GitHub when the site has no page for it. Absolute URLs
 * and in-page anchors are kept as they are.
 */
export function rewriteHref(href, source, { pages = PAGES, root = ROOT } = {}) {
  if (href === "" || href.startsWith("#") || ABSOLUTE_URL.test(href)) {
    return href;
  }
  const hashAt = href.indexOf("#");
  const rawPath = hashAt === -1 ? href : href.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : href.slice(hashAt);
  const target = path.posix
    .normalize(
      path.posix.join(path.posix.dirname(source), decodeURIComponent(rawPath.split("?")[0])),
    )
    .replace(/\/+$/, "");
  if (target === ".." || target.startsWith("../")) {
    throw new Error(`${source}: the link ${href} points outside the repository`);
  }
  if (target === "." || target === "") {
    return `${REPOSITORY}${hash}`;
  }
  const page = pages.find((candidate) => candidate.source === target);
  if (page) {
    return `${page.output}${hash}`;
  }
  const kind = isDirectoryIn(root)(target) ? "tree" : "blob";
  return `${REPOSITORY}/${kind}/main/${target.split("/").map(encodeURIComponent).join("/")}${hash}`;
}

/**
 * The repository path of an image a Markdown file shows with a relative `src`, so the site
 * can copy it next to the pages and keep the same relative `src`. Absolute URLs stay as they
 * are; a path outside the repository is an error.
 */
export function imagePath(src, source) {
  if (ABSOLUTE_URL.test(src)) {
    return undefined;
  }
  const target = path.posix.normalize(
    path.posix.join(path.posix.dirname(source), decodeURIComponent(src.split(/[?#]/)[0] ?? "")),
  );
  if (target === "." || target === ".." || target.startsWith("../") || target.startsWith("/")) {
    throw new Error(`${source}: the image ${src} points outside the repository`);
  }
  return target;
}

/**
 * Markdown to HTML with GitHub's heading anchors, links rewritten for the site, tables in a
 * scrolling wrapper with each cell labelled by its column, and an anchor on every rule id in a rule table ("Id" in the first header
 * cell), so `rules.html#dependency-added` points at its row.
 */
export function renderMarkdown(markdown, source, options = {}) {
  const slug = uniqueSlugger();
  const headings = Array.isArray(options.headings) ? options.headings : undefined;
  const marked = new Marked({
    gfm: true,
    walkTokens(token) {
      if (token.type === "link") {
        token.href = rewriteHref(token.href, source, options);
      }
      if (token.type === "image") {
        // Pages are written flat into the site root, so a repository path is the site path.
        const target = imagePath(token.href, source);
        if (target !== undefined) {
          token.href = target;
          options.images?.add(target);
        }
      }
      if (token.type === "table") {
        // Each cell carries its column's heading: on phones a row is shown as a card, with
        // the heading in front of every value (see style.css).
        const labels = token.header.map((cell) => plainText(cell.tokens));
        for (const row of token.rows) {
          row.forEach((cell, column) => {
            cell.label = labels[column] ?? "";
          });
        }
      }
      if (token.type === "table" && plainText(token.header[0]?.tokens ?? []) === "Id") {
        for (const row of token.rows) {
          for (const cell of row[0]?.tokens ?? []) {
            if (cell.type === "codespan" && RULE_ID.test(cell.text)) {
              cell.ruleId = true;
            }
          }
        }
      }
    },
    renderer: {
      heading({ tokens, depth }) {
        const text = plainText(tokens);
        const id = escapeHtml(slug(text));
        if (depth === 2 && headings) {
          headings.push({ id, text });
        }
        return `<h${depth} id="${id}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
      },
      tablecell(token) {
        const tag = token.header ? "th" : "td";
        const align = token.align ? ` align="${token.align}"` : "";
        const label = token.header ? "" : ` data-label="${escapeHtml(token.label ?? "")}"`;
        return `<${tag}${align}${label}>${this.parser.parseInline(token.tokens)}</${tag}>\n`;
      },
      codespan(token) {
        // Rule ids match RULE_ID, so they need no escaping.
        return token.ruleId ? `<code id="${token.text}">${token.text}</code>` : false;
      },
    },
  });
  return marked
    .parse(markdown)
    .replaceAll("<table>", '<div class="table-wrap"><table>')
    .replaceAll("</table>", "</table></div>");
}

const GITHUB_ONLY_START = "<!-- github-only:start -->";
const GITHUB_ONLY_END = "<!-- github-only:end -->";

/**
 * The Markdown without the parts that are for GitHub only: everything from a line that is
 * `<!-- github-only:start -->` to the next line that is `<!-- github-only:end -->`. The
 * README keeps its badges and buttons there. They are images from other hosts, which the
 * pages must not load, and the site has its own header and menu for what they link to.
 */
export function withoutGithubOnly(markdown, source) {
  const kept = [];
  let openedAt = 0;
  markdown.split(/\r?\n/).forEach((line, index) => {
    const marker = line.trim();
    if (marker === GITHUB_ONLY_START) {
      if (openedAt) {
        throw new Error(`${source}:${index + 1}: github-only:start inside a github-only part`);
      }
      openedAt = index + 1;
    } else if (marker === GITHUB_ONLY_END) {
      if (!openedAt) {
        throw new Error(`${source}:${index + 1}: github-only:end without a start`);
      }
      openedAt = 0;
    } else if (!openedAt) {
      kept.push(line);
    }
  });
  if (openedAt) {
    throw new Error(`${source}:${openedAt}: github-only:start without an end`);
  }
  return kept.join("\n");
}

/** Puts `snippet` after the `<h2>` with this id, or at the top when the heading is gone. */
function afterHeading(html, id, snippet) {
  const heading = new RegExp(`<h2 id="${id}">[\\s\\S]*?</h2>\\n?`);
  return heading.test(html)
    ? html.replace(heading, (match) => `${match}${snippet}`)
    : `${snippet}${html}`;
}

const HOW_IT_WORKS = `<figure class="diagram">
<picture>
<source media="(min-width: 700px)" srcset="images/how-it-works-wide.svg" width="900" height="242">
<img src="images/how-it-works.svg" width="360" height="742" alt="How it works: 1. fetch the tarball and its attestations from the npm registry; 2. verify the provenance against the Sigstore trust root; 3. rebuild from the certified commit in Docker, with no network for the build step; 4. compare the release and the rebuild file by file; 5. graded rules decide: MATCHES SOURCE (exit code 0), DIFFERS FROM SOURCE (exit code 1) or COULD NOT VERIFY (exit code 2, never safe).">
</picture>
<figcaption>How a check works, step by step</figcaption>
</figure>
`;

/** The home page gets the diagram inside the README. Its other pictures are the README's own. */
function decorateHome(body) {
  return afterHeading(body, "what-releaseproof-does", HOW_IT_WORKS);
}

const PROJECT_LINKS = [
  [REPOSITORY, "Source code on GitHub"],
  ["https://www.npmjs.com/package/releaseproof", "releaseproof on npm"],
  ["https://github.com/marketplace/actions/releaseproof-check", "GitHub Action"],
  [`${REPOSITORY}/issues`, "Report a problem"],
];

const RELATED_LINKS = [
  ["https://www.sigstore.dev/", "Sigstore"],
  ["https://docs.npmjs.com/generating-provenance-statements", "npm provenance"],
  ["https://slsa.dev/", "SLSA"],
  ["https://openssf.org/", "OpenSSF"],
];

function link([href, text]) {
  return `<a href="${href}">${escapeHtml(text)}</a>`;
}

export const MIN_TOC_SECTIONS = 3;

function renderTocLinks(headings) {
  return headings
    .map(({ id, text }) => `<li><a href="#${id}">${escapeHtml(text)}</a></li>`)
    .join("\n");
}

/** Public absolute URL for a page output, using the root URL for index.html. */
export function pageUrl(page) {
  return page.output === "index.html" ? SITE_URL : `${SITE_URL}${page.output}`;
}

export function renderSitemap(pages = PAGES) {
  const urls = pages
    .map((page) => `  <url>\n    <loc>${escapeHtml(pageUrl(page))}</loc>\n  </url>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

export function renderRobotsTxt() {
  return `User-agent: *\nAllow: /\n\nSitemap: ${SITE_URL}sitemap.xml\n`;
}

/** The links of the menu in their groups. On a wide screen the groups are not shown. */
function renderMenu(pages, current, base) {
  const starts = MENU_GROUPS.map(({ first }) => pages.findIndex((item) => item.output === first));
  return MENU_GROUPS.map(({ heading }, index) => {
    const links = pages
      .slice(starts[index], starts[index + 1])
      .map((item) => {
        const mark = item === current ? ' aria-current="page"' : "";
        return `<li><a href="${base}${item.output}"${mark}>${escapeHtml(item.label)}</a></li>`;
      })
      .join("\n");
    return `<div class="menu-group">\n<p class="menu-heading">${heading}</p>\n<ul>\n${links}\n</ul>\n</div>`;
  }).join("\n");
}

/** One page of the site: header, menu, the rendered Markdown and a sidebar of boxes. */
export function renderPage({ page, body, site, headings = [], base = "" }) {
  const isHome = page.output === "index.html";
  const title = isHome ? HOME_TITLE : `${page.label} · releaseproof`;
  const description = isHome
    ? "releaseproof verifies that an npm release matches its source: it rebuilds the package from the certified commit and compares the two, file by file."
    : `releaseproof documentation: ${page.label}`;
  const canonicalUrl = page.source ? pageUrl(page) : undefined;
  const menu = renderMenu(site.pages, page, base);
  const hasToc = headings.length >= MIN_TOC_SECTIONS;
  const tocItems = hasToc ? renderTocLinks(headings) : "";
  const mobileToc = hasToc
    ? `<details class="toc-mobile">\n<summary>On this page</summary>\n<nav aria-label="On this page">\n<ul>\n${tocItems}\n</ul>\n</nav>\n</details>\n`
    : "";
  const sidebarToc = hasToc
    ? `<section class="box toc-sidebar">\n<h2 class="caption">On this page</h2>\n<nav aria-label="On this page">\n<ul>\n${tocItems}\n</ul>\n</nav>\n</section>\n`
    : "";
  const built = site.commit
    ? ` · built from <a href="${REPOSITORY}/commit/${site.commit}">${site.commit.slice(0, 7)}</a>`
    : "";
  const ogUrlMeta = canonicalUrl
    ? `<meta property="og:url" content="${escapeHtml(canonicalUrl)}">\n`
    : "";
  const robotsMeta = page.source ? "" : '<meta name="robots" content="noindex">\n';
  const canonicalLink = canonicalUrl
    ? `<link rel="canonical" href="${escapeHtml(canonicalUrl)}">\n`
    : "";
  const editLink = page.source
    ? `\n<p class="edit-link"><a href="${REPOSITORY}/edit/main/${page.source}">Edit this page on GitHub</a></p>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}">
<meta name="description" content="${escapeHtml(description)}">
${robotsMeta}<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
${ogUrlMeta}<meta property="og:type" content="website">
<meta property="og:site_name" content="releaseproof">
<meta property="og:image" content="${SITE_URL}${SHARE_IMAGE.file}">
<meta property="og:image:width" content="${SHARE_IMAGE.width}">
<meta property="og:image:height" content="${SHARE_IMAGE.height}">
<meta property="og:image:alt" content="${escapeHtml(SHARE_IMAGE.alt)}">
<meta name="twitter:card" content="summary_large_image">
<title>${escapeHtml(title)}</title>
${canonicalLink}<link rel="icon" href="${base}images/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="${base}${STYLESHEET}">
</head>
<body>
<a class="skip" href="#content">Skip to the content</a>
<div class="page">
<header class="masthead">
<a class="brand" href="${base}index.html"><img src="${base}images/favicon.svg" width="44" height="44" alt=""><span class="brand-name">releaseproof</span></a>
<p class="tagline">Verify that an npm release matches its source before you trust it</p>
<button class="menu-button" type="button" popovertarget="site-menu"><svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M3 5.5h14M3 10h14M3 14.5h14"/></svg>Menu</button>
</header>
<nav class="menu" id="site-menu" aria-label="Site" popover>
${menu}
</nav>
<div class="layout">
<main id="content" class="box content" tabindex="-1">
${mobileToc}${body}${editLink}
</main>
<aside class="sidebar" aria-label="About the project">
${sidebarToc}<section class="box">
<h2 class="caption">About</h2>
<ul>
<li>Version <a href="${base}changelog.html">${escapeHtml(site.version)}</a></li>
<li><a href="${base}rules.html">${site.ruleCount} rules</a> with graded severity</li>
<li>MIT licensed, no telemetry</li>
</ul>
</section>
<section class="box">
<h2 class="caption">Links</h2>
<ul>
${PROJECT_LINKS.map((item) => `<li>${link(item)}</li>`).join("\n")}
</ul>
</section>
<section class="box">
<h2 class="caption">Support the project</h2>
<p>releaseproof is free and open source. Sponsoring pays for the time spent on it.</p>
<p><a class="sponsor-button" href="${SPONSOR_URL}"><span aria-hidden="true">♥</span> Sponsor on GitHub</a></p>
</section>
</aside>
</div>
<footer class="site-footer">
<p>Related: ${RELATED_LINKS.map(link).join(" · ")}</p>
<p>releaseproof ${escapeHtml(site.version)} · MIT licensed${built}</p>
</footer>
</div>
</body>
</html>
`;
}

/**
 * Problems with the links of the built pages: a relative `href` or `src` whose file does not
 * exist, an anchor that no element on the target page has, or an id used twice on a page.
 * `pages` maps file names to HTML; `exists` says whether another file (CSS, images) exists.
 */
export function checkLinks(pages, exists) {
  const problems = [];
  const ids = new Map();
  for (const [file, html] of pages) {
    const found = [...html.matchAll(/\sid="([^"]*)"/g)].map((match) => match[1]);
    for (const id of new Set(found.filter((id, index) => found.indexOf(id) !== index))) {
      problems.push(`${file}: the id "${id}" is used more than once`);
    }
    ids.set(file, new Set(found));
  }
  for (const [file, html] of pages) {
    for (const [, attribute, value] of html.matchAll(/\s(href|src|srcset)="([^"]*)"/g)) {
      const url = value.replaceAll("&amp;", "&");
      // Absolute URLs — including each page's own <link rel="canonical" href="..."> — are skipped
      // here; internal navigation uses relative hrefs and canonical URLs are verified against PAGES.
      if (ABSOLUTE_URL.test(url)) {
        continue;
      }
      const hashAt = url.indexOf("#");
      const target = (hashAt === -1 ? url : url.slice(0, hashAt)).replace(/\?.*$/, "") || file;
      const anchor = hashAt === -1 ? "" : decodeURIComponent(url.slice(hashAt + 1));
      if (!pages.has(target) && !exists(target)) {
        problems.push(`${file}: ${attribute}="${value}" points to a missing file`);
      } else if (anchor && !ids.get(target)?.has(anchor)) {
        problems.push(`${file}: ${attribute}="${value}" points to a missing anchor`);
      }
    }
  }
  return problems;
}

function readVersion(root) {
  return JSON.parse(readFileSync(path.join(root, "packages/cli/package.json"), "utf8")).version;
}

/** The README states the rule count, and a core test keeps it equal to the rule sources. */
function readRuleCount(root) {
  const count = /^- (\d+) rules with graded severity/m.exec(
    readFileSync(path.join(root, "README.md"), "utf8"),
  )?.[1];
  if (!count) {
    throw new Error('README.md no longer says "- <n> rules with graded severity"');
  }
  return Number(count);
}

export function renderNotFoundPage(site) {
  const base = new URL(SITE_URL).pathname;
  const body = `<h1>Page not found</h1>\n<p>This page does not exist. It may have been moved or renamed.</p>\n<p><a href="${base}">Go to the home page</a>, or choose a page from the menu above.</p>`;
  return renderPage({
    page: { output: "404.html", label: "Page not found" },
    body,
    site,
    base,
  });
}

/** Builds every page into `outDir`. Throws, writing nothing more, when a link is broken. */
export function build({
  root = ROOT,
  outDir = path.join(HERE, "dist"),
  commit = process.env.GITHUB_SHA,
} = {}) {
  const site = {
    pages: PAGES,
    version: readVersion(root),
    ruleCount: readRuleCount(root),
    commit: /^[0-9a-f]{40}$/.test(commit ?? "") ? commit : undefined,
  };
  const html = new Map();
  // Images the Markdown shows from the repository (such as the README's demo GIF).
  const images = new Set();
  for (const page of PAGES) {
    const markdown = withoutGithubOnly(
      readFileSync(path.join(root, page.source), "utf8"),
      page.source,
    );
    const headings = [];
    const rendered = renderMarkdown(markdown, page.source, { root, headings, images });
    const body = page.output === "index.html" ? decorateHome(rendered) : rendered;
    html.set(page.output, renderPage({ page, body, site, headings }));
  }
  const assets = [
    "style.css",
    GOOGLE_VERIFICATION_FILE,
    // The JSON schema of releaseproof.json; policy files point their "$schema" at it.
    ...readdirSync(path.join(HERE, "schema")).map((f) => `schema/${f}`),
    ...readdirSync(path.join(HERE, "images")).map((f) => `images/${f}`),
  ];
  const problems = checkLinks(
    html,
    (file) => assets.includes(file) || (images.has(file) && existsSync(path.join(root, file))),
  );
  if (problems.length > 0) {
    throw new Error(`The website has broken links:\n${problems.join("\n")}`);
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(path.join(outDir, "images"), { recursive: true });
  for (const [file, contents] of html) {
    writeFileSync(path.join(outDir, file), contents);
  }
  writeFileSync(path.join(outDir, "404.html"), renderNotFoundPage(site));
  writeFileSync(path.join(outDir, "sitemap.xml"), renderSitemap(PAGES));
  writeFileSync(path.join(outDir, "robots.txt"), renderRobotsTxt());
  for (const asset of assets) {
    mkdirSync(path.dirname(path.join(outDir, asset)), { recursive: true });
    copyFileSync(path.join(HERE, asset), path.join(outDir, asset));
  }
  for (const image of images) {
    mkdirSync(path.dirname(path.join(outDir, image)), { recursive: true });
    copyFileSync(path.join(root, image), path.join(outDir, image));
  }
  return { outDir, pages: [...html.keys()] };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { outDir, pages } = build();
  if (!existsSync(path.join(outDir, "index.html"))) {
    throw new Error("index.html was not written");
  }
  console.log(`website: ${pages.length} pages in ${path.relative(process.cwd(), outDir) || "."}`);
}
