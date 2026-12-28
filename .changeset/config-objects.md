---
"@docker-doctor/cli": patch
---

A config fails with a message when it is a `Map`, a `Set` or a YAML `!!omap` or `!!set`, and when its `rules`, `categories` or `ignore` is a `Map`, a `Set` or a promise. Such a config was loaded with its settings dropped without a word, so a scan that passed with one now exits 1. One of these with settings as plain keys of its own still loads.
