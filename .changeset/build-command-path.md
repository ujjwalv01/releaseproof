---
"releaseproof": patch
---

`--build-command`, `build-command` and `build.command` in `releaseproof.json` find the project's own `yarn` and `pnpm` again. The command ran in a login shell, which resets `PATH` in the Node.js images, so `yarn` was the Yarn 1 of the image and `pnpm` was missing.
