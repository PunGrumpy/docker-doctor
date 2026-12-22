---
"@docker-doctor/cli": patch
---

`use-exec-form` reports a `CMD` or `ENTRYPOINT` whose JSON array is broken by the blanks around a line break. A tab at the start of the next line inside a string, or a no-break space between two strings, makes the array invalid JSON, so Docker runs the line through a shell. The scan put one space at the break and read the array.
