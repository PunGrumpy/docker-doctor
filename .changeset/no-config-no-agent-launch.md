---
"@docker-doctor/cli": patch
---

After a scan with `--no-config`, the menu no longer offers to launch a coding agent, because the agent would run in a repository you do not trust with its approval prompts off. It still offers to copy the prompt to your clipboard, and a line says why the agents are missing.
