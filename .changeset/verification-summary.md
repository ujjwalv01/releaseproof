---
"releaseproof": minor
---

Add `--vsa <path>`: write the verdict as an unsigned SLSA Verification Summary Attestation, an in-toto statement with predicate type `https://slsa.dev/verification_summary/v1`. The result is `PASSED` only for MATCHES SOURCE; DIFFERS FROM SOURCE and COULD NOT VERIFY are both `FAILED`. The GitHub Action gets a `vsa-path` input and the outputs `vsa-subject-name`, `vsa-subject-digest` and `vsa-predicate`, which fit the inputs of `actions/attest`, so a workflow can sign the summary with its own identity; the Action itself signs nothing and needs no new permission. The JSON report gains `package.sha256` and `provenance.statementSha256`. See `docs/vsa.md`.
