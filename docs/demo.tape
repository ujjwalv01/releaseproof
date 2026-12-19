# README demo. Records REAL output: the command is typed and run, nothing is echoed or faked.
#
# Run from the repository root, with Docker running and Node.js 22.12+ on PATH:
#   vhs docs/demo.tape
# On Windows put Git Bash first on PATH, otherwise "bash" is WSL (see the PowerShell line):
#   $env:Path = "C:\Program Files\Git\usr\bin;C:\Program Files\Git\bin;$env:Path"
#
# The command runs twice (a hidden warm-up, then the recorded run), so this takes about
# 5 to 15 minutes. Only waiting is cut (npx startup and most of the rebuild); the report
# shows how long the rebuild really took.

Output docs/demo.gif

Require docker
Require npx

Set Shell "bash"
Set FontSize 18
# 0 instead of the default 1: the long "Rebuild" line fits without wrapping.
Set LetterSpacing 0
Set Width 1200
Set Height 640
Set Padding 20
Set Theme "Catppuccin Mocha"
Set Framerate 15
Set TypingSpeed 60ms

# Hidden warm-up: caches the npx package and the Docker images. It runs in an empty folder,
# so npx uses the published package and not this workspace. "clear" wipes only this setup.
Hide
Type `cd "$(mktemp -d)" && npx --yes releaseproof@latest check sigstore@5.0.0 >/dev/null 2>&1; clear`
Enter
Sleep 2s
Wait@20m
Sleep 500ms
Show

Type "# Does this npm release match its source?"
Enter
Sleep 500ms
Type "npx releaseproof@latest check sigstore@5.0.0"
Sleep 300ms
Enter
Sleep 500ms

# Cut the npx startup (a blank screen), then show 5 seconds of live progress lines.
Hide
Wait+Screen@2m /fetching sigstore/
Show
Sleep 5s

# Cut the rebuild. The command keeps running and its output stays on screen. If the prompt
# does not come back in time, VHS stops with an error instead of recording a partial run.
Hide
Wait@20m
Show
Sleep 8s

Type `echo "exit code: $?"`
Enter
Sleep 2s
