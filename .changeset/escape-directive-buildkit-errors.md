---
"@docker-doctor/cli": patch
---

A Dockerfile whose `# escape` directive is set to anything other than a backslash or a backtick, or that sets `# escape` twice, is now listed as a file that could not be analyzed, as it is for an unterminated heredoc. BuildKit rejects both files. Before, Docker Doctor fell back to a backslash or took the first directive and scanned the file.
