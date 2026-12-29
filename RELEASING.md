# Releasing

How a new version of `releaseproof` gets to npm. Only maintainers with publish rights on the
npm package can do this. The flow is the one releaseproof asks its users to adopt: the release
is staged with provenance, checked against its source by releaseproof itself, and only then
approved by a person with 2FA. Every step below is what
[`.github/workflows/release.yml`](.github/workflows/release.yml) does; when the two disagree,
the workflow is right and this file needs a fix.

## What has to be in place

- **Trusted publishing on npm.** The package's trusted publisher points at
  `.github/workflows/release.yml` in this repository and is stage-only: the workflow can stage
  a version with provenance, but it cannot publish one.
- **The `NPM_STAGE_TOKEN` repository secret.** A granular access token, limited to the
  `releaseproof` package, with the permission "Read and write (stage only)". The workflow uses
  it for two things the trusted-publishing token cannot do: listing the staged versions, and
  downloading the staged tarball for the check. It cannot publish either.
  - npm gives granular tokens an expiry date. Note it when you create the token. With a
    missing or expired token the release run fails before anything is staged.
  - To replace it, create a new token with the same scope on npmjs.com and update the secret
    under Settings → Secrets and variables → Actions. The value belongs nowhere else: not in a
    file, an issue, a log or a command line.
- **An npm account with 2FA** for the approval.

## The release, step by step

1. **Merge the "chore: version packages" pull request by hand.** Changesets keeps it open while
   there are unreleased changesets. It bumps the version in `packages/cli/package.json`, writes
   `packages/cli/CHANGELOG.md`, deletes the changesets and rebuilds `action/dist`. It is opened
   with the workflow's own token, so CI does not run on it; the release run does `pnpm check`
   and `pnpm build` before it stages anything. Do not use the `automerge` label here: a merge
   made by the automerge workflow does not start the release workflow.

2. **The Release workflow stages the version.** On that push, the
   "Stage the release with provenance" job:
   - reads the version and finds that it is not published yet
     ("Decide whether this version needs staging" step);
   - lists the staged versions with `NPM_STAGE_TOKEN` and finds that this one is not staged
     yet ("Skip a version that is already staged" step);
   - packs the package with pnpm and runs `npm stage publish` with provenance
     ("npm stage publish (trusted publishing, provenance)" step).

   Nothing is public at this point.

3. **releaseproof checks its own staged release.** The
   "Verify the staged release with releaseproof itself" job runs this repository's action on
   the staged version, with the pushed commit as the source to fall back to
   ("Check the staged version against this commit" step). The job fails unless the verdict is
   MATCHES SOURCE. The full JSON report is kept as the `releaseproof-report-<version>` artifact
   for 90 days.

4. **Read the job summary before you approve.** A release that is fine looks like this:
   - the heading says `MATCHES SOURCE`;
   - `Provenance   VERIFIED` names this repository, the commit you merged in step 1 and
     `workflow .github/workflows/release.yml`, and adds "found in the Rekor transparency log;
     the registry hides it until approval";
   - `Rebuild      OK`, every file identical, `Findings     none`.

   If the verdict says the source was "named by you, not certified by provenance", the
   provenance was not found or not usable in Rekor. Find out why before you approve; it should
   not happen for a version that was staged once.

5. **Approve with 2FA**, from your own machine. The summary ends with the command:

   ```sh
   npx -y npm@latest stage approve <stage-id>
   ```

6. **Check that it is public**: `npm view releaseproof version` prints the new version.

7. **Tag it on GitHub.** Create the release `vX.Y.Z` on the commit of step 1, the one that
   was staged and checked, not on a later one. The Action is used by that tag
   (`uses: ujjwalv01/releaseproof@vX.Y.Z`), so the tag has to carry the `action/dist` that
   belongs to the version.

8. **Watch the check of the published version.** Publishing the GitHub release starts the
   "Verify published release" workflow. It runs the released Action, the way any user
   would, on the version npm now serves, and must end in `MATCHES SOURCE`. Step 3 checked
   the staged tarball before the approval; this checks the published one after it. It can
   also be started by hand for any version.

9. **Update the pinned tag in the docs.** `README.md` and `docs/faq.md` show the Action with
   the latest tag; `grep -rn "releaseproof@v" README.md docs/` finds every place. Past
   releases also got a row in `docs/real-world-results.md`. The workflow of step 8 pins the
   Action by commit; Dependabot proposes the new pin.

## While a version waits for approval

A staged version stays staged until someone approves or rejects it. In the meantime:

- **Later pushes to `main` do not stage it again.** The stage job finds the version in the
  list of staged versions and stops, green, with an "Already staged" summary that repeats the
  approve and reject commands. This matters because every `npm stage publish` writes a
  provenance entry to the Rekor transparency log before the registry answers, and Rekor cannot
  forget one.
- **The check ran once**, for the push that staged the version. That is the run whose summary
  you approve.
- **Ways out**: approve it, reject it (`npx -y npm@latest stage reject <stage-id>`), or merge
  the next "chore: version packages" pull request, which stages a new version and leaves the
  old one for you to reject. `npx -y npm@latest stage list releaseproof` shows what is staged
  and the stage ids.

If a run ends with a "Not staged: 409 Conflict" summary, the registry already had this
version, staged or published, when the workflow tried to stage it. The run is green, nothing
new was staged, and Rekor has one more entry for the attempt.

## When the verdict is not MATCHES SOURCE

Do not approve. Download the report artifact, read the findings, and reject the staged
version. After the fix is on `main`, the next push stages the version again.

Prefer a new version (add a changeset) over staging the same version a second time when the
fix does not change the package's files: two stagings of a byte-identical tarball from two
commits leave Rekor with provenance for one tarball from two commits, and releaseproof then
refuses to treat either as certified.

## When the release run fails before staging

- **"Skip a version that is already staged" failed**: the token is missing or expired, or the
  registry could not be reached. Nothing was staged. Fix the secret if needed and re-run the
  failed job.
- **`pnpm check` or `pnpm build` failed**: nothing was staged. Fix `main`; the next push
  tries again.
