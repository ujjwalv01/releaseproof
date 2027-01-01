---
"releaseproof": minor
---

Check where the source commit is in its repository. Provenance says which commit a release was built from, not that it was ever merged: GitHub also serves commits from deleted branches and from forks. A commit that is not on the default branch and that no tag or release branch has is now a `high` finding (`source-commit-not-on-default-branch`), so the verdict is DIFFERS FROM SOURCE even when every file matches. A tag, a release branch or the branch given with `--ref` makes it `info`, and a merged commit without a tag for the version gets the `low` `source-tag-missing`. The report has a new `History` line and the JSON report a `rebuild.history` object. When GitHub does not answer, a note says so.
