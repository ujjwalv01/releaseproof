---
"releaseproof": minor
---

`releaseproof check` now compares the provenance of a release with that of the release before it. Provenance that the previous release had and this one lacks (`provenance-dropped`, high) or a different source repository (`provenance-repository-changed`, critical) means the verdict is no longer MATCHES SOURCE, even when every file is identical. Another workflow or trigger is a medium finding. The report gains a `Previous` line and the JSON report a `previous` section. `--no-previous`, or `compare-previous: "false"` in the Action, turns it off.
