# The policy file (`releaseproof.json`)

A small, optional file in your **source repository** that says how your package is built and
which differences between a release and a clean rebuild you already know about. It saves
copying `--build-command` and `--node` between your release workflow, your verify job and
your own machine, and it lets you record a reviewed difference instead of living with
`DIFFERS FROM SOURCE` on every release.

```json
{
  "$schema": "https://ujjwalv01.github.io/releaseproof/schema/v1.json",
  "repository": "https://github.com/acme/widgets",
  "build": { "command": "pnpm run build", "node": 22 },
  "acknowledge": [
    {
      "rule": "file-added",
      "path": "dist/build-info.json",
      "reason": "written by release.yml after the build"
    }
  ]
}
```

Every key is optional. The `$schema` line gives you completion and checking in editors; the
schema is at <https://ujjwalv01.github.io/releaseproof/schema/v1.json>.

## Where the file is read from

- From the **commit that is rebuilt**: the one that verified provenance certifies, or the one
  you named with `--repo` and `--commit`. It is copied out in the clone stage, before
  anything from the repository runs.
- Next to the package's `package.json`. If there is none there, the one at the repository
  root is used. The two are never merged.
- It must be a normal file that git tracks, at most 64 KiB. A link, or a larger file, is not
  read and is reported.
- **Never from the release.** Whoever can publish a tarball can put any file into it, so a
  `releaseproof.json` inside a release has no effect. If a release contains one that is not
  byte-for-byte the file in the commit, that is reported as
  [`policy-problem`](./rules.md#policy-rules).
- `--no-policy` (the Action's `policy: "false"`) leaves the file unused: the build is
  detected as if it were not there, and every difference is judged.
- With `--no-rebuild` (the Action's `rebuild: "false"`) no commit is fetched, so the file is
  not read at all.

## What it can set

| Key | What it does | Replaced by |
| --- | --- | --- |
| `repository` | The GitHub repository releases are built from. A release with verified provenance from another repository is `critical` ([`provenance-repository-unexpected`](./rules.md#provenance-rules)). | `--repo` (the Action always passes `repo`) |
| `build.command` | Shell command that builds the package, run in the package directory during the build stage, exactly like `--build-command`. | `--build-command` |
| `build.node` | Node.js major version to build with, as a number. | `--node` |
| `acknowledge` | Differences you know about. See below. | `--no-policy` |

Options on the command line always win. The report says where each value came from: the
text report has a `Policy` row, the build plan names the file as the source of the build
command or Node.js version, and the [JSON report](./json-report.md#policy) lists what was
`used` and what an option `overridden`.

## Acknowledged differences

Each entry names one rule, one file or `package.json` field, and why:

```json
{ "rule": "manifest-field-changed", "field": "gitHead", "reason": "added by npm publish" }
```

Acknowledgements count only for a release with **verified provenance** that names the commit
the file was read from. For a commit you named yourself with `--repo` and `--commit`, the
list is not used, the report says so ([`policy-note`](./rules.md#policy-rules)), and every
difference is judged. That includes a tarball on disk checked with `--tarball`: it has no
provenance yet. The build settings of the file still apply there. Without that rule, someone with a stolen publish token could publish a
tarball without provenance and hide a change in a file your policy acknowledges.

A finding is acknowledged when **every** path or field it names has an entry. It then:

- stays in the report, as `info`, marked `acknowledged, was high` (or what it was), with your
  reason next to it;
- no longer makes the verdict `DIFFERS FROM SOURCE`. When nothing else differs the verdict is
  `MATCHES SOURCE` and says how many differences were acknowledged;
- is counted in `verdict.acknowledged` of the JSON report, so a script can insist on zero.

If only some of the paths are covered, the finding keeps its severity and says which ones
are not.

### What can be acknowledged

Findings about a file, by `path`:

| `rule` | Typical reason |
| --- | --- |
| `file-added` | A file the release workflow writes after the build. |
| `file-changed` | A file that is not built the same way twice (a timestamp, a build id). |
| `file-changed-whitespace` | Line endings that differ between your machine and CI. |
| `file-missing` | A file the build produces that you remove before publishing. |
| `binary-added`, `minified-code-added` | The added or changed file above is binary or minified. These are separate findings, so each needs its own entry. |
| `unexpected-path` | A tool or configuration file you ship on purpose. |
| `manifest-formatting-changed` | `package.json` is rewritten with other indentation. Use `"path": "package.json"`. |

Findings about `package.json`, by `field`:

| `rule` | `field` is | Example |
| --- | --- | --- |
| `manifest-field-changed` | the field's name | `gitHead` |
| `entry-point-changed` | the field's name | `exports` |
| `dependency-added`, `dependency-changed`, `dependency-removed` | the dependency field, a dot, the package name | `dependencies.left-pad` |
| `lifecycle-script-added`, `lifecycle-script-changed`, `script-changed` | `scripts`, a dot, the script name | `scripts.prepare` |

`package.json` counts as explained only when every field that differs is acknowledged.

A `path` is relative to the package root, as the report prints it. It is exact, or ends in a
single `*` that stands for the rest of one file name: `dist/chunk-*` covers
`dist/chunk-3fa9.js` and nothing in a directory below `dist`. There is no `**`, and a lone
`*` is refused.

### What can never be acknowledged

- Any **critical** finding: an added or changed install script, native code or obfuscated
  code the source does not produce, a file replaced by a link or a directory, an unreadable
  archive or `package.json`.
- Every provenance finding, whatever its severity.
- [`suspicious-code-added`](./rules.md#risky-patterns-in-added-lines): a risky line that the
  release adds to a file the source also has.
- Anything that is not in the two tables above.

An entry for one of these is reported as a problem and does nothing. Such a finding on a
file you acknowledged still makes the release differ: acknowledging `file-added` for
`build/addon.node` does not acknowledge `native-code-added` for it, and acknowledging
`file-changed` for `lib/config.js` does not acknowledge a `suspicious-code-added` line in it.

### Entries that cover nothing

An entry that matches no finding of the release is reported (`policy-problem`, medium). The
file is read from the same commit as the release, so such an entry is stale: remove it.

## What the file can and cannot protect

Read this before you rely on it.

- **It is written by whoever can commit to the source.** That is the point: a stolen npm
  token or a tampered release job cannot change it, because neither can change the commit
  that provenance certifies. Someone who can push a commit and release from it can change
  the file in the same commit. Nothing in the file protects against that person.
- **`repository` is the source describing itself.** It catches a release built from a fork
  that kept your file. It does not stop anyone who edits the file. To pin the repository,
  pass `--repo` from the place that runs the check (the Action does this by default).
- **An acknowledged file is not compared.** Whatever the release has at that path is
  accepted, unless it trips a critical rule or, in a file the source also has, adds a line
  that `suspicious-code-added` reports. Only a release with verified provenance gets
  that far, so a stolen token alone is not enough; but if your release job itself is
  compromised, an acknowledged path is where the change can hide. Keep the list short and exact, prefer a
  data file to code, and fix a build that is not reproducible rather than acknowledging its
  output when you can.
- **You do not have to accept another project's exceptions.** When you check a package you
  do not maintain, `--no-policy` judges every difference. The report always shows what was
  acknowledged, and why, when you leave the policy on.

## Problems with the file

Each of these is a [`policy-problem`](./rules.md#policy-rules) finding (medium). The rest of
the file is still used, and a part that is not understood is never used, so a mistake cannot
make a release pass.

- The file is not valid JSON, not an object, too large, or not a regular file.
- An unknown key, at the top level, in `build` or in an entry.
- A value of the wrong type: `build.node` that is not a number from 10 to 40, a `repository`
  that is not a GitHub repository.
- An `acknowledge` entry without a `reason`, with a rule that cannot be acknowledged, with
  `path` where the rule needs `field` (or the other way round), or with a path that is not
  exact or ending in one `*`. A reason is one line of plain text, at most 300 characters.
- An entry that covers nothing in this release.
- The release contains its own `releaseproof.json` that is not the commit's.
