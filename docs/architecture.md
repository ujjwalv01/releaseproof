# Code map

This page is a map of the code for contributors. The reasons behind the rebuild and the
GitHub Action are in [design-rebuild.md](design-rebuild.md) and
[design-action.md](design-action.md). Every rule is listed in [rules.md](rules.md).

## The repository at a glance

| Path | What it is |
| --- | --- |
| `packages/core/` | All verification logic. Private, never published; the CLI and the Action bundle it. |
| `packages/cli/` | The `releaseproof` npm package: the command line. |
| `action/` and [`action.yml`](../action.yml) | The GitHub Action. `action/dist` is the committed bundle that `action.yml` runs. |
| `fixtures/` | Tiny test packages: one clean, the others with one change an attacker might make. |
| `docs/` | The documentation, which is also the content of the website. |
| `website/` | The build script, stylesheet and images that turn the Markdown into the site. |
| `.github/workflows/` and `.github/scripts/` | CI, release and repository automation. |
| `.changeset/` | Changelog entries waiting for the next release. |

## How one check flows

`runCheck` in [`check/run.ts`](../packages/core/src/check/run.ts) runs a check in nine steps:

1. `parseSpec` ([`registry/spec.ts`](../packages/core/src/registry/spec.ts)) checks
   `<name>@<version>`. `fetchPublished` ([`fetch/published.ts`](../packages/core/src/fetch/published.ts))
   or, for a stage id, `fetchStaged` ([`fetch/staged.ts`](../packages/core/src/fetch/staged.ts))
   downloads the release and returns a `ReleaseArtifact`.
2. `fetchRegistryKeys` ([`provenance/keys.ts`](../packages/core/src/provenance/keys.ts)) runs,
   followed by `verifyProvenance` ([`provenance/verify.ts`](../packages/core/src/provenance/verify.ts)),
   which returns a `ProvenanceResult`. For a staged version without provenance,
   `findRekorProvenance` ([`provenance/rekor.ts`](../packages/core/src/provenance/rekor.ts)) is
   tried.
3. `fetchPreviousRelease` ([`fetch/previous.ts`](../packages/core/src/fetch/previous.ts)) finds
   the release before this one and its attestations, and `verifyProvenance` runs on them. A
   problem here becomes a note, never an error.
4. `chooseSource` (`check/run.ts`) picks the `SourceRef` to rebuild from:
   `sourceFromProvenance` ([`rebuild/source.ts`](../packages/core/src/rebuild/source.ts)) first,
   otherwise the repository and commit the user named. There may be none.
5. `readTarball` ([`diff/tarball.ts`](../packages/core/src/diff/tarball.ts)) reads the release
   tarball in memory.
6. With a source, `rebuildPackage` ([`rebuild/run.ts`](../packages/core/src/rebuild/run.ts))
   rebuilds the package in Docker and returns a `RebuildResult`.
7. When the rebuild succeeded, `readTarball` reads the rebuilt tarball and `compareTarballs`
   ([`diff/compare.ts`](../packages/core/src/diff/compare.ts)) returns a `DiffResult`.
8. `buildVerdict` ([`verdict/verdict.ts`](../packages/core/src/verdict/verdict.ts)) calls
   `runRules` ([`rules/index.ts`](../packages/core/src/rules/index.ts)) and decides the verdict
   and the exit code.
9. `runCheck` returns a `CheckReport`. The CLI and the Action print it with `formatReport`
   ([`report/text.ts`](../packages/core/src/report/text.ts)), `renderMarkdown`
   ([`report/markdown.ts`](../packages/core/src/report/markdown.ts)) or as JSON.

## The core modules

Three files sit at the top of `packages/core/src/`.
[`index.ts`](../packages/core/src/index.ts) re-exports everything the package exposes.
[`errors.ts`](../packages/core/src/errors.ts) defines `ToolError`, which marks a failure of the
tool or its environment rather than a verdict about the package, and `AbortedError`.
[`exit-code.ts`](../packages/core/src/exit-code.ts) defines `ExitCode` (`0`, `1`, `2`).
`packages/core` is private, and its [`package.json`](../packages/core/package.json) points
`exports` at `src/index.ts`, so there is no build step for core.

