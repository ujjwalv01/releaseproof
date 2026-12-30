---
"releaseproof": minor
---

Add `--workflow <path>` and `--ref <pattern>` (Action inputs `workflow` and `ref`): say which workflow file and which ref a release must have been built from. Both are compared with the provenance certificate. A release built by another workflow in the right repository is the new critical finding `provenance-workflow-unexpected`; one built from a ref that does not match (a full ref, or a pattern such as `refs/tags/v*`) is the new high finding `provenance-ref-unexpected`. Without verified provenance a note says that they could not be checked. A value that could never match, such as an absolute path or a short branch name, is a usage error.
