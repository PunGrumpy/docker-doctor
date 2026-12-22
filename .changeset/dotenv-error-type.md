---
"@docker-doctor/cli": patch
---

`parseDotEnv` throws a `ParseError` with the path of the file, like the parsers of a Dockerfile and a Compose file. It threw a plain `Error` for a `.env` file that Compose refuses. The warning that the CLI prints is the same.
