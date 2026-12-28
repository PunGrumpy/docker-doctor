---
"@docker-doctor/cli": patch
---

The questions after a scan and in `docker-doctor install` now drop pasted text and every key typed before the question was on screen, because either could add a workflow, install the skill or start a coding agent without a yes. Yes is now only `y` and then Enter, and Escape says no.

You will notice one change: Enter counts only once Yes is marked, and the question says so. On a slow link a fast `y`, Enter is not taken, and one more Enter after the mark confirms it.

Keys and commands typed while a scan runs are dropped. A run that never scans, such as one with a wrong folder or a config file that is not there, leaves them to the next command as before. After Ctrl-C a slow terminal no longer types stray characters into the shell. Ctrl-C also ends the script or loop around the scan.

When the terminal does not say where its cursor is, or says something it cannot have said, no question is asked and one line says why. The report and the exit code of the scan stay the same. A scan started with `&` prints its report and asks nothing.
