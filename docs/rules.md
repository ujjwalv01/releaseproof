# Rules and verdicts

What `releaseproof check` reports, and how the verdict is decided. Every rule is a pure
function of the release tarball, the rebuilt tarball, the diff, the provenance result and
the provenance of the release before it; the same inputs always produce the same findings.

## Verdict

| Verdict | Exit code | When |
| --- | --- | --- |
| `MATCHES SOURCE` | 0 | Rebuilt from the source, every file byte-identical after normalization, and no `critical` or `high` finding. Lower-severity notes can still be present and are listed. A difference that the source's [policy file](./policy.md) acknowledges does not count; the verdict then says how many were acknowledged. |
| `DIFFERS FROM SOURCE` | 1 | Any file differs (changed, missing or added) without being acknowledged, or any `critical`/`high` finding, even when the files match (for example a forged provenance claim). |
| `COULD NOT VERIFY` | 2 | No source to rebuild from (no verified provenance and no `--repo`/`--commit`), the rebuild failed, the rebuild was skipped with `--no-rebuild`, or a tarball could not be read. Never read this as "safe"; findings that need attention are still listed. |

The same statuses, findings and exit codes appear in the machine-readable report; see
[json-report.md](./json-report.md).

Normalization ignores timestamps, ownership, entry order, compression and permission bits
(the last are shown as info). Everything else counts.

The source for the rebuild is the commit named by verified provenance. For a staged version,
whose attestations the registry hides until approval, that provenance may come from the
Rekor transparency log, and then only from an entry built from `--repo`. If there is no
verified provenance, `--repo` and `--commit` name it, and the verdict says the source was
"named by you, not certified by provenance". With verified provenance, `--repo` is an
expectation: a release built from any other repository is `critical`. `--workflow` and
`--ref` narrow it further, to one workflow file and to the refs you release from. All three
are compared with the certificate, never with what the build job says about itself. Without
verified provenance `--workflow` and `--ref` cannot be checked, and a `provenance-note` says
so.

A tarball checked from disk with `--tarball` has no provenance, and none is looked up for it,
so its source is always the one named with `--repo` and `--commit`.

## Severities

- **critical** — an attack signature on its own.
- **high** — a strong indicator that must be explained before approving.
- **medium** — needs a look.
- **low** — context; usually build-environment noise.
- **info** — facts worth knowing, not problems.

## Provenance rules

