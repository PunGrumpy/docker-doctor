---
"@docker-doctor/cli": patch
---

Find an install or a build in the exec form of `RUN`. `RUN ["npm", "ci"]` and `RUN ["npm", "run", "build"]` are now read by `order-layers` and `use-multi-stage` as their shell forms are. A text that `echo` writes to a file of notes, as in `echo "run npm install" > /app/NOTE`, is no longer read as a command.
