---
"releaseproof": minor
---

Add the `suspicious-code-added` rule (high): when a release differs from its source in a file both have, the lines it added are scanned for a fixed list of risky patterns (running commands, evaluating strings, decoding a payload next to either, reading `process.env` together with a network call, a URL host the rebuilt file does not have). There is one finding per file with the line numbers, it is listed before the other high findings, and the files it names come first in `file-changed`. It points a reviewer at the lines to read first; the verdict does not change, because such a file already differs.
