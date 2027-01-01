---
"releaseproof": patch
---

Ctrl+C and a cancelled workflow run no longer leave a Docker volume, or a running container, behind. The first SIGINT or SIGTERM removes both (the volume stays with `--keep-volume`), prints no verdict and exits with 130 or 143; a second one exits right away. A stage that runs into its time limit now also stops at once instead of a few seconds later.
