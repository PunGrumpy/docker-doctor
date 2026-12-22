---
"@docker-doctor/cli": patch
---

A Dockerfile named like program source, such as `Dockerfile.go`, is no longer left out when BuildKit accepts its first lines and the scan did not know their form. That is a `FROM` split over two lines, one below a lone backslash, one with a `--` before the image, and a file whose `# syntax=` or `// syntax=` line names another frontend.
