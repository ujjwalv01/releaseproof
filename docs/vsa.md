# Verification summary (SLSA VSA)

A releaseproof verdict normally lives in a job log or a JSON file. `--vsa <path>` also writes
it as a [SLSA Verification Summary Attestation](https://slsa.dev/spec/v1.1/verification_summary):
a small [in-toto](https://in-toto.io/) statement that says which verifier checked which
tarball, and with what result. Signed, it lets someone else check later that
"`acme-widgets@1.2.3` was rebuilt from `acme/widgets@1af2730` and matched", without running
the rebuild again.

```sh
releaseproof check acme-widgets@1.2.3 --vsa acme-widgets.vsa.json
```

The file is written for every verdict, never for a tool error (and a file already at that
path is removed then, so that a statement from an earlier run is not mistaken for this
one's). **It is unsigned.** An unsigned statement is a note to yourself: anyone could have
written it. See [Signing it](#signing-it-in-github-actions).

## The statement

```json
{
  "_type": "https://in-toto.io/Statement/v1",
  "subject": [
    {
      "name": "pkg:npm/acme-widgets@1.2.3",
      "digest": { "sha256": "9f2c…", "sha512": "849a…" }
    }
  ],
  "predicateType": "https://slsa.dev/verification_summary/v1",
  "predicate": {
    "verifier": {
      "id": "https://github.com/ujjwalv01/releaseproof",
      "version": { "releaseproof": "0.3.0" }
    },
    "timeVerified": "2026-12-29T00:10:52Z",
    "resourceUri": "pkg:npm/acme-widgets@1.2.3",
    "policy": {
      "uri": "https://github.com/ujjwalv01/releaseproof/blob/v0.3.0/docs/rules.md"
    },
    "inputAttestations": [
      {
        "uri": "https://rekor.sigstore.dev/api/v1/log/entries?logIndex=1697019812",
        "digest": { "sha256": "5b1e…" }
      }
    ],
    "verificationResult": "PASSED",
    "verifiedLevels": ["RELEASEPROOF_MATCHES_SOURCE", "RELEASEPROOF_PROVENANCE_VERIFIED"],
    "releaseproof_verdict": "matches-source",
    "releaseproof_reportVersion": 1,
    "releaseproof_findings": { "critical": 0, "high": 0, "medium": 0, "low": 0, "info": 0 },
    "releaseproof_acknowledged": 0,
    "releaseproof_source": {
      "repository": "https://github.com/acme/widgets",
      "commit": "1af2730bef4365c934001f0dbc6d8a8fd316191b",
      "certifiedByProvenance": true
    }
  }
}
```

| Field | Value |
| --- | --- |
| `subject` | The checked tarball: its package URL, and its SHA-256 and SHA-512 in hexadecimal. |
| `verifier.id` | Always `https://github.com/ujjwalv01/releaseproof`. `verifier.version.releaseproof` is the version that ran. |
| `timeVerified` | When the statement was written, in UTC. The only field that differs between two runs with the same result. |
| `resourceUri` | The package URL. For a registry other than `registry.npmjs.org` it ends in `?repository_url=<registry>`. |
| `policy.uri` | The [rules](./rules.md) of the releaseproof version that ran. |
| `inputAttestations` | The provenance that was verified: the SHA-256 of its signed statement (the value its Rekor entry records as the payload hash) and the Rekor entry's address. Empty when no provenance verified. |
| `verificationResult` | `PASSED` or `FAILED`; see below. |
| `verifiedLevels` | What releaseproof established; see below. |
| `releaseproof_verdict` | The verdict: `matches-source`, `differs-from-source` or `could-not-verify`. |
| `releaseproof_reportVersion` | `reportVersion` of the [JSON report](./json-report.md) this was made from. |
| `releaseproof_findings` | Number of findings per severity. |
| `releaseproof_acknowledged` | Number of differences that the source's [policy file](./policy.md) acknowledged. They did not count against the verdict. |
| `releaseproof_source` | The repository and commit the tarball was rebuilt from, and whether verified provenance certifies that commit (`false`: it was named with `--repo` and `--commit`). Absent when there was nothing to rebuild from. |

The `releaseproof_…` fields are extensions, as the SLSA specification allows; a consumer
that does not know them ignores them. A JSON Schema for the whole statement is in
[`vsa.schema.json`](./vsa.schema.json).

## Result and levels

| Verdict | `verificationResult` | `verifiedLevels` |
| --- | --- | --- |
| `MATCHES SOURCE`, source certified by verified provenance | `PASSED` | `RELEASEPROOF_MATCHES_SOURCE`, `RELEASEPROOF_PROVENANCE_VERIFIED` |
| `MATCHES SOURCE`, source named with `--repo` and `--commit` | `PASSED` | `RELEASEPROOF_MATCHES_SOURCE` |
| `DIFFERS FROM SOURCE` | `FAILED` | `FAILED` |
| `COULD NOT VERIFY` | `FAILED` | `FAILED` |

"Could not verify" is never a pass. A consumer that needs the source to be certified, not
only named by whoever ran the check, must look for `RELEASEPROOF_PROVENANCE_VERIFIED`.

`MATCHES SOURCE` can rest on differences that the source's own policy file acknowledges. A
consumer that needs every byte to match must also require `releaseproof_acknowledged` to be
`0`, or the check to be run with `--no-policy`.

A tarball on disk checked with `--tarball` has no provenance and no registry: its summary has
no input attestation, its `resourceUri` is the plain package URL, and at best it carries
`RELEASEPROOF_MATCHES_SOURCE`.

releaseproof claims no `SLSA_BUILD_LEVEL_…`: it does not assess the build platform, only
that the published bytes are what the source produces.

## Signing it in GitHub Actions

The Action does not sign anything and needs no extra permission. After every completed check
it sets three outputs that fit the inputs of
[`actions/attest`](https://github.com/actions/attest), and a later job of **your** workflow
signs with your workflow's identity:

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
      - uses: ujjwalv01/releaseproof@<tag> # a release newer than v0.3.0; it has the vsa outputs
        id: check
        with:
          package: acme-widgets
          version: 1.2.3

  attest:
    needs: verify
    runs-on: ubuntu-latest
    permissions:
      id-token: write # to get a signing certificate from Sigstore
      attestations: write # to store the attestation with the repository
    steps:
      - uses: actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6 # v4.2.2
        id: attest
        with:
          subject-name: ${{ needs.verify.outputs.name }}
          subject-digest: ${{ needs.verify.outputs.digest }}
          predicate-type: https://slsa.dev/verification_summary/v1
          predicate: ${{ needs.verify.outputs.predicate }}
      - run: echo "$ATTESTATION_URL"
        env:
          ATTESTATION_URL: ${{ steps.attest.outputs.attestation-url }}
```

- The two jobs are separate on purpose: the job that runs the check and the rebuild never
  holds the permission to sign.
- With the default `fail-on`, the `verify` job fails unless the verdict is `MATCHES SOURCE`,
  so `attest` only runs for a pass. To sign `FAILED` summaries as well, set
  `fail-on: never` and decide in your own steps.
- `actions/attest` also documents `artifact-metadata: write`. That is for storage records of
  container images, which this flow does not create. Add it if the step asks for it.
- The Action's `vsa-path` input additionally writes the unsigned statement to a file, for
  signing with another tool or for keeping as an artifact.

## Verifying a signed summary

Download the tarball and ask GitHub for attestations of exactly those bytes:

```sh
npm pack acme-widgets@1.2.3
gh attestation verify acme-widgets-1.2.3.tgz \
  --repo acme/widgets \
  --predicate-type https://slsa.dev/verification_summary/v1 \
  --format json \
  --jq '.[].verificationResult.statement.predicate | [.verificationResult, .releaseproof_verdict, .releaseproof_source.commit]'
```

`--repo` is the repository whose workflow signed the summary. Add `--signer-workflow` to pin
the workflow file as well.

## What a signed summary proves

- That a workflow in that repository stated, at that time, that releaseproof gave this result
  for these exact bytes. The repository, workflow and time come from the Sigstore
  certificate and cannot be changed by the workflow.
- **Not** that the check ran honestly. Everything inside `predicate` is written by the
  signing workflow. Someone who controls that workflow can sign `PASSED` for anything. Trust
  a summary exactly as much as you trust the repository and workflow that signed it.
- Nothing about releases other than the one in `subject`, and nothing about the source being
  free of bugs or malice: only that the published bytes are what that source produces.