### `registry/`

Talks to the npm registry. `parseSpec` in `spec.ts` checks the package spec.
[`auth.ts`](../packages/core/src/registry/auth.ts) holds `resolveToken`, which finds the token
to send. [`client.ts`](../packages/core/src/registry/client.ts) holds `registryJson` and
`registryBytes`, which send the requests with size limits and retries.
[`versions.ts`](../packages/core/src/registry/versions.ts) holds `previousVersion`, which picks
the release before a version by semver precedence.

### `fetch/`

Downloads the release to check. `fetchPublished` in `published.ts` fetches a published version,
and `fetchStaged` in `staged.ts` fetches a staged one. `fetchPreviousRelease` in `previous.ts`
fetches the attestations of the release before it, without its tarball.
[`digests.ts`](../packages/core/src/fetch/digests.ts) works with release digests, and
[`types.ts`](../packages/core/src/fetch/types.ts) holds the fetch types. Both fetch functions
return a `ReleaseArtifact` with the tarball bytes, its digests and the attestations the registry
served.

### `provenance/`

Verifies the Sigstore provenance attached to a release. `verifyProvenance` in `verify.ts`
returns a `ProvenanceResult` with status `verified`, `missing`, `invalid` or `unsupported`, and
does not throw for a bad attestation. The repository and commit come from the signing
certificate via `extractCertificateIdentity`
([`certificate.ts`](../packages/core/src/provenance/certificate.ts)), and the build's own
statement is parsed with `parseGithubPredicate`
([`predicate.ts`](../packages/core/src/provenance/predicate.ts)) and compared against it.
`fetchRegistryKeys` in `keys.ts` gets the registry keys,
[`der.ts`](../packages/core/src/provenance/der.ts) works with DER-encoded data, and
[`types.ts`](../packages/core/src/provenance/types.ts) holds the provenance types.
`findRekorProvenance` in `rekor.ts` looks up a staged version's provenance in the Rekor
transparency log.

### `rebuild/`

Rebuilds the package from source inside Docker. `validateSource` and `sourceFromProvenance` live
in `source.ts`, where `validateSource` checks the repository and commit. `rebuildPackage` in
`run.ts` runs the six stages: `init`, `clone`, `history`, `install`, `build` and `export`. `parseInspection`
([`inspect.ts`](../packages/core/src/rebuild/inspect.ts)) reads what the clone stage reports
about the repository, and `planBuild` ([`plan.ts`](../packages/core/src/rebuild/plan.ts)) turns
that into a `BuildPlan` as a pure function without Docker.
[`history.ts`](../packages/core/src/rebuild/history.ts) holds the script of the history stage,
which asks the remote whether the commit was merged or tagged, and `parseHistory`.
[`scripts.ts`](../packages/core/src/rebuild/scripts.ts) holds the shell scripts of the others,
and [`docker.ts`](../packages/core/src/rebuild/docker.ts) holds `dockerRunArgs` and the
`DockerClient` interface. A failed stage produces a `RebuildResult` with status `failed`, not
an exception. See [design-rebuild.md](design-rebuild.md) for the reasons behind this design.

### `policy/`

Reads the optional policy file of the source, `releaseproof.json`.
[`policy.ts`](../packages/core/src/policy/policy.ts) holds `parsePolicy`, which never throws:
what it does not understand is listed as a problem and left out. It also holds
`ACKNOWLEDGEABLE_RULES`, the findings a policy may acknowledge. Nothing here reads a file: the
clone stage copies the text out of the commit, and `planBuild` picks the file for the package.
See [policy.md](policy.md) for what the file can set.

### `diff/`

Compares the release and rebuilt tarballs. `readTarball` in `tarball.ts` reads untrusted tarball
bytes in memory. `compareTarballs` in `compare.ts` returns a `DiffResult`, ignoring timestamps,
ownership and entry order. [`text.ts`](../packages/core/src/diff/text.ts) holds `classifyText`
and `unifiedDiff` for text files.

