---
"@docker-doctor/cli": patch
---

The questions after a scan and in `docker-doctor install` now drop pasted text and every key typed before the question was on screen, because either could add a workflow, install the skill or start a coding agent without a yes. Yes is now only `y` and then Enter, Escape says no, and a terminal that does not answer when asked where its cursor is gets no question.
