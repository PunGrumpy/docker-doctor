---
"@docker-doctor/cli": patch
---

prefer-copy-over-add, order-layers and avoid-dev-dependencies no longer quote a heredoc body in their message. For `ADD <<EOF /etc/app/config.yml` the message used to carry every body line, so a `password:` line in that body reached `--json`, saved reports and PR comments unmasked. The message now quotes only the instruction line you wrote, such as `<<EOF /etc/app/config.yml`. Baselines are unaffected, as fingerprints do not include the message.