### `rules/`

Turns what the check saw into findings. A rule is a pure function from a `RuleContext` to a list
of `Finding`, with types in [`types.ts`](../packages/core/src/rules/types.ts). `ALL_RULES` in
`index.ts` lists the seven groups: `provenanceRules`, `continuityRules`, `manifestRules`,
`fileRules`, `sourceRules`, `historyRules` and `policyRules`. `runRules` runs them and sorts the findings. The rule files are
[`provenance.ts`](../packages/core/src/rules/provenance.ts),
[`continuity.ts`](../packages/core/src/rules/continuity.ts),
[`history.ts`](../packages/core/src/rules/history.ts),
[`manifest.ts`](../packages/core/src/rules/manifest.ts),
[`files.ts`](../packages/core/src/rules/files.ts),
[`code.ts`](../packages/core/src/rules/code.ts),
[`repository.ts`](../packages/core/src/rules/repository.ts) and
[`policy.ts`](../packages/core/src/rules/policy.ts).
[`acknowledge.ts`](../packages/core/src/rules/acknowledge.ts) holds `applyAcknowledgements`,
which `buildVerdict` runs after the rules to apply what the policy file acknowledges.
[`added-code.ts`](../packages/core/src/rules/added-code.ts) holds `scanAddedCode`, which the
file rules use to find risky lines that a release added to a file the source also has.
[`expectations.ts`](../packages/core/src/rules/expectations.ts) holds what the caller said to
expect of the provenance (`--repo`, `--workflow`, `--ref`) and `refMatches`, which compares a
ref with a pattern. See [rules.md](rules.md) for the rule ids and severities.

### `verdict/`

`verdict.ts` holds `buildVerdict`, a pure function that calls `runRules` and decides whether the
verdict is `matches-source`, `differs-from-source` or `could-not-verify`, along with the exit
code.

### `check/`

`run.ts` orchestrates the whole check. It holds `runCheck` and `chooseSource`, the options type
`CheckOptions`, the report type `CheckReport`, and `CheckDeps`, which lets tests replace the
network and Docker calls. [`interrupt.ts`](../packages/core/src/check/interrupt.ts) holds
`catchInterrupts`, which turns Ctrl+C and SIGTERM into an `AbortSignal` for the CLI and the
Action. An aborted check throws `AbortedError` once the rebuild has removed its container and
volume.

### `report/`

Shared output formatting used by both the CLI and the Action. `formatReport` in `text.ts` builds
the plain-text report, and `renderMarkdown` in `markdown.ts` builds the job summary and issue
body.

### `vsa/`

Turns a finished check into a SLSA verification summary.
[`vsa.ts`](../packages/core/src/vsa/vsa.ts) holds `buildVerificationSummary`, a pure function
from a `CheckReport` and a time to an unsigned in-toto statement, and
`formatVerificationSummary`, which writes it as JSON. The CLI's `--vsa` and the Action's
`vsa-*` outputs use both. See [vsa.md](vsa.md) for the statement and for how it gets signed.

## The CLI

[`packages/cli/src/index.ts`](../packages/cli/src/index.ts) is the entry point. It checks the
Node.js version with `nodeVersionProblem`
([`node-version.ts`](../packages/cli/src/node-version.ts)) before loading
[`main.ts`](../packages/cli/src/main.ts). `main.ts` parses the arguments and maps errors to exit
codes.

`createProgram` in [`program.ts`](../packages/cli/src/program.ts) defines the `check` command
and its options. `runCheckCommand` in
[`commands/check.ts`](../packages/cli/src/commands/check.ts) validates the options, calls
`runCheck`, writes progress to stderr and the report to stdout, and returns the verdict's exit
code. [`packages/cli/tsup.config.ts`](../packages/cli/tsup.config.ts) bundles core into the CLI.

[`packages/cli/README.md`](../packages/cli/README.md) is the page that npmjs.com shows for the
package. It ships inside the tarball and stays as it is for that version, so it is short and
uses absolute links only; a test next to it keeps it so.

