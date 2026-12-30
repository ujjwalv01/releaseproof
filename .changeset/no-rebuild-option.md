---
"releaseproof": minor
---

Add `releaseproof check --no-rebuild` (Action input `rebuild: "false"`): verify the provenance and run the rules that need no rebuild, without Docker. Nothing is compared with the source, so the verdict is always `COULD NOT VERIFY` (exit code 2), the text report says `Rebuild      not run (--no-rebuild)` and the JSON report has `rebuild.status: "skipped"`. The options that only configure the rebuild (`--image`, `--node`, `--build-command`, `--memory`, `--keep-volume`) are refused together with it. The "Docker is not available" errors now point at the option.