| Id | Severity | Triggers when |
| --- | --- | --- |
| `provenance-invalid` | critical | An attestation exists but fails verification (signature, subject digest, certificate checks). |
| `provenance-claim-mismatch` | critical | The SLSA predicate (written by the build job from environment variables) disagrees with the Fulcio certificate (issued from GitHub's OIDC token) on repository, commit, ref, workflow, trigger, run or builder. |
| `provenance-repository-unexpected` | critical | The certified repository is not the one given with `--repo`. |
| `provenance-workflow-unexpected` | critical | The certified workflow file is not the one given with `--workflow` (for example a `sneaky.yml` added next to `release.yml`). The path is compared exactly, case included. |
| `provenance-repository-differs-from-manifest` | high | The certified repository is not the `repository` field of package.json. |
| `provenance-trigger-unusual` | high | The release workflow ran on an event other than push, release, workflow_dispatch, create or schedule (for example `pull_request_target`). |
| `provenance-ref-unusual` | high | The build ref is not a branch or a tag (for example `refs/pull/…`). |
| `provenance-ref-unexpected` | high | The certified build ref does not match `--ref`, a full ref or a pattern such as `refs/tags/v*` (`*` matches inside a path segment, `**` across them). |
| `publish-attestation-invalid` | high | The registry's own publish attestation does not verify. |
| `provenance-unsupported` | medium | Provenance exists but is not GitHub Actions / SLSA v1. |
| `provenance-missing` | medium / info | The registry has no attestations for the version. Info for a tarball checked from disk with `--tarball`: provenance is only created when a package is published, so there is nothing to look at yet. |
| `provenance-signer-outside-repository` | medium | The signing workflow lives in another repository (shared reusable release workflows). |
| `provenance-runner-self-hosted` | low | Built on a self-hosted runner. |
| `publish-attestation-missing` | low | Provenance verifies but there is no registry publish attestation. Not reported for staged versions, which get one on approval. |
| `provenance-note` | info | Warnings from verification, such as ignored unknown attestation types, and a `--workflow` or `--ref` that could not be checked because the provenance did not verify. |

## Continuity rules

Every check also verifies the provenance of the release before the checked one and compares
the two certificates. The previous release is the highest version on the registry that is
lower than the checked one by semver precedence. Prereleases only count when the checked
version is one, and npm's `0.0.0-stage` placeholder never does. When something is different,
the release is picked again among the versions published before the checked one, so that an
old major is not compared with a later patch for the line before it. Only the attestations
of that release are fetched, not its tarball.

| Id | Severity | Triggers when |
| --- | --- | --- |
| `provenance-repository-changed` | critical / medium | Another repository built the previous release. GitHub's repository id decides, so a renamed or transferred repository is the same one, and a repository that was deleted and created again under its old name is not. Medium when `--repo` names the new repository: you know about the move. |
| `provenance-dropped` | high | The previous release had verified provenance and this one has none, or has some that releaseproof cannot interpret. This is what a release published by hand with a stolen token looks like. |
| `provenance-workflow-changed` | medium | Same repository, but another workflow file than for the previous release. |
| `provenance-trigger-changed` | medium | Same repository, but the workflow was started by another event, for example `workflow_dispatch` after `push`. |
| `previous-release-note` | info | There was nothing to compare with: a first release, a previous release without verified provenance, a registry that did not answer, or a staged version whose provenance could not be looked up. Also when the repository was renamed in between. |

- A `previous-release-note` is never a sign that nothing changed. It says that nobody knows.
- The registry hides the provenance of a staged version until approval. `provenance-dropped`
  is only reported for one when the Rekor transparency log was asked and has none either.
- Only one release back is compared. A second release without provenance after a first one is
  not reported again.
- How often this happens without an attack: of the last 20 releases of 53 popular packages,
  657 followed a release with provenance (surveyed on 2027-01-01). None of them changed
  repository, 4 had no provenance that could be compared (for example `vue@3.5.36` and
  `prisma@7.10.0`), 5 came from another workflow file and 12 from another trigger, mostly in
  projects that release both by hand and on a push. That is why the last two are only medium.
- `--no-previous` (the Action's `compare-previous: "false"`) turns the comparison off. It is
  never made for a tarball checked from disk with `--tarball`.

## package.json rules

Compared field by field against the rebuilt package.json; key order never counts.

| Id | Severity | Triggers when |
| --- | --- | --- |
| `manifest-unreadable` | critical | The release's package.json is missing, not JSON, or not an object. |
| `install-script-added` | critical | `preinstall`, `install` or `postinstall` exists in the release but not in the source. |
| `install-script-changed` | critical | One of those scripts differs from the source. |
| `lifecycle-script-added` / `lifecycle-script-changed` | high | `prepare`, `prepublish`, `prepublishOnly`, `prepack`, `postpack`, `preprepare` or `postprepare` added or changed. |
| `dependency-added` | high | A dependency (any of dependencies, optional, peer, bundled) the source does not have. |
| `entry-point-changed` | high | `main`, `module`, `browser`, `exports`, `bin`, `types`, `typings` or `imports` differ. |
| `rebuild-manifest-unreadable` | high | The rebuilt package.json could not be read, so nothing could be compared. |
| `install-script-present` | medium / info | An install script exists. Medium when there is no rebuild to compare with; info when it is identical to the source. |
| `dependency-changed` | high / medium | A dependency's range differs. High when a registry range is repointed to a non-registry URL, local path or `npm:` alias; medium otherwise. |
| `manifest-field-changed` | medium | Any other top-level field differs (version bumps by release tooling show up here). |
| `dependency-removed` | low | The source has a dependency the release lacks. |
| `script-changed` | low | Non-lifecycle scripts differ. |
| `manifest-formatting-changed` | low | Same fields and values, different bytes. |

## File rules

| Id | Severity | Triggers when |
| --- | --- | --- |
| `tarball-problem` | critical | The release tarball contains links, absolute paths, `..`, duplicates, unsupported entry types or mixed top-level directories, or data after the end of the archive, or it cannot be read without guessing (tar programs would see different files in it), or reading stopped at a limit (20 000 entries or 512 MiB unpacked by default). |
| `native-code-added` | critical | `.node`, `binding.gyp`, `.so`, `.dll`, `.dylib`, `.exe`, `.a` or `.lib` files the rebuild did not produce byte-for-byte. |
| `obfuscated-code-added` | critical | Code (including scripts starting with `#!`) the source does not produce that shows obfuscation signals: hex-named identifiers (`_0x…`), many hex/unicode escapes, dynamic evaluation plus encoded payloads. | 
| `file-type-changed` | critical | A file in the source is a link or directory in the release, or vice versa. |
| `file-added` | high | Files in the release that a clean build does not produce. |
| `file-changed` | high | Files whose content differs; a unified diff is attached for text files up to 1 MB. Files with a `suspicious-code-added` finding come first. |
| `suspicious-code-added` | high | The lines a release added to a text file the source also produces contain one of the [risky patterns](#risky-patterns-in-added-lines) below. One finding per file, with the line numbers in the released file. It is listed before the other `high` findings. |
| `binary-added` | high | Added files that are binary and not an image, font or similar asset. |
| `minified-code-added` | high | Minified code the rebuild did not produce. |
| `unexpected-path` | high / medium | `.github/`, `.vscode/`, `.idea/`, `.devcontainer/`, `.devcontainer.json`, `.mcp.json`, `.claude/`, `.cursor/`, `.windsurf/`, `.aider/` (`.aider.conf.yml`), `.codex/`, `.gemini/`, `.roo/` (`.roorules`), `.clinerules`, `.continue/`, `.kiro/`, `.amazonq/`, `.junie/`, `CLAUDE.md`-style files, `.git/`, `.yarnrc`, `.yarnrc.yml`, `.husky/`; credential-looking files at any depth: `.env` and `.env.*` (except `.env.example`, `.env.sample`, `.env.template`), `.npmrc`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa` / `id_dsa` / `id_ecdsa` / `id_ed25519` (and `*_sk` variants), `.git-credentials`, `.netrc`, `.ssh/`, `.aws/`, `.docker/config.json`, `.kube/`. Medium when the source produces them too. |
| `file-missing` | medium | Files a clean build produces that the release lacks. |
| `native-code-present` | info / medium | Native code identical to the source (info), or present with no rebuild to compare with (medium). |
| `file-changed-whitespace` | low | Only line endings or trailing whitespace differ. |

### Risky patterns in added lines

`suspicious-code-added` reads the diff of every changed text file (except `package.json`,
which the package.json rules explain) and looks only at what the release added. It does not
decide anything: the file already differs, which is `file-changed`. It tells a reviewer which
lines to read first when the diff is long or many files changed.

| Pattern | Why it is listed | Counts when |
| --- | --- | --- |
| `child_process`, `execSync(` / `execFileSync(`, `spawn(` / `spawnSync(` | runs commands | always |
| `eval(`, `new Function(`, `Function("…")`, `vm.runIn…` | runs strings as code | always |
| `Buffer.from(…, "base64")`, `atob(` | decodes a payload | the same file also gained a pattern from the two rows above |
| `process.env` | reads the environment | the same file also gained a network call |
| `fetch(`, `http.request(` / `https.request(` / `.get(`, `net.connect(`, `dns.…` | talks to the network | the same file also gained `process.env` |
| a `http(s)://` or `ws(s)://` URL | a new endpoint | its host appears nowhere in the rebuilt file |

- A pattern counts when the added lines use it more often than the lines they replace, so an
  edit on a line that already called `eval(` is not reported, also in a minified file that is
  one long line.
- Plain regular expressions, no parsing and no execution. At most 5,000 added lines are read
  per file; the finding says so when more were added. A file too large for a line diff (over
  1 MB) is compared as a whole, up to 8 MB, and reported without line numbers.
- The finding shows the pattern's name from this table, or the host name, never text copied
  from the package.
- It is a pointer, not a scan result: code that does the same thing in another way is not
  listed, and still differs from the source.

## Source rules

| Id | Severity | Triggers when |
| --- | --- | --- |
| `version-not-in-source` | low | The commit's package.json has a different version than the release. |
| `no-lockfile` | low | The repository has no lockfile, so dependency versions are not pinned. |
| `source-commit-not-on-default-branch` | high / info | The source commit is not in the history of the repository's default branch, and no tag and no release branch has it. Info when one of them does, and for a tarball checked from disk with `--tarball`, which can come from a pull request. |
| `source-tag-missing` | low | The commit is on the default branch, but no tag that ends in the version points at it. Only for published versions; a staged one is often tagged after approval. |
| `rebuild-note` | info | Other planner notes, such as git submodules being used. Also when it could not be found out where in the repository the commit is. |

### The commit's place in the repository

Provenance certifies which commit a release was built from, not that anybody merged it. GitHub
serves a commit by its SHA even when its branch was deleted, and also when it only exists in a
fork. So the rebuild asks the repository where the commit is: on the default branch, under a
tag, or on a release branch.

- A release branch is recognised by its name: `release/…`, `releases/…`, `release-…`,
  `maintenance/…`, `support/…`, a version such as `v7.x` or `15-stable`, a channel such as
  `next`, `canary` or `latest-release`, and `main` or `master` when another branch is the
  default. The branch named in the certificate also counts when it matches `--ref`.
- The answer describes the repository as it is at the time of the check. A branch that was
  rewritten or deleted after the release gives the `high` finding too, and then the commit is
  what to read: what it changes, who wrote it, and why it is gone.
- Only commits are downloaded for this, no files, in a container of its own that cannot write
  to the build's volume. When GitHub does not say what is on the default branch, or which tags
  and release branches have a commit that is not there, the report says so in a `rebuild-note`.
- How often this happens without an attack: of 111 recent releases of popular packages
  (surveyed on 2027-01-01), 85 were on the default branch, 20 were tagged outside it, 5 were on
  a release branch without a tag, and one, `zod@4.6.6`, was nowhere: its branch was rewritten.
- With `--no-rebuild` nothing is cloned, so none of this is checked.

## Policy rules

The source repository can carry a [policy file](./policy.md), `releaseproof.json`, with its
build settings and the differences its maintainers know about. It is read from the source
commit only.

| Id | Severity | Triggers when |
| --- | --- | --- |
| `policy-problem` | medium | Something in the policy file of the source commit was not understood or not used: invalid JSON, an unknown key, a value of the wrong type, an `acknowledge` entry that is malformed, that names a finding which cannot be acknowledged, or that covers nothing in this release. Also when the release contains its own `releaseproof.json` that is not the commit's; a policy inside a release is never read. |
| `policy-note` | info | The policy file acknowledges differences, but the release has no verified provenance for the commit the file was read from (the commit was named with `--repo` and `--commit`). The acknowledgements are not used and every difference is judged. |

### Acknowledged findings

A finding that the policy file acknowledges stays in the report. Its severity becomes
`info`, it is marked `acknowledged, was <severity>`, and the policy's reason is added to its
detail. It no longer makes the verdict `DIFFERS FROM SOURCE`.

Only differences that name a file or a `package.json` field can be acknowledged; the list is
in [policy.md](./policy.md#what-can-be-acknowledged). A `critical` finding never can, and
neither can any provenance rule. Nothing is acknowledged for a release without verified
provenance. `--no-policy` turns the file off, so that every finding keeps its severity.
