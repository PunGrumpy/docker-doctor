---
"@docker-doctor/cli": minor
---

`no-exposed-unauthenticated-service` now reports an unauthenticated service, such as Ollama, that sets `network_mode: service:<name>` when the named service publishes a port on all interfaces or runs on the host network. This is the usual VPN sidecar layout, where the ports are written on the sidecar. Scans can gain findings.
