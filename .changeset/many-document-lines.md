---
"@docker-doctor/cli": patch
---

The scan of a Compose file with many YAML documents, or with a list of many entries, takes time linear in its size. It looked up the line of each finding from the top of the file. 400 documents with one service each took 2.1 seconds of processor time and now take 0.4.