## The GitHub Action

`action.yml` at the repository root declares the inputs and outputs and runs
[`action/dist/index.js`](../action/dist/index.js).
[`action/src/index.ts`](../action/src/index.ts) is the only file that imports `@actions/core`
and `@actions/github`.

`runAction` in [`action/src/main.ts`](../action/src/main.ts) holds the behaviour behind the
`ActionIo` interface, so tests do not need GitHub. `parseInputs` lives in
[`inputs.ts`](../action/src/inputs.ts), and [`report.ts`](../action/src/report.ts) holds the
badge and the issue title. `action/dist` is committed and CI fails when it is stale. See
[design-action.md](design-action.md) for the design details.

## Tests and fixtures

- Tests sit next to the code as `*.test.ts`. [`vitest.config.ts`](../vitest.config.ts) lists the
  folders that are searched.
- [`packages/core/test/setup.ts`](../packages/core/test/setup.ts) runs before every test file
  and keeps real npm credentials away from the tests.
- [`packages/core/test/tarballs.ts`](../packages/core/test/tarballs.ts) provides `packFixture`,
  `packDirectory` and `rawTar` for building tarballs in memory.
  [`packages/core/test/context.ts`](../packages/core/test/context.ts) provides `fixtureContext`,
  `ruleContext` and `verifiedProvenance` for building a `RuleContext` for rule tests.
- `packages/core/test/fixtures/` holds captured registry and Sigstore responses so provenance
  tests run offline. [`packages/core/test/fixtures.ts`](../packages/core/test/fixtures.ts) reads
  them.
- `fixtures/` at the repository root holds the clean and attacked packages. See
  [`fixtures/README.md`](../fixtures/README.md) for the table of variants.
- Opt-in tests: `*.network.test.ts` runs only with `RELEASEPROOF_NET_TESTS=1`, and
  [`run.docker.test.ts`](../packages/core/src/rebuild/run.docker.test.ts) runs only with
  `RELEASEPROOF_DOCKER_TESTS=1`.
- Some tests keep the docs equal to the code:
  [`rules/docs.test.ts`](../packages/core/src/rules/docs.test.ts),
  [`check/report-docs.test.ts`](../packages/core/src/check/report-docs.test.ts),
  [`rebuild/troubleshooting-docs.test.ts`](../packages/core/src/rebuild/troubleshooting-docs.test.ts),
  [`rebuild/run-docs.test.ts`](../packages/core/src/rebuild/run-docs.test.ts),
  [`docs-links.test.ts`](../packages/core/src/docs-links.test.ts) and
  [`architecture-docs.test.ts`](../packages/core/src/architecture-docs.test.ts).

## Where to make common changes

| I want to | Start here | Keep in sync |
| --- | --- | --- |
| add or change a rule | `packages/core/src/rules/` | `docs/rules.md` and a fixture in `fixtures/`; see "Adding a rule" in [`CONTRIBUTING.md`](../CONTRIBUTING.md#adding-a-rule) |
| add a CLI option | `createProgram` in `packages/cli/src/program.ts`, `runCheckCommand` in `packages/cli/src/commands/check.ts` | "Usage" in [`README.md`](../README.md#usage) (a test checks that every option is mentioned) |
| add an Action input or output | `action.yml`, `parseInputs` in `action/src/inputs.ts`, `runAction` in `action/src/main.ts` | [`action/src/manifest.test.ts`](../action/src/manifest.test.ts) compares both sides; rebuild `action/dist` |
| change the text report | `formatReport` in `packages/core/src/report/text.ts` | "How do I read the text report?" in [`docs/faq.md`](faq.md) |
| add a field to the JSON report | `CheckReport` in `packages/core/src/check/run.ts` | [`docs/json-report.md`](json-report.md) |
| change how a package is rebuilt | `planBuild` in `packages/core/src/rebuild/plan.ts`, `packages/core/src/rebuild/scripts.ts` | `docs/design-rebuild.md` and [`docs/troubleshooting.md`](troubleshooting.md) |
