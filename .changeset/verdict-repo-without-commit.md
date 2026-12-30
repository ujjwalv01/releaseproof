---
"releaseproof": patch
---

When `--repo` is given without `--commit`, the could-not-verify verdict now says so and asks for `--commit <sha>` instead of claiming no `--repo`/`--commit` was given.
