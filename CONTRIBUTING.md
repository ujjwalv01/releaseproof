# Contributing

Thanks for helping. A few rules keep this tool trustworthy; please follow them.

## Setup

Use an EditorConfig-aware editor to apply the repository's `.editorconfig` formatting defaults.

Node 22.12+, Corepack and Docker. Then:

```sh
corepack enable pnpm
pnpm install
pnpm check            # lint + typecheck + tests (offline, hermetic)
pnpm build
```

Opt-in tests that talk to the real world: `RELEASEPROOF_NET_TESTS=1` (registry, Sigstore)
and `RELEASEPROOF_DOCKER_TESTS=1` (real rebuilds). CI runs them weekly.

### Troubleshooting: Corepack cannot start pnpm 12

If `pnpm` fails before installation with an error like:

```text
Error: Cannot find module '.../corepack/v1/pnpm/12.14.0/bin/pnpm.cjs'
```

Older Corepack versions look for `bin/pnpm.cjs`, but pnpm 12 uses the
`bin/pnpm.mjs` launcher for its native executable. Update Corepack and recreate
the pnpm shims, then retry from the repository root:

```sh
npm install -g corepack@0.34.6
corepack --version    # must print 0.34.6; if not, see below before going on
corepack enable pnpm
pnpm --version        # 12.14.0, from package.json
pnpm install
pnpm check
```

