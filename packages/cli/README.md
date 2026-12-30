# releaseproof

**Verify every npm release matches its source before you approve it.**

releaseproof rebuilds a release from the commit that its provenance names and compares the
result with the package on the registry, file by file. No LLM, no API key, no server. Same
input, same answer, every time.

> Early release (0.x). The verdicts are deterministic and fail closed, but expect rough
> edges; please [report](https://github.com/ujjwalv01/releaseproof/issues) packages it
> cannot rebuild.

## Try it

You need Node.js 22.12 or newer and Docker. There is nothing to install:

```sh
npx releaseproof check sigstore@5.0.0
```

Put your own package and version in place of `sigstore@5.0.0`. The first run pulls a Docker
image, so it can take a few minutes. This is the report of a real check:

```text
releaseproof check sigstore@5.0.0

Package      sigstore@5.0.0 (registry.npmjs.org), 9 files, sha512 849a897e81bf…
Provenance   VERIFIED  sigstore/sigstore-js@7d2900e on refs/heads/main
             workflow .github/workflows/release.yml, trigger push, github-hosted runner
             log https://search.sigstore.dev/?logIndex=1697019812, integrated 2026-06-01T21:02:50.000Z
Rebuild      OK (28s)  node:22-bookworm, npm 10.9.9, build: "build" script of packages/client (run from the root)
             image digest node@sha256:9e8b1147e80ab337…
Files        9 identical, 0 changed, 0 only in release, 0 only in rebuild

Findings     none

Verdict: MATCHES SOURCE: 9 files identical to a clean build of sigstore/sigstore-js@7d2900e
```

## What a check does

1. **Fetches** the release and its attestations from the registry.
2. **Verifies** the provenance against the Sigstore trust root. The commit it trusts is the
   one the certificate names, not the one the build claims.
3. **Rebuilds** the package from that commit in a clean Docker container. The build step has
   no network.
4. **Compares** the release with the rebuild, file by file.
5. **Decides** with graded rules that look for what attackers add: install scripts, new
   dependencies, unexpected files, binaries, and provenance that points to the wrong
   repository or workflow.

## The three verdicts

| Verdict | Exit code | When |
| --- | --- | --- |
| `MATCHES SOURCE` | 0 | Every file is identical to a clean build of the source, and no rule reports a `critical` or `high` finding. |
| `DIFFERS FROM SOURCE` | 1 | A file differs, or a rule reports a `critical` or `high` finding. The report shows what changed. |
| `COULD NOT VERIFY` | 2 | There is no source to rebuild from, or the rebuild failed. Never read this as "safe". |

Every rule and its severity is in the
[rules](https://ujjwalv01.github.io/releaseproof/rules.html).

## More ways to use it

- **A staged version, before you approve it:**
  `npx releaseproof check --stage <id> --repo <url> --commit <sha>`
- **A tarball on disk, before you publish it:**
  `npx releaseproof check --tarball <file> --repo <url> --commit <sha>`
- **Without Docker, for a first look:**
  `npx releaseproof check <package>@<version> --no-rebuild` verifies the provenance and runs
  the rules that need no rebuild. Nothing is compared with the source, so the verdict is
  always COULD NOT VERIFY. See
  [what it covers](https://ujjwalv01.github.io/releaseproof/faq.html#can-i-run-a-check-without-docker---no-rebuild).
- **Every release, in CI:** the
  [GitHub Action](https://github.com/marketplace/actions/releaseproof-check) runs the same
  check and puts the verdict in the job summary.
- **In a script:** `--json` prints the full report, described in the
  [JSON report](https://ujjwalv01.github.io/releaseproof/json-report.html) page.

All options are in the
[usage section](https://github.com/ujjwalv01/releaseproof#usage) of the repository's README.

## Documentation

- [Website](https://ujjwalv01.github.io/releaseproof/), with the
  [FAQ](https://ujjwalv01.github.io/releaseproof/faq.html) and
  [troubleshooting](https://ujjwalv01.github.io/releaseproof/troubleshooting.html)
- [Results on real packages](https://ujjwalv01.github.io/releaseproof/real-world-results.html)
- [What's new](https://ujjwalv01.github.io/releaseproof/changelog.html)
- [Source code and issues](https://github.com/ujjwalv01/releaseproof)
- [Security policy](https://ujjwalv01.github.io/releaseproof/security.html)

## License

[MIT](https://github.com/ujjwalv01/releaseproof/blob/main/LICENSE) © 2026 Ujjwal Verma
