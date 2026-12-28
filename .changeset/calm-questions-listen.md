---
"@docker-doctor/cli": patch
---

The questions after a scan and in `docker-doctor install` now drop pasted text and every key typed before the question was on screen, because either could add a workflow, install the skill or start a coding agent without a yes. A terminal that does not mark a paste sends it as single keys, so there a pasted `y` and line break can still count as a yes.

You will notice that a yes/no question after a scan now takes only `y` and then Enter as a yes. Enter counts only once Yes is marked, and the question says so. Escape says no. On a slow link a fast `y`, Enter is not taken, and one more Enter after the mark confirms it. In the agent list of `install`, the arrow keys and space choose and Enter confirms, as before.

Ctrl-C and Ctrl-\ at a question now also reach the script or program around the CLI, as they do during a scan. So `make` and most `sh` and zsh scripts stop there as well. A bash script goes on to its next line, as it does after Ctrl-C in a scan. Ctrl-Z at a question now stops the job, also when you press it several times, and `fg` asks the question again. This needs `/usr/bin/stty` or `/bin/stty`. Where that is missing or fails, Ctrl-C and Ctrl-\ at a question end only the CLI, with 130 or 131, the script goes on, and Ctrl-Z does nothing. During a scan all three keys do what they did.

Keys and commands typed while a scan runs do not answer the questions after it. When nothing is asked, the next command gets them, as before. After Ctrl-C a slow terminal no longer types stray characters into the shell.

When the terminal does not say where its cursor is, or says something it cannot have said, no question is asked and one line says why. The report and the exit code of the scan stay the same. A scan started with `&` prints its report and asks nothing.
