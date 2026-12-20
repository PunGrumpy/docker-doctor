---
"@docker-doctor/cli": patch
---

The code frame of `--verbose` now masks a password that a command takes as a plain argument: `docker login -p <value>`, `sshpass -p <value>`, `mysql -p<value>` and the other MySQL and MariaDB clients, `redis-cli -a <value>`, `redis-server --requirepass <value>` and `--masterauth <value>`, `echo 'root:<value>' | chpasswd`, and `aws configure set aws_secret_access_key <value>`. Before, these printed as written, so the password reached the terminal and the CI log. A variable such as `-p "$PASSWORD"` stays visible, and so does the port in `ssh -p 2222`.
