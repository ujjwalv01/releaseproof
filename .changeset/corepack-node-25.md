---
"releaseproof": patch
---

Rebuild pnpm and Yarn projects on Node 25 and later. Their images no longer ship Corepack, so the install stage failed with `corepack: command not found`; it now installs an exact Corepack version first.
