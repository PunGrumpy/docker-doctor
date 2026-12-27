---
"@docker-doctor/cli": patch
---

`no-exposed-unauthenticated-service` no longer reports a port that only the host itself can reach: one on a network whose `com.docker.network.bridge.host_binding_ipv4` is a loopback address, or an Ollama that listens on loopback through `OLLAMA_HOST`.