If `corepack --version` still prints the old version, the Corepack bundled with Node comes
first on your `PATH`, so the update is installed but never runs. Check which one runs with
`where.exe corepack` (Windows) or `command -v corepack` (macOS, Linux). With the Windows
`.msi` installer, the bundled copy lives in `C:\Program Files\nodejs`, which comes before
npm's global folder `%APPDATA%\npm`. Remove it as the
[Corepack installation notes](https://github.com/nodejs/corepack#manual-installs) describe
(Windows Settings → Apps → Node.js → Modify, then deselect the "corepack manager" feature),
open a new terminal and run `corepack --version` again. When Node is installed
system-wide on macOS or Linux, `npm install -g` may also need `sudo`.

Tested on Windows with Node 22.22.0: bundled Corepack 0.34.0 reproduced the error,
and Corepack 0.34.6 restored `pnpm install` and `pnpm check`. The explicit version
also avoids installing a newer Corepack whose Node engine range excludes
22.22.0; check that range before choosing a different version.

CI selects current Node 22 and 24 releases through `actions/setup-node`, rather
than pinning Node 22.22.0. It still runs `corepack enable pnpm`, so the same
compatible Corepack update applies if a runner ever shows this error.

## Principles that every change must keep

- **Deterministic.** No LLMs, no heuristics that depend on time or environment. Same input,
  same verdict.
- **Fail closed.** Anything that cannot be verified is "could not verify", never "safe".
- **Untrusted by default.** Tarballs, manifests, attestations and repository contents are
  data. Never execute them on the host; validate before they touch a shell, a URL or a path.
- **No telemetry.** Nothing about the user's package leaves their machine.

## Finding your way around the code

[docs/architecture.md](./docs/architecture.md) is a map of the repository: what each folder
does, the order of the steps in one check, and where the tests and fixtures live. Read it
before your first change.

## Adding a rule

Rules live in `packages/core/src/rules/` and are pure functions of the release tarball, the
rebuild, the diff and the provenance result. Every rule needs:

1. a stable kebab-case id and a severity with a one-line justification in
   `docs/rules.md`;
2. an "attacked" fixture in `fixtures/` that must trigger it and the `clean` fixture that
   must not;
3. a finding whose `detail` explains, in plain English, what was seen and why it matters.

## Changing the rebuild

`docs/design-rebuild.md` records the decisions and why. Changes to the stage scripts, the
Docker flags or the planner need a unit test and, when they affect real packages, a row in
`docs/real-world-results.md`.

## Finding something to work on

- Issues labelled [good first issue](https://github.com/ujjwalv01/releaseproof/labels/good%20first%20issue)
  are small, self-contained and name the files to touch and the tests to add.
- [help wanted](https://github.com/ujjwalv01/releaseproof/labels/help%20wanted) issues are
  bigger and need Docker and some reading of `docs/design-rebuild.md`.
- Claim an issue before starting so two people do not do the same work: comment `/assign`
  (or just "I'd like to work on this") on an open, unassigned issue and it is assigned to you
  automatically. You can hold up to three open issues at a time; comment `/unassign` to give
  one back. If you want to change something that has no issue yet, open one first and
  describe the change; for anything security-relevant, read SECURITY.md.

## Pull requests, step by step

1. **Fork and clone.** Click "Fork" on GitHub, then:

   ```sh
   git clone https://github.com/<your-user>/releaseproof.git
   cd releaseproof
   git remote add upstream https://github.com/ujjwalv01/releaseproof.git
   ```

2. **Set up.** Node 22.12+ with Corepack, and Docker if you will touch the rebuild:

   ```sh
   corepack enable pnpm
   pnpm install          # uses the pinned pnpm from package.json; install scripts stay blocked
   pnpm check            # lint + typecheck + tests, must be green before you start
   ```

3. **Branch from an up-to-date main.** Never work on `main` itself:

   ```sh
   git fetch upstream
   git switch -c fix/short-description upstream/main
   ```

   Use a prefix that says what the branch does: `feat/`, `fix/`, `docs/`, `test/`.

4. **Make the change, with tests.** Every behaviour change needs a test next to the code
   (`*.test.ts`). Security logic needs both an "attacked" case that must be caught and a
   "clean" case that must pass (see `fixtures/README.md`). Keep the principles above.

5. **Run everything locally.**

   ```sh
   pnpm check            # lint + typecheck + tests
   pnpm build            # CLI and Action bundles
   ```

   `pnpm lint` reports formatting too; `pnpm exec biome check --write .` fixes it. If you
   changed anything under `action/` or `packages/core/`, `pnpm build` updates
   `action/dist`; commit it, CI fails when the bundle is stale.

6. **Add a changeset** when users will notice the change (CLI, Action, verdicts, rules):

   ```sh
   pnpm changeset
   ```

   Pick `patch` for fixes, `minor` for new options or rules, and write one or two lines
   as they should appear in the changelog. Pure docs, tests and CI changes need none.
   The package is always `releaseproof`, also when the change is in `packages/core` or
   `action/`: those are private and bundled into it, and a changeset that names a private
   package is left out of the release (a test rejects it).

7. **Commit** in small steps with conventional messages, for example
   `feat(core): resolve dist-tags before checking`, `fix(action): reject a relative
   report path`, `docs: describe the JSON report`. The first line stays under 72
   characters; the body says why, not what.

8. **Push and open the PR:**

   ```sh
   git push -u origin fix/short-description
   ```

   GitHub prints a link to open the pull request against `ujjwalv01/releaseproof:main`.
   In the description: what changed, why, how you tested it, and `Closes #<issue>` when
   it resolves an issue. A bot then copies that issue's labels onto the pull request (a
   "good first issue" becomes "good first pr") and marks first pull requests with
   "first-time contributor"; on a first pull request that happens once a maintainer has
   approved its workflow runs. The template checklist is short; tick what applies.

9. **CI and review.** CI runs lint, typecheck, tests on Node 22 and 24, the packed
   manifest check and the Action self-test (a real rebuild of `sigstore@5.0.0` in
   Docker). First-time contributors need a maintainer to approve the workflow run; that
   is normal. Address review comments with new commits; the PR is squash-merged, so no
   need to rewrite history. If `main` moved, `git fetch upstream && git rebase
   upstream/main` and push again.

Rules that apply to every PR:

- Third-party GitHub Actions in workflows are pinned to full commit SHAs, never tags.
- Dependabot keeps these action pins up to date in a weekly grouped PR, reviewed like any other PR.
- No new runtime dependency without an issue discussing it first; the CLI is bundled and
  every dependency ships to every user.
- Nothing in the repository may execute package contents on the host, phone home, or
  turn a "could not verify" into a "matches".

## Automerge (maintainers)

A maintainer can add the `automerge` label to a pull request they have reviewed instead of
waiting to merge it by hand: submit the review first (approve, or comment with suggested
changes), then add the label. It means "merge this as I reviewed it, once my suggested
changes are committed and CI is green". The workflow squash-merges only when all of this
holds:

- the content is exactly the commit you reviewed plus every suggested change a maintainer
  made on it (the author commits them with **Commit suggestion**), and nothing else;
- the title and the base branch are unchanged since the label was added;
- CI has passed on the new head.

Any other push or edit takes the label off again with a comment saying why, and a
maintainer has to look once more. Without suggestions the label simply means "merge when CI
is green, unless anything changes". After merging, the workflow closes the issues the pull
request says it closes. Three things to know: a merge made this way starts the
website deploy but not the release workflow, so the "Version Packages" pull request picks
the change up on the next ordinary merge; updating the branch from `main` counts as a
change; and a review submitted after the label does not count, so add the label last. The
label is picked up when the "Pull request events" run it starts has finished (GitHub
restricts `pull_request_target`, so the workflows use `workflow_run`); for a first-time
contributor that run waits for the workflow approval like CI does. The logic is in
`.github/scripts/automerge.mjs`.

## Releasing (maintainers)

Releases are staged with provenance, checked by releaseproof itself and approved with 2FA.
The steps, the token they need and what to do with a version that is stuck are in
[RELEASING.md](RELEASING.md).

## Checking many releases at once (maintainers)

The "Batch check" workflow (Actions tab, "Run workflow") takes a list of `name@version`
separated by spaces or commas, checks each one in a job of its own on GitHub's runners and
writes one table of verdicts into the run's summary. The full JSON reports are in the run's
artifacts. A check that could not run is a row that says so. The logic is in
`.github/scripts/batch-check.mjs`.

## The website

The [website](https://ujjwalv01.github.io/releaseproof/) is built from the Markdown you
already edit: `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, the CLI changelog and every
file in `docs/`. Never copy text into `website/`; it only holds the build script, the
stylesheet and the images. `pnpm build` also builds the site into `website/dist` (open
`website/dist/index.html` in a browser) and fails on a link or anchor that points nowhere.
A new file in `docs/` needs an entry in `PAGES` in `website/build.mjs`; a test says so.
`404.html` is generated by the build script and is not a Markdown page.
Pages ship no JavaScript and load nothing from other hosts; keep it that way. Badges and
other images from another host belong between a line `<!-- github-only:start -->` and a line
`<!-- github-only:end -->`: GitHub shows what is between them and the site leaves it out.
The pictures in `docs/images/` are plain SVG, edited by hand, with no fonts or files of their
own. Each one names its source in a comment; edit its text when the report it shows changes.

## Reporting a bug

Use the [bug report form](https://github.com/ujjwalv01/releaseproof/issues/new?template=bug_report.yml).
It asks for what happened, the command or workflow step, the verdict and exit code, the
`--json` report (remove tokens first), the package and version, and your releaseproof, OS,
Node and Docker versions. Ideas go in the
[feature request form](https://github.com/ujjwalv01/releaseproof/issues/new?template=feature_request.yml).

If you think you found a way to make releaseproof say MATCHES SOURCE for a tampered
package, escape the build container, or leak a token, do not open a public issue:
[report it privately](https://github.com/ujjwalv01/releaseproof/security/advisories/new)
as described in [SECURITY.md](./SECURITY.md).
