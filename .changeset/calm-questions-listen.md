---
"@docker-doctor/cli": patch
---

The questions after a scan and in `docker-doctor install` now drop pasted text and every key typed before the question was on screen, because either could add a workflow, install the skill or start a coding agent without a yes. Yes is now only `y` and then Enter, and Escape says no. When the terminal does not say where its cursor is, or says something it cannot have said, no question is asked and one line says why. The report and the exit code of the scan stay the same. A scan started with `&` prints its report and asks nothing.
