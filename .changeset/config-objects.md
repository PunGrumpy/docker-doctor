---
"@docker-doctor/cli": patch
---

A config whose `rules`, `categories` or `ignore` is a `Map` or a promise fails with a message that names the section. So does a whole config that is a `Map`, a `Set`, a `Date`, an `Error` or a YAML `!!omap` or `!!set`. Their settings were dropped without a word before, so a scan that passed with such a config now exits 1. A config that exports a promise of an object still works.
