---
"releaseproof": patch
---

Read tarballs with `tar` 8, which fixes the published advisories for `tar` 7. A tarball that tar programs read differently is now reported as `tarball-problem` instead of being read one way: files after an empty block (the `tar` inside npm 10 reads those), conflicting or malformed extended headers, and entries that are cut short.
