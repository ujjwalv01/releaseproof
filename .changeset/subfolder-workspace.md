---
"releaseproof": patch
---

Rebuild packages whose workspace is in a folder of the repository, such as `js/` in a repository with several languages. The rebuild looked for the lockfile and the package manager only at the repository root, so it installed the package alone with npm and the build failed with messages such as `rimraf: not found`.
