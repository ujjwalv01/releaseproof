<div align="center">

<!-- github-only:start -->
<img src="website/images/favicon.svg" alt="" width="84" height="84">
<!-- github-only:end -->

# releaseproof

**Verify every npm release matches its source before you approve it.**

releaseproof rebuilds a release from the commit that its provenance names<br>
and compares the result with the package on the registry, file by file.

<!-- github-only:start -->
[![npm version](https://img.shields.io/npm/v/releaseproof?style=flat-square&label=npm&color=6f3d17)](https://www.npmjs.com/package/releaseproof)
[![CI status](https://img.shields.io/github/actions/workflow/status/ujjwalv01/releaseproof/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/ujjwalv01/releaseproof/actions/workflows/ci.yml)
[![Node.js version](https://img.shields.io/node/v/releaseproof?style=flat-square&label=node)](https://nodejs.org/)
[![MIT license](https://img.shields.io/badge/license-MIT-6c5847?style=flat-square)](./LICENSE)

<a href="#get-started"><img alt="Get started" src="https://img.shields.io/badge/Get%20started-6f3d17?style=for-the-badge" height="40"></a>
<a href="https://ujjwalv01.github.io/releaseproof/"><img alt="Documentation" src="https://img.shields.io/badge/Documentation-6c5847?style=for-the-badge" height="40"></a>
<a href="https://github.com/sponsors/ujjwalv01"><img alt="Sponsor the project" src="https://img.shields.io/badge/Sponsor-8a3b12?style=for-the-badge&logo=githubsponsors&logoColor=white" height="40"></a>
<!-- github-only:end -->

![The report of a real check of sigstore@5.0.0: provenance VERIFIED, rebuild OK in 28 seconds, 9 files identical, no findings, verdict MATCHES SOURCE, exit code 0](./docs/images/hero.svg)

<sub>A real check of `sigstore@5.0.0`, run by this repository's CI. The picture shows the report it printed, word for word.</sub>

</div>

> Early release (0.x). The verdicts are deterministic and fail closed, but expect rough
> edges; please [report](https://github.com/ujjwalv01/releaseproof/issues) packages it
> cannot rebuild.

## What releaseproof does

You name a package and a version. releaseproof then:

1. **Fetches** the release and its attestations from the registry.
2. **Verifies** the provenance against the Sigstore trust root. The commit it trusts is the
   one the certificate names, not the one the build claims.
3. **Rebuilds** the package from that commit in a clean Docker container. The build step has
   no network.
4. **Compares** the release with the rebuild, file by file.
5. **Decides** with graded rules that look for what attackers add: install scripts, new
   dependencies, unexpected files (such as `.vscode/` or `.claude/`), binaries, and
   provenance that points to the wrong repository or workflow.

The answer is one of three verdicts, with an exit code that a script can read. No LLM, no
API key, no server. Same input, same answer, every time.

## Get started

You need Node.js 22.12 or newer and Docker. There is nothing to install:

```sh
npx releaseproof check sigstore@5.0.0
```

Put your own package and version in place of `sigstore@5.0.0`. The first run pulls a Docker
image, so it can take a few minutes. Without Docker, add `--no-rebuild` for
[a first look](./docs/faq.md#can-i-run-a-check-without-docker---no-rebuild): the provenance
is verified and the rules that need no rebuild run, but nothing is compared with the source.

![A real run of npx releaseproof check sigstore@5.0.0: provenance verified, rebuilt in Docker, 9 files identical, verdict MATCHES SOURCE, exit code 0](./docs/demo.gif)

To check every release of your own package, add the [GitHub Action](#github-action) to your
release workflow. If a first run does not end the way you expect, the [FAQ](./docs/faq.md)
and the [troubleshooting page](./docs/troubleshooting.md) cover the usual reasons.

## Examples

Every check ends in one of three verdicts. The first and the third example are real checks.
The second uses a test package from this repository's [fixtures](./fixtures/README.md).

### A staged release, checked before approval

![releaseproof@0.6.0, checked on 2027-01-01 while it was still staged on npm: source certified through the Rekor transparency log, 5 of 5 files identical, verdict MATCHES SOURCE, exit code 0](./docs/images/example-staged.svg)

`releaseproof@0.6.0` was checked while it waited for approval on npm. The registry shows no
provenance for a staged version, so releaseproof looked the tarball up in the Rekor
transparency log, verified the entry and rebuilt from the commit it certifies. All 5 files
matched. [How to check a staged version](./docs/faq.md#how-do-i-check-a-staged-version---stage-token-requirements)

### An install script that the source does not have

![The findings for a test package whose release has an added postinstall script: critical install-script-added and high file-added, verdict DIFFERS FROM SOURCE, exit code 1](./docs/images/example-differs.svg)

The release of this test package runs `node lib/setup.js` on every install. The commit it
was built from has no such script. The verdict is DIFFERS FROM SOURCE, and the report names
each finding and the files behind it. [Every rule and its severity](./docs/rules.md)

### A release without provenance

![commander@15.0.0, checked on 2026-10-18: no provenance was published with it, finding provenance-missing, no rebuild, verdict COULD NOT VERIFY, exit code 2](./docs/images/example-could-not-verify.svg)

`commander@15.0.0` was published without provenance, so nothing certifies which commit it
was built from. releaseproof does not guess: the verdict is COULD NOT VERIFY, and that is
never "safe". You can still name the source yourself with `--repo` and `--commit`.
[What naming the source changes](./docs/faq.md#why-do-i-get-could-not-verify-for-a-package-without-provenance-and-what-do---repo-and---commit-change)

More real checks, with their build times, are on the
[results page](./docs/real-world-results.md).

## Why it exists

In 2026, attackers started publishing malware through package maintainers' own
release pipelines. In the TanStack incident (May 2026), a stolen publish token
was used to release 84 malicious versions across 42 packages, and those
versions carried valid provenance. The maintainers learned about it from an
outside security company.

npm's answer is **staged publishing**: a release waits until a maintainer
approves it with 2FA. npm plans to end direct publishing with tokens that bypass
2FA on [February 28, 2027](https://github.com/orgs/community/discussions/215216).
After that, a pipeline that used such a token has to stage its releases or move to
trusted publishing. That puts many more maintainers in front of an
**Approve** button, but npm shows no diff and no scan there. The maintainer has
to decide, on their own, whether the tarball is really theirs.

## Usage

The command is `npx releaseproof check <package>@<version>`. From a checkout, after
`pnpm install && pnpm build`, the same command is
`node packages/cli/dist/index.js check sigstore@5.0.0`.

What happens: the tarball and its attestations are fetched, the provenance is verified
against the Sigstore trust root, the package is rebuilt from the certified commit inside a
hardened Docker container (clone and install with network, build without), the two
tarballs are compared file by file, and the rules decide.

```text
releaseproof check sigstore@5.0.0

Package      sigstore@5.0.0 (registry.npmjs.org), 9 files, sha512 849a897e81bf…
Provenance   VERIFIED  sigstore/sigstore-js@7d2900e on refs/heads/main
             workflow .github/workflows/release.yml, trigger push, github-hosted runner
             log https://search.sigstore.dev/?logIndex=1697019812, integrated 2026-06-01T21:02:50.000Z
Previous     4.1.1, built from sigstore/sigstore-js (workflow .github/workflows/release.yml, trigger push)
History      the commit is on main, tag sigstore@5.0.0
Rebuild      OK (28s)  node:22-bookworm, npm 10.9.9, build: "build" script of packages/client (run from the root)
             image digest node@sha256:9e8b1147e80ab337…
Files        9 identical, 0 changed, 0 only in release, 0 only in rebuild

Findings     none

Verdict: MATCHES SOURCE: 9 files identical to a clean build of sigstore/sigstore-js@7d2900e
```

Exit codes: `0` matches source, `1` differs from source, `2` could not verify (or a tool
error). "Could not verify" is never "safe".

No Docker at hand? `npx releaseproof check sigstore@5.0.0 --no-rebuild` still verifies the
provenance and runs the rules that need no rebuild (install scripts, native code, unexpected
files, a provenance that names the wrong repository). Nothing is compared with the source, so
its verdict is always COULD NOT VERIFY with exit code `2`: a first look, not a check. See the
[FAQ](./docs/faq.md#can-i-run-a-check-without-docker---no-rebuild).

Staged, not yet approved versions: `node packages/cli/dist/index.js check --stage <id>
--repo <url> --commit <sha>` (the stage id from `npm stage list`; needs your npm token in
`NPM_TOKEN` or `.npmrc`). The registry hides a staged version's provenance until approval,
so releaseproof looks it up in the Rekor transparency log by the tarball's digest; when a
verified entry from `--repo` is there, the source is certified and `--commit` is only the
fallback (`--no-rekor` skips the lookup).

Before publishing: `npx releaseproof check --tarball ./<name>-<version>.tgz --repo <url>
--commit <sha>` checks a tarball on disk, for example the file `npm pack` wrote, against a
clean build of the commit you name. No registry is contacted, so the source is always
"named by you, not certified by provenance", and it cannot be combined with `--stage`,
`--registry` or `--token`. It shows early whether your build is reproducible; it does not
replace the check of the staged or published version, which looks at what the registry
really holds. See [checking before you publish](./docs/faq.md#how-do-i-check-a-package-before-publishing-it---tarball).

Options: `--repo <url>` (the repository you expect; with `--commit <sha>` it is the source
to rebuild from when there is no provenance), `--workflow <path>` and `--ref <pattern>` to
also say which workflow file and which ref the release must come from (for example
`.github/workflows/release.yml` and `refs/tags/v*`; another workflow is a critical finding,
another ref a high one), `--registry <url>` to select the registry
(default `https://registry.npmjs.org/`), `--token <token>` to provide a registry token
(default: the `.npmrc` line for the registry's host; `NPM_TOKEN` and `NODE_AUTH_TOKEN` are
only sent to `registry.npmjs.org`), `--node <major>` / `--image <image>` /
`--build-command <cmd>` to override the build plan, `--source-package <name>` and `--pack-dir <dir>`
for a release that is [published under another name or from a generated
directory](./docs/faq.md#what-if-the-package-has-another-name-in-its-source-or-is-published-from-a-generated-directory), `--memory <size>` for the container
memory limit (default `4g`; big TypeScript builds may need more), `--json` for the full report on
stdout (or `--format json`; `--format markdown` prints the Action's Markdown report instead,
without the run link), `--report <path>` to also write the JSON report to a file (the path is taken as given and
parent directories are created; fields are described in [docs/json-report.md](./docs/json-report.md)),
`--patch-lines <n>` to choose how many diff lines to show per changed file in the text report
(default `40`; `0` for none), `--vsa <path>` to write the verdict as an unsigned
[SLSA verification summary](./docs/vsa.md), `--offline` to skip refreshing the Sigstore trust root, `--quiet` to suppress progress on
stderr, `--keep-volume` to inspect the build afterwards, `--no-rebuild` to skip the rebuild
(no Docker needed; the verdict is then always COULD NOT VERIFY, and the options that configure
the rebuild are refused), `--no-previous` to leave the
[previous release](./docs/faq.md#what-does-releaseproof-compare-with-the-previous-release---no-previous)
out of the check, `--no-policy` to ignore the source's policy file. Every rule and
severity is documented in [docs/rules.md](./docs/rules.md).

A repository can keep its build settings and the differences it knows about in a
`releaseproof.json` (for example a file the release workflow writes after the build). It is
read from the source commit, never from the release. Differences are only acknowledged for a
release with verified provenance, and a critical finding never is. See
[docs/policy.md](./docs/policy.md).

`--offline` is **not a no-network mode**: only the Sigstore trust root prefers its cache over
refreshing, and even it is fetched when the cache is missing or expired. Registry requests, GitHub clones, Docker image pulls, dependency downloads
and staged Rekor lookups can still use network; `--no-rekor` skips only that lookup.
See [network access](./docs/faq.md#does---offline-disable-all-network-access) for details.

Requirements: Node 22.12+, and Docker for the rebuild. No account, no API key, no telemetry.

Questions after a first run, such as why a package reports COULD NOT VERIFY or how to check a
staged version, are answered in the [FAQ](./docs/faq.md).

## GitHub Action

Run the same check after every release and read the verdict in the job summary:

```yaml
on:
  release:
    types: [published]

permissions: {}

jobs:
  verify:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: ujjwalv01/releaseproof@v0.6.0 # or pin the commit SHA of the tag
```

With no inputs, the package and version come from the checkout's `package.json`, the
release must have been built from this repository, and the job fails unless the verdict is
MATCHES SOURCE. Add `create-issue: "true"` (plus `issues: write`) to open an issue when it
is not. The action refuses to run on `pull_request_target`. All inputs are documented in
[action.yml](./action.yml); the security reasoning in
[docs/design-action.md](./docs/design-action.md).

To check a package before it is published, pack it in an earlier step and set `tarball` to
the file (for example `tarball: widgets-1.4.0.tgz`). The package and version then come from
the tarball itself, the source is `repo` and `commit` (this repository and commit by
default), and no registry is contacted.

Set `badge-path` (for example `badge-path: badges/releaseproof.json`) to also write a
[shields.io endpoint badge](https://shields.io/badges/endpoint-badge) JSON with the verdict —
`matches source <version>` in green, `differs from source <version>` in red, or
`could not verify <version>` in grey, and a grey `error` badge when the check itself fails, so
a stale green badge is never left behind. The action only writes the file; commit or publish
it however you like (GitHub Pages, a gist, an artifact) and point a shield at it, for example
`https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/<owner>/<repo>/<branch>/badges/releaseproof.json`.

To let others check the verdict later, sign it as a
[SLSA verification summary](./docs/vsa.md). The action never signs anything itself; it sets
outputs that a second job of your workflow hands to `actions/attest`, so the job that runs
the check never holds the permission to sign:

```yaml
jobs:
  verify:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    outputs:
      name: ${{ steps.check.outputs.vsa-subject-name }}
      digest: ${{ steps.check.outputs.vsa-subject-digest }}
      predicate: ${{ steps.check.outputs.vsa-predicate }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: ujjwalv01/releaseproof@v0.6.0 # or pin the commit SHA of the tag
        id: check

  attest:
    needs: verify
    runs-on: ubuntu-latest
    permissions:
      id-token: write
      attestations: write
    steps:
      - uses: actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6 # v4.2.2
        with:
          subject-name: ${{ needs.verify.outputs.name }}
          subject-digest: ${{ needs.verify.outputs.digest }}
          predicate-type: https://slsa.dev/verification_summary/v1
          predicate: ${{ needs.verify.outputs.predicate }}
```

Anyone can then run `gh attestation verify <tarball> --repo <owner>/<repo> --predicate-type
https://slsa.dev/verification_summary/v1`. [docs/vsa.md](./docs/vsa.md) describes the
statement and what a signed one does and does not prove.

## Packages

| Package | What it is |
| --- | --- |
| [`releaseproof`](https://www.npmjs.com/package/releaseproof) (CLI) | `npx releaseproof check <package>@<version>` |
| [releaseproof check](https://github.com/marketplace/actions/releaseproof-check) (Action) | Runs on every release and posts the verdict as a job summary or issue |

## Status

- Fetching a published or staged version and verifying its provenance against the Sigstore
  trust root, with the certificate (not the build's own claim) as the source of truth.
- Checking that the source commit is on the repository's default branch, under a tag or on a
  release branch, and not one that nobody merged.
- Comparing the provenance with that of the previous release: provenance that is gone, or
  that names another repository, is a finding even when every file matches.
- Rebuilding a package from the certified commit in a hardened Docker container and
  comparing it with the release file by file.
- Checking a tarball on disk before it is published (`--tarball`), against a clean build of
  the commit you name.
- 54 rules with graded severity ([docs/rules.md](./docs/rules.md)) and a verdict that fails
  closed: a failed rebuild is "could not verify", never "safe".
- Tested against real releases: 11 popular packages rebuild bit-for-bit, 0 false alarms
  ([results](./docs/real-world-results.md)).

Not yet rebuilt for real: Yarn-based repositories and packages that need a package manager
other than npm, pnpm or Yarn (those report "could not verify").

## Development

Requires Node 22.12+ and Corepack (bundled with Node 22 and 24).

```sh
corepack enable pnpm   # uses the pnpm version pinned in package.json
pnpm install
pnpm check             # lint + typecheck + test
pnpm build
node packages/cli/dist/index.js --version
```

Tests run offline against captured registry responses. To also run the few
tests that talk to the real npm registry and Sigstore:

```sh
RELEASEPROOF_NET_TESTS=1 pnpm test
```

On Windows without admin rights, use
`corepack enable pnpm --install-directory "%APPDATA%\npm"`.

| Path | What it is |
| --- | --- |
| `packages/core` | Verification logic (private, bundled into the CLI) |
| `packages/cli` | The `releaseproof` command |

A map of the whole repository, folder by folder, is in [docs/architecture.md](./docs/architecture.md).

## License

[MIT](./LICENSE) © 2026 Ujjwal Verma
