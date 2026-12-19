# @docker-doctor/cli

## 0.13.0

### Minor Changes

- 4b8fefd: The Compose rules now read the `.env` file beside a Compose file and use its values for `${VAR}` interpolation, as `docker compose` does. `image: nginx:${NGINX_TAG:-latest}` with `NGINX_TAG=1.27-alpine` in `.env` is no longer reported as `latest`, and a port whose host address `.env` sets to `0.0.0.0` is now judged as published on all interfaces. A variable `.env` does not set keeps its default. A variable with a secret name, such as `DB_PASSWORD`, is never substituted, whatever its value, and neither is a value that holds a provider token or a URL with a user name, a password or a query, so no finding can show them. Which names count as secret is the list the secrets rules use, so a name outside it, such as `SIGNING_SALT`, is substituted and a finding may quote its value, as it would quote the same text written in the Compose file. A value that refers to another variable, such as `B=${A}-alpine`, is left out, so `${B:-latest}` keeps its default. A value longer than 4,096 characters is not substituted, and each YAML document takes at most 65,536 characters of `.env` values, after which later references stay as written. In a file with several documents, their merge has a 65,536 limit of its own. `no-plaintext-secrets` still reads the file as written, so `${DB_PASSWORD}` is not a finding. A `.env` that links outside the scanned directory, is not a regular file or does not parse is skipped with a warning.
- 055053d: The Compose security rules now read `${VAR:-default}` as its default, like the image, port and mount rules already do. `privileged: ${P:-true}`, `pid: ${PID:-host}`, `cap_add: ["${C:-SYS_ADMIN}"]`, `security_opt: ["${S:-seccomp:unconfined}"]` and a defaulted `network_mode: host` on an exposed model server are now reported, so scans of such files gain findings. A bind mount with `read_only: ${RO:-true}` is no longer reported by prefer-read-only-bind-mount. A value with no default is still unknown and is not reported.
- d8b913e: `no-exposed-unauthenticated-service` now reports an unauthenticated service, such as Ollama, that sets `network_mode: service:<name>` when the named service publishes a port on all interfaces or runs on the host network. This is the usual VPN sidecar layout, where the ports are written on the sidecar. Scans can gain findings.
- 43a1fbe: `no-docker-socket-mount` now reports three more ways to hand a container the Docker engine: Docker Desktop's `docker.sock.raw`, any bind mount onto `/var/run/docker.sock`, such as a Podman socket, and a mount of the whole `/var/run` or `/run` directory, read-only or not. Each of these mounts now gives one error instead of a broad bind mount warning.
- 0e0fc8f: When a scan fails, the default terminal output now lists the findings that failed it, with file, line, severity and rule, up to 10 of them. With `--baseline` it lists only the new findings. A scan that passes prints the same output as before.
- 2d56140: `no-exposed-unauthenticated-service` now reports Open WebUI published on all interfaces with `WEBUI_AUTH` set to `false` or any other value Open WebUI does not read as `true`. Docker's Open WebUI guide for Model Runner uses that setting, which serves the admin UI with no login to anyone who can reach the port.

### Patch Changes

- 7e80184: The published CLI now bundles `commander`, `yaml` and `agent-install`, as it already did `chalk`, and has no runtime dependencies. A pinned version of `@docker-doctor/cli` now runs the same code every time, instead of the newest releases of these libraries that matched a version range on the day it was installed. The package now ships `THIRD-PARTY-LICENSES.md` with the licence of every library it bundles.
- cdc7212: `avoid-run-cd` now reports a `cd` on its own line in a `RUN <<EOF` script and a `cd` after `then` or `do`, such as `RUN if [ -d /x ]; then cd /x; fi`. A heredoc that `cat` writes to a file is still data and stays unreported.
- 67fa09e: clean-package-cache now reports `apt install` that leaves `/var/lib/apt/lists` in the layer, as it already did for `apt-get install`. The message quotes the spelling you wrote.
- 22ed04d: The `--verbose` code frame now masks a secret in a continued `ENV KEY value`, in `ONBUILD ENV`, and inside a quoted value such as `ENV PGCONNINFO="host=db password=..."`.
- 67fa09e: combine-apt-update-install no longer reports `apt-get update` when the same RUN runs `upgrade`, `dist-upgrade` or `full-upgrade` with apt or apt-get. An `apt-get update` alone, and an install in a later RUN, are still reported.
- 2ddeedb: `require-restart-policy` and `require-resource-limits` no longer report a service that a `compose.override.yaml` or a `compose.<env>.yaml` only adds to, such as ports, when the base file has `include` and the service has neither `image` nor `build`. An included file defines that service, and the scan does not read included files.
- 037edd7: A Compose file with one very large mapping now scans in time linear in its size. A file with 40,000 services took 612 seconds to scan and now takes 8.5 seconds, and a service with 20,000 environment keys went from 28 seconds to 1.4 seconds. A duplicate key is still rejected. In a flow mapping whose repeated key also holds a repeated key in its value, the error now points at the outer key, as Docker Compose does.
- 1bbb6af: no-broad-bind-mount now treats a Windows `C:\Users\<name>` bind mount like `/Users/<name>`. `C:\Users\alice` is reported as the whole home directory, `C:\Users\alice\.ssh` as a hidden directory under it, and `C:\Users` itself as a host system directory. The drive letter and `Users` match in any case. Other drive paths such as `D:\data\app` are still plain host paths, so scans of Windows Compose files can gain findings.
- d6b5e13: A `docker-doctor.config.ts` or `.js` with `export default` in a package whose package.json sets `"type": "commonjs"` used to fail with only "Unexpected token 'export'". The error now says that the package.json makes Node.js read the file as CommonJS and names the file to rename it to, such as `docker-doctor.config.mts`.
- d6b5e13: docker-doctor now finds `docker-doctor.config.mts` and `docker-doctor.config.cts` on its own, after `docker-doctor.config.ts`. A project whose package.json sets `"type": "commonjs"` can keep a TypeScript config with `export default` by naming it `docker-doctor.config.mts`.
- 4fe5216: avoid-dev-dependencies now reads the body of a `RUN <<EOF` heredoc that a shell runs, so an `npm ci` on one of its lines is reported. An `export NODE_ENV=production` on an earlier line still counts. A body that a command such as `cat` writes to a file is data and is not read.
- 4fe5216: avoid-dev-dependencies now reads an install that follows a shell keyword such as `then`, `else`, `do`, `{` or `!`, so `RUN if [ -f package-lock.json ]; then npm ci; fi` in a shipped stage is reported, as `RUN npm ci` is.
- 9e0ac65: The `use-dockerignore` fix now says where BuildKit reads the file: at the root of the build context, or as `<Dockerfile name>.dockerignore` beside the Dockerfile. It no longer tells you to put `.dockerignore` beside a Dockerfile in a subdirectory, which a build such as `docker build -f docker/Dockerfile .` never reads.
- b43d550: `no-secrets-in-env` now reports a secret in the legacy `ENV KEY value` form when the value contains `=`, such as base64 ending in `=` or a URL with a query string. It reads the line as legacy when the first word has no `=`, the way BuildKit does.
- b80f19d: A heredoc on a file descriptor, such as `RUN 3<<EOF python3 /dev/fd/3`, now opens a heredoc as it does in BuildKit. Its body no longer reads as Dockerfile instructions, so a Python `from pathlib import Path` line no longer reports a base image, and later findings keep their lines. A word with another `<` after the delimiter, such as `$(( 1 << 2<3 ))`, opens no heredoc, so it no longer fails the scan. A RUN whose whole command is one heredoc on a descriptor, such as `RUN 3<<EOF`, now has its body read as a script, as BuildKit runs it.
- 232a58c: The require-healthcheck help no longer suggests a curl probe. Slim images such as `node:22-slim` ship no curl, so that probe left the container unhealthy. The help now shows an exec-form Node probe and a `wget -q --spider` probe for Alpine.
- 5c4e7ad: use-pipefail, clean-package-cache, combine-apt-update-install and avoid-run-cd now read a heredoc body only when a shell runs it. Text that `cat` or `tee` writes to a file, such as a message that names `apt-get install` or holds a `|`, is no longer reported. An apostrophe in a comment of a heredoc script no longer hides the lines after it, so a cleanup there counts and a pipe there is reported.
- 2b1e710: prefer-copy-over-add, order-layers and avoid-dev-dependencies no longer quote a heredoc body in their message. For `ADD <<EOF /etc/app/config.yml` the message used to carry every body line, so a `password:` line in that body reached `--json`, saved reports and PR comments unmasked. The message now quotes only the instruction line you wrote, such as `<<EOF /etc/app/config.yml`. Baselines are unaffected, as fingerprints do not include the message.
- 4fe5216: A heredoc whose command shows it is data is no longer read as a script. That covers a command after the opener that names no shell, such as `RUN <<EOF cat > notes.txt` or `RUN <<EOF python3`, a shell given `-c`, as in `RUN <<EOF sh -c 'cat > notes.txt'` or `RUN sh -ec 'cat' <<EOF`, and an opener with no command of its own, as in `RUN <<EOF | sh`, whose body never runs. A shell anywhere in the command after the opener still reads the body as a script, as in `RUN <<EOF env sh`, `RUN <<EOF timeout 5 sh` or `RUN <<EOF bash -euo pipefail`.
- 4fe5216: A shell given a heredoc's descriptor as its script, such as `RUN 3<<EOF sh /dev/fd/3` or `RUN 3<<EOF bash -euo pipefail /dev/fd/3`, now has that body read as a script, as BuildKit runs it. Rules check its lines as shell commands. A heredoc on a descriptor that no shell reads as its script is still data.
- 5c4e7ad: A heredoc opened with a space after `<<`, as in `RUN cat << EOF > app.py`, is now read as one, as BuildKit reads it. Its body no longer turns into instructions, so a line such as `from flask import Flask` no longer starts a bogus stage, and the commands that `bash << EOF` runs are checked. `<<- EOF` and `<<-` alone no longer open a heredoc, which BuildKit does not do either.
- 54dee7d: A hostile Compose file scans much faster. A file nested 1000 levels deep took 14 seconds and now takes 2. A file of 8000 services with `depends_on` took 46 seconds and now takes 7. Finding fingerprints are unchanged.
- 88d4d8e: `ignore.files` now accepts the directory spellings `.dockerignore` accepts. `vendor`, `/vendor`, `/vendor/` and `**/examples` used to ignore nothing. They now ignore everything under that directory, and the scan no longer reads it. `examples/*` still covers only direct children.
- 8593af5: `docker-doctor install` without `--agent` no longer shows the agent picker when `CI` is set, even on a terminal. It exits 1 and asks you to pass `--agent`, as it already did without a terminal, so a CI job that allocates a terminal no longer waits forever.
- cdc7212: `use-multi-stage` now sees `make` and `cmake` on their own line in a `RUN <<EOF` script and after `then` or `do`, so a single-stage build written that way is reported like `RUN ./configure && make`. `RUN apk add make` still is not.
- 0e0fc8f: With `--verbose` and `--baseline`, each finding missing from the saved report is marked `new` on its header line.
- 61be196: After a scan with `--no-config`, the menu no longer offers to launch a coding agent, because the agent would run in a repository you do not trust with its approval prompts off. It still offers to copy the prompt to your clipboard, and a line says why the agents are missing.
- f710773: An `ONBUILD ADD`, `COPY` or `RUN` with a heredoc now treats the heredoc body as data, like the same instruction without `ONBUILD`. A URL in an `ONBUILD ADD <<EOF` body no longer reports `no-add-remote`, and body lines no longer appear in finding messages.
- 0e0fc8f: The default summary of a scan with one finding now reads "1 issue" instead of "All 1 issues".
- 232a58c: The avoid-dev-dependencies help now suggests `npm prune --omit=dev` instead of `npm prune --production`, which npm reports as deprecated.
- 6e6bf22: The GitHub Actions workflow that the post-scan prompt adds now sets `persist-credentials: false` on `actions/checkout`. The job token no longer stays in the git config while the scan runs code fetched at run time.
- 8593af5: `docker-doctor scan .` and `docker-doctor check some/dir` used to fail with Commander's "too many arguments" error. They now exit 1 with the same unknown command message as `docker-doctor scan` and name the command to run instead, such as `docker-doctor .`. The words `scan`, `check`, `lint` and `run` get this hint. A directory with one of those names is still scanned as before.
- b21bba6: The secrets rules no longer report a key with the word `version` in it, such as `ARG DOCKER_CREDENTIAL_GCR_VERSION=2.1.22` or `ENV TOKEN_VERSION=2`. Docker's SecretsUsedInArgOrEnv build check skips these keys too. A provider token under such a key is still reported.
- 21a3791: The bundled docker-doctor skill now creates `docker-doctor.config.json` with a `$schema` key when a project has no config. It used to create `docker-doctor.config.ts`, which fails every scan in a project whose package.json sets `"type": "commonjs"`, as `npm init -y` does.
- a8511d9: Documents and tests named like a Dockerfile, such as `dockerfile.md`, `dockerfile.txt`, `dockerfile.test.ts` and `dockerfile.d.ts`, are no longer scanned as Dockerfiles unless they start with `FROM` or `ARG`. A real `Dockerfile.txt` or `Dockerfile.node.js` is still scanned.

## 0.12.0

### Minor Changes

- c22784d: `clean-package-cache` now reports a `dnf install`, `yum install` or `microdnf install` that leaves its cache in the image layer. Run `dnf clean all` after the install in the same `RUN`, remove `/var/cache/dnf`, or put that directory in a cache mount. `yum clean all` and `microdnf clean all` count too.
- 0b4a2bd: The Compose security rules now read lifecycle hooks. A `pre_start` step runs in its own container, so `no-privileged-service`, `no-host-namespaces`, `no-weakened-confinement`, `no-docker-socket-mount`, `no-broad-bind-mount`, `prefer-read-only-bind-mount` and `no-plaintext-secrets` check it like a service. On `post_start` and `pre_stop` hooks, `privileged: true` and a literal secret in `environment` are reported.
- 0b4a2bd: `no-broad-bind-mount` now reports a named volume that bind-mounts a broad host path, such as `driver_opts: { type: none, o: bind, device: / }`. The finding is at the volume's `device` line, once, and only when a service mounts the volume.

  The rule now also judges `compose.yaml` merged with `compose.override.yaml`, so a mount the override removes with `!reset` or replaces with `!override` is no longer reported.

- d60c558: New Compose rule `no-weakened-mcp-gateway` reports a `docker/mcp-gateway` service whose `command` sets `--verify-signatures=false` or `--block-secrets=false`. Those flags turn off the gateway's signature check for `mcp/` images and its secret scanning of tool calls, which are both on by default.
- 0b4a2bd: `pin-service-image` now reports the `image` of a `pre_start` step that has no tag or uses `latest`. A step with no `image` runs the image of its service and is not reported.

### Patch Changes

- 8d140a6: `no-add-remote` now judges a source written as a build argument on its default, so `ADD ${URL} /c/` after `ARG URL=https://…` in the same stage is reported, and the finding names the URL. An empty `--checksum=` no longer counts as verified.
- c469be8: `prefer-copy-over-add` no longer reports an `ADD` source that starts or ends with a variable, such as `ADD ${JAR_URL} /app.jar`. The value may be a URL, which `COPY` rejects, or a tar archive, which `COPY` does not extract.

  `no-add-remote` no longer reports a Git source whose URL pins the commit, as `.git#<full commit>` or `.git?checksum=<commit>` does. A tag, a branch or a short commit after `#` is still reported.

  `no-add-remote` no longer reads the body of `ADD <<EOF /file` as sources, so a URL in the text is not reported as a download.

- db095d1: Base image rules now follow an `ARG` default that uses an earlier `ARG`, so `ARG TAG=latest`, `ARG BASE=node:${TAG}` and `FROM ${BASE}` are reported as `node:latest`. `no-root-user` now applies `ARG` defaults too, so it judges the image or stage that `FROM ${BASE}` uses. It also no longer reports .NET chiseled images or `nginxinc/nginx-unprivileged`, which run as a non-root user.
- d2c4b39: A line that ends in an escaped escape character, such as `COPY a.txt C:\\`, no longer swallows the next instruction, so a secret in an `ENV` right after it is reported.

  `RUN <<\EOF` no longer fails the scan, and the body of an `ONBUILD RUN`, `ONBUILD COPY` or `ONBUILD ADD` heredoc is no longer read as instructions.

- c22784d: `clean-package-cache` no longer reports an install whose `RUN` removes a directory above the cache, such as `apt-get install -y curl && rm -rf /var/lib/apt/*` or `apk add curl && rm -rf /var/cache/*`. The cache is gone from the layer either way.
- 81cafdc: `clean-package-cache` no longer reports a package install in a build stage that the final image does not build on, because the layers of that stage are thrown away. The final stage and the stages it builds `FROM` are still checked.

  `clean-package-cache`, `avoid-dev-dependencies` and `prefer-slim-base` now recognise a parent stage chosen by a build argument default, such as `ARG BASE=base` with `FROM ${BASE}`. They check that stage too, and `avoid-dev-dependencies` applies the `NODE_ENV` and npm settings the final stage inherits from it.

- d813283: `no-exposed-unauthenticated-service` and `no-docker-socket-mount` now read an unbracketed IPv6 host address in a port, so `::1:11434:11434` is loopback, not every interface.

  `no-docker-socket-mount` no longer exempts a socket proxy that uses `network_mode: host`, which listens on every host interface.

  Compose rules now resolve a nested interpolation default such as `${BIND:-${FALLBACK:-0.0.0.0}}`, so port exposure, image pinning, socket proxy settings and bind mounts judge the default value.

- 0c7b660: A Compose service that uses `extends` to inherit from another service in the same file is now judged with the settings it inherits. `require-restart-policy` and `require-resource-limits` no longer report a service whose base sets them, and a setting such as `privileged: true` on the base is reported on each service that extends it, at the base's line. A service that extends a service of another file is still judged as written.
- 0b4a2bd: A Compose finding on a setting that a service inherits through `extends` now points at the line that sets it when both services write the same list, such as `cap_add`. With a `compose.override.yaml`, the finding is on the file that holds that line.

  A setting that the override changes on a parent no longer reaches the services that extend the parent in `compose.yaml`, because Compose resolves `extends` in each file before it merges the two.

- eb2655d: A Compose finding on a key pulled in with a merge key (`<<: *anchor`) now points at the `<<` line of the service that merges it. It gets a code frame and a PR link, and an ignore comment on that line covers it.

  `no-plaintext-secrets` now reports a Compose value that starts with `$$`, such as `DB_PASSWORD: "$$FAKE123"`. Compose reads `$$` as one literal `$`, so the value is plain text and not a variable.

  `require-restart-policy` now reports a service whose `restart` is empty or is a variable with no default, such as `${RESTART}`. Compose applies no restart policy in those cases.

- 12fb8e7: A `compose.<env>.yaml` or `docker-compose.<env>.yml` file that extends a service of the base beside it is now judged merged over that base, as `docker compose -f compose.yaml -f compose.prod.yaml` runs it. A model, a restart policy or a limit set in the base no longer gets reported missing on the environment file, and a port the environment file publishes on a base service is judged with the image the base sets. A file that shares no service with the base is still judged alone.
- 316dcc2: `no-exposed-unauthenticated-service` and `no-docker-socket-mount` now also report a Compose port bound to `::0`, `0:0:0:0:0:0:0:0` or `::ffff:0.0.0.0`. Each of them binds every interface, as `::` and `0.0.0.0` do.
- fdfb3d8: The interactive scan no longer writes through a symlink that leaves the project. If `.github/workflows/docker-doctor.yml` or a directory above it links outside the repository or to a missing file, the CLI reports an error and writes nothing.
- 4d3d062: `use-depends-on-condition` no longer tells you to wait with `condition: service_healthy` on a dependency that sets no `healthcheck`, because `docker compose up` stops with an error when it does. The finding now names each listed service without a healthcheck and asks for one first, or points to `service_completed_successfully` for a one-shot job. A healthcheck the base Compose file sets counts for a list in its override.
- 6e5d06c: A Dockerfile whose `# escape` directive is set to anything other than a backslash or a backtick, or that sets `# escape` twice, is now listed as a file that could not be analyzed, as it is for an unterminated heredoc. BuildKit rejects both files. Before, Docker Doctor fell back to a backslash or took the first directive and scanned the file.
- a38cee5: The agent handoff no longer edits the project's `.gitignore`. `.docker-doctor/` already holds its own `.gitignore` that ignores everything in it, so the extra entry was redundant, and the edit also reached a `.gitignore` in a directory that is not a git repository.
- e3d79cc: A heredoc now ends only on a line that is exactly its delimiter, as BuildKit reads it. `<<-EOF` still accepts a tab-indented `EOF`. Before, an indented `  EOF` inside the body ended it early, so the rest of the body was read as instructions and a `USER app` there hid a root image from `no-root-user`.

  `use-pipefail` no longer reports a `|` inside a `RUN` heredoc run by another interpreter, such as a body that starts with `#!/usr/bin/env python3` or `RUN python3 <<EOF`. A pipe in the heredoc header is still reported.

- 4d30509: The MCP gateway checks now read flags the way the gateway does. `--allow-unauthenticated=1` or `=True` on a published gateway is reported, the last occurrence of a flag wins, and flags passed in `entrypoint` count as well as those in `command`.
- 3790f40: `no-weakened-mcp-gateway` also reports a `docker/mcp-gateway` service whose `environment` sets `DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS` to `1` or `true`. The gateway's security model calls the variable a development and test opt-out: with it, remote MCP URLs may use plain HTTP and reach loopback, private and cloud metadata addresses.
- fa27073: `no-weakened-mcp-gateway` now judges the gateway as Compose merges a base file and its override. A protection the override turns off on the base's gateway image is reported in the override, and a `command` the override replaces no longer reports the base's flags. `DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS` is reported at its own line, in the file that sets it.
- d60c558: `no-docker-socket-mount` no longer tells an MCP gateway to use a read-only socket proxy, which cannot serve a gateway that starts MCP server containers. For a `docker/mcp-gateway` service the help names Docker's experimental static mode instead, where each MCP server runs as its own Compose service and the gateway needs no socket.
- 39af66f: `no-exposed-unauthenticated-service`, `no-privileged-service`, `no-weakened-confinement`, `no-host-namespaces` and `no-docker-socket-mount` now judge the service Compose runs from `compose.yaml` merged with `compose.override.yaml`. A port the override publishes for an image the base sets is now reported, and a value the override removes with `!reset` or replaces with `!override` is no longer reported. Each finding is reported on the file that last set the value.
- 8279abd: A Compose file with several YAML documents separated by `---` no longer fails the scan. Each document is merged over the ones before it, as Compose loads the file, and each finding points at the line of the document that sets the value. A document that is not a mapping, such as the empty one a trailing `---` opens, is reported as a file that could not be parsed, as Compose refuses it.

  The documents of a file, and a base file with its override, now merge as Compose merges them: `environment`, `labels` and the like by key in either list or mapping form, `command`, `entrypoint` and `healthcheck.test` replaced, and volumes, ports, secrets and configs kept one per target. A secret is still reported in the document that writes it, even when a later document replaces it. An override that replaces a Docker socket mount or an `--allow-unauthenticated` command is no longer reported for the base's value.

- 646a5ac: `use-multi-stage` now also suggests a separate build stage when a Dockerfile with a single `FROM` runs `go build`.
- 49b9f17: `no-plaintext-secrets` and `no-secrets-in-env` now report a literal secret in a nested interpolation default, such as `${A:-${B:-default}}`, and the output masks it. An alternative value, such as `${TAG+x-latest}`, is no longer read as a default.
- 9571b75: A scan no longer asks questions after the report when `CI` is set, even if the runner gives it a terminal. Before, such a job hung at "Add Docker Doctor to GitHub Actions?" until it timed out. `CI=0`, `CI=false` and an empty `CI` still ask.
- f95a114: `no-secrets-in-env`, `no-add-remote` and `no-unsafe-build-features` now check `ONBUILD` triggers, so `ONBUILD ENV API_TOKEN=...`, `ONBUILD ADD https://...` and `ONBUILD RUN --network=host ...` are reported on the `ONBUILD` line. The image stores each trigger and every child build runs it. Rules about the image itself, such as `no-root-user`, still ignore triggers.

  `no-add-remote` now checks every `ADD` source, not only the first, so `ADD ./local.txt https://example.com/tool.tgz /opt/` is reported when it has no `--checksum`.

- 646a5ac: `order-layers` now also reports `pip3 install`, `npm i`, a bare `yarn`, `go mod download` and `bundle install` when they run after the application source was copied. `pip3` follows the same exceptions as `pip` for local projects, and an earlier `pip3 install` of your dependencies now excuses a later `pip install .`.

  `useradd-no-log-init` now also reads the body of a heredoc given to a shell, as in `RUN bash <<EOF`, and skips text that a heredoc only writes to a file.

- 3a09e16: `order-layers` no longer warns when you copy only dependency manifests or lockfiles from `src/`, such as `COPY src/package.json src/package-lock.json ./`, before the install. Copying `src/` itself or any other file under it before the install is still reported.
- 9672dbf: `pin-image-version` now also reports a `COPY --from` that names an image with the `latest` tag, such as `COPY --from=ghcr.io/astral-sh/uv:latest /uv /bin/`. The files it copies change whenever the tag moves. A source with no tag is not reported, because it may be a build stage or a named build context.
- 316dcc2: `pin-service-image` no longer reports a service that runs an image another service builds, in the same file or in the override Compose loads with it, or a service with `pull_policy: never`. It still reports a service whose `pull_policy`, such as `always` or `daily`, pulls over the built image.
- 5c0d936: The help of `use-pipefail` now tells you first to choose a shell that supports `pipefail`, with the exec form or `SHELL`. It used to start with `set -o pipefail &&`, which fails on Debian-based images whose `/bin/sh` does not support the option.
- 7acddb4: The secret mask now joins Dockerfile lines the way BuildKit does. A backslash followed by spaces or tabs at the end of a line continues it, a comment or blank line inside a continuation no longer ends it, and a Dockerfile with `# escape=` set to a backtick continues lines on the backtick. Before, a `--verbose` code frame printed a `config set` token, or the word after a secret flag such as `--password \`, as written when it sat after one of these joins. A `#` comment inside a continuation is no longer masked as `***`. A quoted value that spans lines is masked with its line breaks kept, so the code frame stays lined up and a `config set` token in the same instruction is still masked.
- ebbb40d: The `config set` mask now also covers a token after a `--` that ends the options, such as `npm config set _authToken -- <token>`, and a token on the line after a backslash continuation. A `--verbose` code frame no longer prints such a token on the line after `npm config set \`.
- 6bef00a: The verbose code frame now masks a secret whose value sits on a line below its key: a YAML block scalar such as `API_TOKEN: >-` under a secret key, and the word after a secret flag that ends a Dockerfile line with `\`, such as `--password \`. Before, the frame printed the line below the finding as written.
- 49b9f17: Output masking now hides a secret that starts with `/` again, such as a base64 `AWS_SECRET_ACCESS_KEY=/...`. An absolute path under a secret key is masked too, but `no-secrets-in-env` and `no-plaintext-secrets` still accept a path such as `GOOGLE_APPLICATION_CREDENTIALS=/run/secrets/key.json`.
- 9571b75: The CLI now prints an error and exits 2 when it cannot write its output, such as `docker-doctor . --json > baseline.json` on a full disk. Before, it exited as if the report had been saved and left an empty or cut-off file.
- 316dcc2: `require-restart-policy` no longer reports a service with `deploy.mode: replicated-job` or `global-job`. Swarm runs such a job to completion, so `restart: always` is the wrong advice for it.
- cfc80e7: The GitHub Actions workflow that the interactive scan offers to add now has a concurrency group, so a new push to a pull request cancels the scan still running for the older push. Before, an older run that finished last could put its stale result in the sticky comment.
- d22057c: The secrets rules now read a key the way Docker's `SecretsUsedInArgOrEnv` build check does. `no-secrets-in-env`, `no-secrets-in-args` and `no-plaintext-secrets` report keys with `passwd`, `pword`, `psw`, `credential` or `credentials`, such as `DB_PASSWD` and `GCP_CREDENTIALS`. A key with a `public` word, such as `NEXT_PUBLIC_API_KEY`, is no longer reported, since frameworks ship those values to the browser.
- af5a30f: The secrets rules now report a key that ends in `_PASS`, such as `SMTP_PASS` or `DB_PASS`, and its value is masked when a finding quotes the line. The token in `npm set <key> <token>` and `pnpm set <key> <token>` is now masked too, as it already was for `npm config set`.
- b0b8bdb: Program source named like a Dockerfile, such as `dockerfile.go` or `dockerfile.py`, is no longer scanned. A file with such a name is still scanned when its first instruction is a valid `FROM` or `ARG`, so a real `Dockerfile.go` keeps its findings.
- 5c0d936: `sort-multiline-args` now reports only a package list that itself spans lines. Before, `apt-get install -y git curl \` followed by `&& rm ...` was reported although both packages are on one line.

  It also compares package names without their version, so `python3=3.11.*` before `python3-pip=23.*` counts as sorted.

- 8d79650: The CLI no longer reads a Dockerfile or Compose file that is a symlink to a file outside the scanned directory. It reports the file as not analyzed with "links outside the scanned directory" and exits 2, as it does for a link to a device. A symlink to a file inside the scanned directory is still scanned.
- 50ab585: `undefined-model-reference` no longer reports a model when the Compose project has a top-level `include`. An included file may declare that model, and Docker Doctor does not read included files.

## 0.11.2

### Patch Changes

- 797922e: `prefer-copy-over-add` no longer flags ADD instructions that clone Git sources, extract local zstd-compressed tar archives, or mix those sources with plain files. Plain files, zip archives, bare zstd files, local `.git` paths, multiple plain sources and archives copied with `--unpack=false` still prefer COPY.
- ae11d37: `no-add-remote` now also reports an `ADD` whose source starts with `git@`, such as `ADD git@github.com:org/repo.git /src`, when it has no `--checksum`. It already reported Git repositories added by an `https://` address. For a Git source the checksum is the commit SHA.
- b90adb5: `no-broad-bind-mount` now reads a bind mount under `/home/<user>` or `/Users/<user>` like the same path under `~`. A project directory such as `/home/alice/projects/site` is no longer reported as a host system directory, `/home/alice` is reported as the whole home directory, and `/home/alice/.ssh` as a hidden directory under it.
- 28e76e3: Compose model list entries containing variable interpolation are no longer reported as undefined when the project declares models. Literal references, including mapping keys, are still checked against the declared names.
- b90adb5: `no-docker-socket-mount` now reports a Windows service that mounts the Docker engine pipe in the long `volumes` syntax with `type: npipe`. Before, a long-syntax mount was caught only when its type was `bind` or left out.
- c337d52: COPY and ADD context sources are now read with the same parser in both shell and JSON forms. The layer-ordering and .dockerignore rules now handle quoted paths, flags, multiple sources and stage copies, and no longer read heredoc body text as context sources. `parseDockerfile` returns an optional `heredocHeader` for instructions with heredocs while keeping `args` unchanged.
- 690c848: Windows Dockerfiles that set `` # escape=` `` are now split into the right instructions, so a path ending in a backslash no longer swallows the next instruction and a line continued with a backtick is read in full.
- 4b9d62d: `no-docker-socket-mount` now recognizes the Windows engine pipe whatever the letter case of its name, and when a variable source is mounted on the pipe as its target. The pinning rules read the `TARGETVARIANT` and `BUILDVARIANT` build arguments as set and empty unless the Dockerfile declares a default for them, and skip a reference whose default leaves the name, a path segment or the digest empty.
- 65d0fd4: `require-labels` now reports missing labels at the final `FROM`. It follows named parent stages and ignores labels from stages used only by `COPY --from`.
- 627c870: `no-exposed-unauthenticated-service` now reports a Compose service that runs the `docker/model-runner` image and publishes its port on all interfaces or uses `network_mode: host`. Docker Model Runner's API has no authentication, so anyone who can reach the port can pull and run models.
- a286450: `pin-image-version` and `prefer-slim-base` now judge a `FROM` image by the default of the build argument it uses, so `ARG CODE_VERSION=latest` followed by `FROM node:${CODE_VERSION}` is reported as the `latest` tag. A `${TAG:-word}` fallback counts too, and a build argument with no default is still skipped.
- a286450: `pin-service-image` and `pin-model-version` now judge a Compose image or model by its interpolation default, so `image: redis:${REDIS_TAG:-latest}` is reported as the `latest` tag. A reference that still depends on a variable with no default is still skipped.
- 482997a: The `config set` mask now also covers a token after any spacing between `config` and `set`, and a key that follows a flag with a value, such as `npm config set --location project //registry.npmjs.org/:_authToken <token>`.
- 79c15d2: A token passed to `npm config set`, `yarn config set` or `pnpm config set` with a space, such as `npm config set //registry.npmjs.org/:_authToken <token>`, is now masked in messages, JSON output and PR comments. npm access tokens (`npm_` followed by 36 letters or digits) are now recognized under any key, so the secrets rules report them and the output masks them.
- 079391b: The help for `no-secrets-in-env` now points to a build secret mounted with `RUN --mount=type=secret`, or a secret supplied when the container starts, instead of build arguments. The help for `no-add-remote` now asks for `ADD --checksum` and no longer suggests downloading with `RUN curl` or `RUN wget`, and its finding now says that the download is unverified instead of pointing at image size.
- 89e01f7: The terminal report and its warnings now replace control and invisible characters in scanned file names, quoted Dockerfile lines and parser errors with a space, so a scanned repository can no longer send escape sequences to your terminal or CI log.
- 79c15d2: A secret written as the default of an interpolation, such as `POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-hunter2}`, is now reported by `no-plaintext-secrets` and `no-secrets-in-env`, and the default is masked in every report. A plain `${VAR}` reference is still clean.
- 65d0fd4: The bundled skill now separates triage from configuration guidance and stops on an incomplete baseline scan.
- 079391b: `use-exec-form` no longer reports a shell-form `CMD` or `ENTRYPOINT` once the stage sets `SHELL`, or is built from an earlier stage that set it, matching Docker's own build check. A new base image still resets the shell, so a shell-form command after it is still reported.

## 0.11.1

### Patch Changes

- e115553: The clean-package-cache rule no longer slows down on a RUN line that repeats `apk add` many times. A 400 KB line took about 8 seconds and now takes milliseconds, with the same findings.
- d900fe1: `combine-apt-update-install` now counts `apt update` as the update step of an `apt-get install`, and `apt install` as the install step of an `apt-get update`, so the example in the Docker build cache docs is no longer reported.
- 8314c29: Compose files that merge one anchor into more than 100 services are scanned again instead of being refused as an alias attack, and a file that uses aliases 100,000 times scans in about a second instead of more than a minute. Docker Doctor still refuses a file whose aliases repeat more of its values than Compose's YAML decoder allows, and a file that expands to more than 1,000,000 values.
- cb1e768: Compose services that use `provider:` are no longer asked for a restart policy or resource limits, because Compose does not run them as containers. A short `depends_on` list that names only provider services is no longer flagged either, because Compose does not wait on them. Scores can rise for files that have provider services.
- d900fe1: `use-exec-form` no longer reports a shell-form `CMD` or `ENTRYPOINT` that starts with `exec`, such as `ENTRYPOINT exec top -b`, because `exec` hands signals to the command. It still reports one that pipes or runs in the background, such as `CMD exec node x | tee log`.
- d900fe1: `use-pipefail` no longer reports a pipe in a `RUN` when the stage's `SHELL` is `cmd`, `powershell` or `pwsh`, because those shells have no `pipefail` option.
- fd5b15f: `--verbose` code frames and messages now mask the value of a `Cookie` or `Set-Cookie` header and a password attached to curl's `-u` option (`-uuser:password`) when they are quoted from a scanned file. With `--baseline`, a finding on a line that holds such a header or option gets a new fingerprint, so it shows once as new and once as resolved against a baseline saved by an earlier version.
- e115553: A Dockerfile or Compose file that is a device, a FIFO or a link to one now fails the scan with exit code 2 instead of hanging or running out of memory.

## 0.11.0

### Minor Changes

- 0fe184e: Add `--fail-on <error|warning|info|none>` to choose which findings make a scan exit `1`. The default, `error`, keeps the current behavior. `none` reports findings without failing, and an incomplete scan still exits `2`.
- b1c034f: Add `--baseline <report.json>` to fail a scan only on findings that a report saved earlier with `--json` does not have, so a project with findings today can turn on `--fail-on warning` and still catch every new one. Every finding in the `--json` report now has a `fingerprint`, a short key that stays the same from scan to scan while the code the finding points at is unchanged, even when lines above it move or a new release rewords the message. The report `schemaVersion` is now 8. Scores do not change. The bundled skill now checks a change for regressions with `--baseline` instead of counting findings per rule and file.

  For library users, `toJsonReport` now takes one object with named fields (`analyzedFiles`, `baseline`, `diagnostics`, `failures`, `label`, `project`, `score` and `suppressed`) instead of seven positional arguments. Its `diagnostics` and `suppressed` need a `fingerprint` on each finding, which the new `fingerprintDiagnostics(diagnostics, fileContents)` export adds. Pass `baseline: null` unless you compare with a saved report.

### Patch Changes

- d9284c3: Check `RUN apk --update add ...` and other `apk` commands with an option before `add` for a missing `--no-cache`, and accept a global `apk --no-cache add`.
- bb488c8: A bare `RUN yarn`, which is Yarn's default install, is now checked by `avoid-dev-dependencies` like `yarn install`.
- b2bbda5: A config error now names the config file it came from and the real type it found, so a `null` or list `rules` section reads "got null" or "got array" instead of "got object". An invalid severity lists the accepted values: error, warning, info, off.
- b2bbda5: `--config` pointing at a directory now fails with a one-line error that names the path and asks for the config file itself, instead of a raw Node.js module import error. The exit code is still 1.
- 858e10e: A backslash before a newline inside double quotes is now dropped from the word, as a POSIX shell does, instead of staying in it.
- 3b9a31f: An escaped backslash (`\\`) at the end of a line no longer joins the next line into the same shell command, so rules see `rm -rf x` on its own line.
- 4b79237: The terminal report now turns colors off when `NO_COLOR` is set to any non-empty value, as the GitHub Action already expected. `NO_COLOR` wins over `FORCE_COLOR`.
- 4b79237: The interactive scan no longer sleeps for 350 ms before it reports, and the "Scanned" line shows the time the scan took. It also stops printing a worker count, which was never real, and says "1 file" for a single file.
- 4b79237: Every run starts about 20 ms faster. The CLI now loads its agent installer only for `install` and the post-scan agent handoff.
- 2886837: Scans are faster on large or unusual inputs. A Dockerfile with thousands of stages no longer takes seconds to check, an `ignore.files` pattern with adjacent repeats of `**/` no longer stalls the scan, and discovery does less work on large trees.
- b772915: `avoid-dev-dependencies` no longer goes silent when a `RUN` merely contains the text "prune" (for example `node scripts/prune-cache.js`); only a real `npm prune` or `pnpm prune` command suppresses it.
- 91164dd: A quoted environment prefix such as `NODE_ENV="development" npm ci` no longer hides the install from `avoid-dev-dependencies`.
- 1c126e6: Stop a quoted `NODE_ENV=production` inside another `ENV` value from silencing `avoid-dev-dependencies`.
- b2bbda5: A scan flag placed after a subcommand, such as `docker-doctor rules list --json`, now fails with "unknown option" instead of being accepted and ignored. `rules list` has no JSON output. Scan flags still work on either side of the directory. Flags such as `--json` or `--version` go before the subcommand, so `docker-doctor install --version` now fails too. A command-line error now ends with a hint to add `--help`.
- 7da50a3: Diagnostics on a Compose list item or key that follows a `!reset` entry now point at the right line instead of the `!reset` line.
- b2bbda5: A mistyped command such as `docker-doctor instal`, `init`, `help` or `list` now prints "Unknown command" with a suggestion and a pointer to `--help`, instead of "Directory not found". A real directory with that name is still scanned, and the exit code is still 1.
- 2bb31b6: Detect `useradd` with a large UID in exec-form `RUN` shells that pass options before `-c`, such as `["bash", "-o", "pipefail", "-c", "..."]`.
- 4b79237: `--verbose` no longer slows down on large files. A 20,000-line Dockerfile with 40,000 findings went from 27 seconds to under 2.
- b2bbda5: docker-doctor now warns on stderr about an unknown key in the config, such as `rule:` for `rules:` or `ignore.file` for `ignore.files`. The warning names the config file and suggests the closest known key. The warnings about an unknown rule or category name now name the file and suggest a fix too, and a bare rule name such as `no-root-user` gets the full key. A config with more than 20 unknown keys prints the first 20 and a count of the rest. Warnings never change the exit code or the `--json` and `--score` output.
- 4b79237: A warning printed during an interactive scan now starts on its own line instead of after the spinner text.

## 0.10.0

### Minor Changes

- a554274: A Compose override file is now judged with the base file beside it, the way `docker compose` runs them, and `!reset` and `!override` are read as Compose reads them. The rules for resource limits, restart policies and model references no longer flag what the base already sets, and each finding lands in the file where you would fix it. A one-shot job that another service waits on is no longer asked for a restart policy. Scores for most projects with an override file rise. A project whose override resets a setting the base sets can score lower, because Compose runs the service without it.
- 53e911e: Silence one finding with an inline comment: `# docker-doctor-ignore <rule> -- <reason>` above a Dockerfile instruction or on a Compose line, or `# docker-doctor-ignore-file <rule>` at the top of a file. Suppressed findings move to a new `suppressed` list in the JSON report (schema 7, which also drops the unused `column` field) and count toward neither the score nor the exit code. `--no-config` also ignores these comments.
- af17870: Add `--no-config` to scan a repository you did not write without running its `docker-doctor.config.*` file or reading its rule overrides. The bundled skill now tells agents to use the `docker-doctor` on PATH when there is one, so a pinned version runs, and to pass `--no-config` on repositories the user did not author.
- 2f9659d: New rule `no-exposed-unauthenticated-service` warns when a Compose service runs Ollama, Qdrant, or the Docker MCP gateway and publishes a port on all host interfaces without authentication. Bind the port to `127.0.0.1` or reach the service over an internal network.
- e4c5ca7: New Compose rules `no-host-namespaces` and `no-weakened-confinement` report `pid`, `ipc`, `uts`, `cgroup` or `userns_mode` set to `host`, capabilities such as `SYS_ADMIN`, and `unconfined` security options. `no-privileged-service` now reports `cap_add: [ALL]` as an error, and `no-broad-bind-mount` reports `/dev`, `/var`, `/var/lib`, `/var/lib/docker` and `/var/lib/containerd`.
- 45dd097: Add the `no-unsafe-build-features` rule. It reports a `# syntax=` directive that selects a BuildKit frontend other than the official `docker/dockerfile` (a third-party frontend pinned by digest passes), and `RUN --security=insecure` or `RUN --network=host`.
- 09721ae: `no-secrets-in-env` and `no-plaintext-secrets` now report a literal password inside a URL value, such as `DATABASE_URL: postgres://app:pw@db`, and keys such as `ACCESS_TOKEN_EXPIRE_MINUTES` and `TOKEN_LIMIT` are no longer reported as secrets. `no-docker-socket-mount` now reports a socket proxy that can write, such as one with `POST` on together with `CONTAINERS`, `EXEC`, `BUILD`, `SERVICES`, `PLUGINS`, `SWARM`, `AUTH` or `SECRETS`, or a wollomatic proxy that passes `-allowPOST`, `-allowPUT` or `-allowDELETE`, or one that publishes its port on every interface. It covers the common write paths, not every one. These new findings lower scores, and a Dockerfile `ENV` that holds a URL password now exits 1.
- 0d1831c: `no-docker-socket-mount` now reports services that set `use_api_socket: true`, because Compose mounts the Docker socket and copies your registry credentials into the container. Those services now get an error, so a CI gate fails until you decide, and the rule no longer recommends `use_api_socket`. Socket proxy images such as `tecnativa/docker-socket-proxy` may still mount the socket.

### Patch Changes

- dd5a33a: `no-plaintext-secrets` and `no-secrets-in-env` now report AI provider keys such as `OPENAI_KEY` and `LITELLM_MASTER_KEY`, token-shaped values under any key name, and literal secrets in Compose `build.args`. Reports mask token-shaped values. These new detections can lower the score of a project that scored clean before.
- d69e199: `no-broad-bind-mount` no longer reports a read-only mount of `/etc/localtime`, `/etc/timezone` or `/etc/ssl/certs`, and it still reports the same paths mounted writable. `useradd-no-log-init` now follows hadolint DL3046 and reports only a `useradd` that runs with a UID of six or more digits and no `-l`, so a plain `useradd` and a quoted `echo "useradd"` scan clean. `use-pipefail` no longer counts the bar in a `case` pattern, in `$(( ))` or `${ }`, or in an escaped `\|` as a pipe. `no-add-remote` now reports a quoted or JSON-array `ADD` URL, and `prefer-copy-over-add` no longer calls that URL a plain file. `avoid-dev-dependencies` now honours `NPM_CONFIG_PRODUCTION=true` and `NPM_CONFIG_OMIT=dev` (as `ENV` or inline) and an earlier `export NODE_ENV=production` in the same `RUN`. `no-exposed-unauthenticated-service` no longer reports a Qdrant service that sets `env_file` or mounts a file under `/qdrant/config`, because the API key can come from there. `no-root-user` and `prefer-slim-base` no longer report `docker/sandbox-templates` images, which run as a non-root user by default.

## 0.9.1

### Patch Changes

- e76b2ea: A Compose file that uses the merge tags `!reset` or `!override` no longer prints an `Unresolved tag` YAMLWarning on stderr for each tag on every scan. The tags are valid Compose, so the warning was noise, and the values under them are read as before. A Compose file with a YAML error is still reported with its line and column.
- 935de53: A coding agent launched from the post-scan handoff no longer outlives docker-doctor. Pressing Ctrl-C while the agent worked used to close docker-doctor, which left the agent running and competing with your shell for the terminal. docker-doctor now keeps waiting until the agent exits and leaves Ctrl-C to the agent. A SIGTERM sent to docker-doctor is passed on to the agent, and docker-doctor then exits with code 143 as before once the agent has exited. On Linux, copying the handoff prompt no longer crashes docker-doctor when `wl-copy` exits before it reads the prompt, as it does without a Wayland session. docker-doctor now tries `xclip` and `xsel` next, and prints the prompt when none of them works.
- e76b2ea: `order-layers` no longer reports a `pip install` of the project itself after `COPY . .`, since that install cannot move above the copy. It skips `pip install .`, `pip install -e .` and `pip install ".[dev]"` when the command has `--no-deps` or when a `pip install` of the dependencies already ran earlier in the same stage, before the copy. Upgrading `pip`, `setuptools` or `wheel`, or running another tool's install such as `npm ci`, does not count as that install. A bare `pip install .` with no earlier install is still reported, and so are `pip install -r requirements.txt` and `npm install -g pnpm`, whose downloads can move above the copy.
- 562f174: Rule messages and `--verbose` code frames no longer repeat more kinds of credentials from the scanned files. The query string of a URL is shown as `?***`, which covers signed links such as `https://host/a.tgz?token=...` and S3 `X-Amz-Signature` URLs. The value of an `Authorization` or `Proxy-Authorization` header, of a header whose name looks secret such as `PRIVATE-TOKEN` or `X-API-Key`, and of `-u`, `--user` or `--proxy-user` in `curl -u user:password` is shown as `***`. A numeric `-u 1000:1000` stays visible. A YAML line such as `POSTGRES_PASSWORD: value` and the old `ENV KEY value` form of a Dockerfile are masked the same way. The `--verbose` code frames used to print the file as written, including the secret a rule had just flagged. They now mask each line. Masking a file with a very long run of characters such as `a.a.a.` used to take minutes. It now takes milliseconds. `.docker-doctor/diagnostics.json` also replaces invisible Unicode in the project's file names, as it already did for the file names of findings.
- d112e09: `no-secrets-in-env` and `no-plaintext-secrets` no longer report a key that only describes a credential. A key is skipped when its last word says where the credential lives (`file`, `path`, `dir`, `sock`, `socket`), how long it lasts or how long it is (`ttl`, `timeout`, `seconds`, `length`), which one it is or which scheme guards it (`name`, `type`, `mode`, `driver`, `method`, `policy`, `provider`, `algorithm`), or whether it is on (`enabled`, `disabled`). That clears `SSH_AUTH_SOCK=/run/host-services/ssh-auth.sock`, `TOKEN_TTL_SECONDS=3600`, `AUTH_DRIVER=session`, `SECRET_NAME=my-app-secret`, `PASSWORD_POLICY=strict`, `PASSWORD_MIN_LENGTH=12` and `POSTGRES_HOST_AUTH_METHOD=trust`. The values `0` and `1` now count as on/off switches, which clears `MYSQL_RANDOM_ROOT_PASSWORD=1`. A key that ends in a word that can hold the credential itself, such as `AUTH_HEADER`, `PASSWORD_HASH`, `SECRET_KEY` or `API_TOKEN_ID`, is still reported. Because `no-secrets-in-env` reports an error, the score rises for files where these keys were the only finding. Rule messages also stop masking the value of such a key as `***`, since it is not a credential.

## 0.9.0

### Minor Changes

- dd6fd5a: `parseCompose` now returns a `ComposeValue`, and `runComposeRules` and `isAnalyzableCompose` take one. Both `ComposeValue` and `ComposeMapping` are exported. A TypeScript caller that passed these functions an `unknown` value passes the result of `parseCompose` instead. Nothing changes at run time.

## 0.8.0

### Minor Changes

- eb5d0c0: The score now averages only over the files Docker Doctor could check. A Dockerfile with no instructions, such as an empty or comment-only file, no longer counts. Neither does a Compose file with no services, no top-level `models` and no `version` key. Such files have no findings, so they used to raise the score. When no file could be checked, there is no score. `--json` reports `score` and `label` as `null`, `--score` prints nothing, and the terminal report says why instead of showing a score box. This also applies to a directory with no Dockerfile or Compose file, which used to report 100 in `--json` and `--score`. Exit codes are unchanged.

  The JSON report `schemaVersion` is now 6. It adds `analyzedFiles`, the number of files the score averages over, and lists `failures` in discovery order on every run. The GitHub Action leaves its `score` and `label` outputs empty when there is no score, and its commit status is `error` when no file could be analyzed.

  For library users, `calculateScore` now requires the number of analyzed files and returns a `null` score and label for 0. `toJsonReport` requires `failures` and `analyzedFiles`. The new exports `isAnalyzableDockerfile` and `isAnalyzableCompose` decide which files count.

### Patch Changes

- 0e6fbc9: The README and the bundled `docker-doctor` skill say which files count as analyzed and that a scan with no analyzed file has no score. The skill's `--score` row says it prints nothing in that case.
- 497266c: The README now says the score averages the penalty over the analyzed files, as it has since 0.7.0. It no longer claims the score never reaches 0. Rounding gives 0 at an average penalty of about 371 per file.
- d9b100b: Rule messages no longer repeat credentials from the scanned files. The user name and password in a URL such as `https://user:token@host` are shown as `***`. A URL with a user name only, such as `ssh://git@host/repo.git`, is masked the same way. The value of a secret-like `KEY=value` or `--flag value` is shown as `***` too. This applies in the terminal, `--json`, `.docker-doctor/` and the agent handoff. A Compose file that fails to parse is reported with its line and column only. The YAML source lines are left out. The agent handoff also replaces invisible Unicode with a space. That covers C1 controls, zero-width and bidi control characters, the BOM, line and paragraph separators, and tag characters.
- c76f7f3: Eight rule verdicts are corrected. Some files gain findings and some lose them.

  These changes add findings. `avoid-dev-dependencies` reports `bun install` and `pnpm install` under `NODE_ENV=production`. Bun and pnpm 10 and later install devDependencies anyway. `clean-package-cache` reports an apt cache mount on `/var/cache/apt` alone, which leaves the package lists in the layer. `clean-package-cache` also reports an `apk add` whose only `--no-cache` belongs to another command, such as `pip install --no-cache-dir`. An `rm` inside a quoted string no longer counts as cleanup. `pin-image-version` reports `FROM golang AS golang`, which pulls the untagged image. `useradd-no-log-init` reports `useradd -gwheel`, where the `l` belongs to the group name.

  These changes remove findings. `avoid-dev-dependencies` reads `NODE_ENV` from `ARG NODE_ENV=production`, alone or copied with `ENV NODE_ENV=$NODE_ENV`. `clean-package-cache` accepts `rm --recursive --force`. `sort-multiline-args` skips option values such as `apk add --virtual .build-deps` and `apt-get install -o Key=Value`. `useradd-no-log-init` accepts `useradd -lu1000`.

- 497266c: The bundled `docker-doctor` skill no longer treats a steady score as proof that a change is safe. Since 0.7.0 the score averages over the analyzed files, so a new error in one file of a large project can move it by a single point. The skill now compares the exit code and the number of findings per rule before and after a change, and uses the score as a coarse signal. It also says that `rules explain` prints the rule's category, default severity and description next to the same fix text as `Help:`.
- 475045e: The CLI's runtime dependencies are updated: `yaml` to `^2.9.1` and `chalk` to `^6.0.1`. Scan results and output do not change.

## 0.7.0

### Minor Changes

- c752e18: The health score now averages the penalty over the files it analyzed. Before, it added up every finding in the scan, so a repository with many Dockerfiles or Compose files scored near 0 even when each file had only a couple of warnings. A project with one Docker file scores the same as before. A project with several files scores higher, and its score now moves when a typical file gets better or worse.

  Exit codes are unchanged. An `error`-severity finding still fails the scan whatever the score is. The JSON report `schemaVersion` is now 5. `calculateScore` takes the number of analyzed files as an optional second argument.

## 0.6.1

### Patch Changes

- d3ffd60: A `docker-doctor.config.ts`, `.js`, `.mjs` or `.cjs` now loads on Windows, and from a project whose path contains `#`, `?` or `%`. The CLI imported the config by its bare path. Node rejects a drive-letter path with `ERR_UNSUPPORTED_ESM_URL_SCHEME` and misreads a path that contains URL characters. JSON and YAML configs always loaded.
- 9f98188: Fix nine false positives on correct Dockerfiles. `useradd-no-log-init` accepts `-l`, the short form of `--no-log-init`, also inside a cluster such as `-rl`. `absolute-workdir` reads a quoted path such as `WORKDIR "/app"` the way BuildKit does. `clean-package-cache` recognizes any recursive `rm` that removes the apt lists or the apk cache, such as `rm -fr`, `rm -r` and `rm -rf /tmp/* /var/lib/apt/lists/*`. `sort-multiline-args` ends a package list at the newline inside a heredoc body. The pinning rules and `prefer-slim-base` treat `node:$TAG` as a variable, like `node:${TAG}`. `avoid-dev-dependencies` skips installs that run under `ENV NODE_ENV=production` and `yarn install --production=true`. `prefer-slim-base` checks only the stages that reach the final image and recognizes Chainguard, Wolfi, UBI minimal and micro, chiseled and minideb bases. `no-root-user` accepts distroless `:nonroot` images, which do not run as root. `no-add-remote` no longer reports a download verified with `ADD --checksum`.
- 1adb12a: The post-scan handoff now uses the directory you scanned. A launched agent starts in that directory instead of the shell's, the launch confirmation names it, and the prompt says which directory its file paths are relative to. `.docker-doctor/` contains its own `.gitignore`, so it stays untracked when you scan a subdirectory of a repository. docker-doctor writes the scaffolded workflow at the repository root, where GitHub runs it, and passes the scanned subdirectory as the action's `directory` input.
- 9d5a558: `avoid-dev-dependencies`, `avoid-run-cd` and `use-multi-stage` now look past BuildKit flags on `RUN`. They used to take `--mount=type=cache,…` for the command and report nothing, so `RUN --mount=type=cache,target=/root/.npm npm ci` went unreported. `no-privileged-service` reports the other spellings Compose reads as true (`privileged: "true"`, `yes`, `on`), and a bind mount with `read_only: "true"` counts as read-only. The Dockerfile parser accepts any word as a heredoc delimiter, as BuildKit does. `RUN <<END-OF-SCRIPT` and `COPY <<nginx.conf …` used to fail the scan with a false "unterminated heredoc" error.
- 2930957: A scan that finds no Dockerfile or Compose file now says so instead of printing "No issues found" and a 100/100 score. `--json` and `--score` keep their output and add a warning on stderr. When docker-doctor can't analyze a file, the terminal report no longer calls the project healthy or offers a share link, and it says how many files it left out. `ignore.files` accepts a trailing `/` for a whole directory, so `vendor/` means `vendor/**`, and ignores a leading `./`. The docs already used both spellings. The "Scanned N files" line no longer counts `.dockerignore` files. The bundled skill explains exit code 2 and no longer says `rules explain` needs the full rule key.
- d35a759: `no-secrets-in-env` and `no-plaintext-secrets` no longer report a key that names the file a secret is stored in, such as `POSTGRES_PASSWORD_FILE=/run/secrets/pg` or `TLS_PRIVATE_KEY_PATH`. That is the Docker secrets setup both rules recommend. They also skip on/off values under a secret-shaped key, such as `AUTH_ENABLED=true` and `MYSQL_ALLOW_EMPTY_PASSWORD=yes`. Both rules still report a literal value under a credential-shaped key.

## 0.6.0

### Minor Changes

- f3a15f8: The JSON report (`--json`, schema 4) now includes `failures[]`, one entry with the error message for every discovered file that could not be read or parsed. The GitHub Action marks those files as Unanalyzed, says so in the summary, and fails the pull request check regardless of `blocking`. Before, an unparseable Dockerfile rendered as Clean with a score of 100.

### Patch Changes

- 23deed0: `--config` paths now resolve from the current directory like every other flag, so the Action's `config` input is relative to the repository root, the same as `directory`. A path that only exists relative to the scanned directory still loads, with a warning. A missing scan target or a file passed as the scan target now gets a plain error instead of a raw `scandir` failure. The terminal migration notice counts files instead of findings. The scaffolded workflow grants `statuses: write`, which the Action's default commit status needs, and uses `actions/checkout@v7`. `rules explain` accepts the short rule name, such as `no-root-user`.
- 478cc64: A subdirectory that cannot be read, such as a root-owned `data/` volume directory, no longer fails the whole scan. docker-doctor skips it and prints a warning on stderr. Discovery also skips well-known dependency, VCS and cache directories (`.venv`, `__pycache__`, `.yarn`, `coverage`, `.cache` and others), and it no longer walks a directory excluded by an `ignore.files` pattern ending in `/**`.
- 632961c: Fix ten wrong verdicts. The Dockerfile parser no longer ends a `\`-continued instruction at a blank line (BuildKit skips those lines too), so the rules see the whole instruction. `no-secrets-in-env` ignores empty quoted defaults such as `ARG TOKEN=""`. `combine-apt-update-install`, `clean-package-cache` and `sort-multiline-args` recognize `apt-get <options> install`. `avoid-dev-dependencies` checks each command for npm, yarn, pnpm or bun running a bare project install, so it skips global installs, named-package installs and production installs (`--omit=dev`, `--only=production`, `--prod`, `NODE_ENV=production`). `prefer-copy-over-add` exempts every tar format ADD auto-extracts, including `.tar.xz` and `.tar.bz2`, and reports `.zip`, which ADD copies without extracting. `sort-multiline-args` sorts only the package list, not the command text around it. `use-dockerignore` accepts BuildKit's per-Dockerfile `<name>.dockerignore`. `use-multi-stage` counts `make` and `cmake` only where a command starts, so `apk add make` is not a build step. Compose bind mounts from `${PWD}/…` are project paths, and a source that starts with any other variable with no default names no known host path. `no-plaintext-secrets` reports unquoted numeric values such as `POSTGRES_PASSWORD: 123456`.

## 0.5.3

### Patch Changes

- f538085: Add two Compose rules for host bind mounts. `no-broad-bind-mount` (warning) reports services that bind-mount the host root, the home directory or a hidden directory under it, a parent of the project, or a system directory such as `/etc` or `/proc`. `prefer-read-only-bind-mount` (info) reports bind mounts outside the project that are not marked `:ro` / `read_only: true`. Both rules exist because a writable host mount is the foothold for VM-escape bugs like CVE-2026-77179 in Docker Desktop and Docker Sandboxes; mounting less and mounting read-only is the defense that does not depend on the hypervisor.

## 0.5.2

### Patch Changes

- 590ea75: Fix three discovery false positives: `<name>.dockerignore` files (BuildKit's per-Dockerfile ignore convention) are no longer scanned as Dockerfiles, Dockerfiles with no instructions no longer produce `no-root-user` / `require-labels` findings, and discovered paths are always `/`-separated so the `.dockerignore` check and the JSON report behave the same on Windows.
- 66816aa: The post-scan wizard now reports a failed write (workflow scaffold, `.docker-doctor/`, `.gitignore`) and exits non-zero instead of silently pretending it succeeded; `.docker-doctor/diagnostics.json` flattens messages and paths the same way the per-rule `.txt` files already did; and every CLI error path sets the exit code instead of calling `process.exit`, so piped output is never cut short.
- 5b03d3d: Every diagnostic in the `--json` report (and in `.docker-doctor/diagnostics.json`) now carries its rule's `category`, so consumers no longer need a second `rules list` call to group findings. The report `schemaVersion` is now `3`; all existing fields are unchanged.
- 61264f3: Raise the supported Node.js floor to 22.18. The CLI's dependencies already required Node 22, and `docker-doctor.config.ts` only loads on runtimes that strip TypeScript types natively (22.18+). On an older Node the CLI now explains the `.ts` config failure and points at the YAML/JSON alternatives instead of printing `Unknown file extension ".ts"`.
- d9b9a43: Fix four false results from reading shell text without quote awareness: a `<<EOF` inside a quoted string no longer opens a heredoc, a heredoc that never closes now fails the file (exit 2, "scan incomplete") instead of silently dropping every instruction after it, `avoid-run-cd` only flags `cd` in command position (`/opt/cd` and `cd.tar.gz` no longer match), `use-pipefail` ignores `|` inside quoted arguments, and a `services:` written as a YAML list is treated as invalid Compose rather than as services named `0`, `1`, …
- c30dd7f: The bundled `docker-doctor` skill no longer claims that category severities other than `"off"` are ignored — `categories` entries cascade to every rule in the category unless a per-rule entry overrides them.

## 0.5.1

### Patch Changes

- 8bded00: `no-docker-socket-mount` compared the volume source against the literal `/var/run/docker.sock`, so it caught 1 of the 5 ways agent stacks mount the socket. The rule now resolves `${VAR:-default}` interpolation to the default and matches the socket by name on any path-shaped source, which covers:

  - `${DOCKER_SOCK:-/var/run/docker.sock}`, the mcp-gateway pattern
  - `/run/docker.sock` on systemd hosts
  - rootless and Docker Desktop sockets under a home directory
  - `//var/run/docker.sock` from Git Bash on Windows
  - the `\\.\pipe\docker_engine` named pipe

  A `${VAR}` source with no default names no host path, so the rule flags it only when the target is `/var/run/docker.sock`.

  `pin-model-version` now checks the service-level `provider: { type: model }` syntax (Compose 2.35 to 2.37, still used in the compose-for-agents examples) as well as the top-level `models:` element.

- fed7f98: `require-resource-limits` only looked at `deploy.resources.limits`, so it warned services that set limits through the service-level `mem_limit`, `cpus`, or `cpu_quota` keys. Those keys are the older spelling of the same limits, still in the Compose specification and applied the same way by `docker compose`, and now satisfy the rule.

  `no-plaintext-secrets` and `no-secrets-in-env` now share one definition of a literal secret value. A URL without embedded credentials (`AUTH_URL: http://auth:8080`, `TOKEN_ENDPOINT: https://id.example.com/oauth/token`) names an endpoint, so the rules skip it; a URL carrying `user:password@` still counts. The key patterns also gain the spellings agent stacks use: `PGPASSWORD`-style names with no separator before `PASSWORD`, `APIKEY`, and `PAT` as in `GITHUB_PAT`. `PATH` and `PATTERN` stay clean.

## 0.5.0

### Minor Changes

- c1218ff: Understand the Compose `models:` element (Docker Model Runner) with two new rules: `undefined-model-reference` (error) flags service-level model references with no matching top-level declaration, and `pin-model-version` (warning) flags model artifacts with no tag or a `latest` tag. Unpinned weights change behavior with nothing visible in version control.
- 9ee6eec: Add three Compose security rules aimed at agent-era compose files: `no-privileged-service` (error) flags `privileged: true`, `no-docker-socket-mount` (error) flags bind mounts of `/var/run/docker.sock` in short or long volume syntax, and `no-plaintext-secrets` (warning) flags literal credential values in `environment`. Because new rules add findings, existing projects can score lower than on 0.4.x.
- 536d47c: Implement `ignore.files`. The config key was documented, typed, and validated but consumed by nothing. Glob patterns (`vendored/**`, `**/Dockerfile.test`) now exclude matching files from discovery: they produce no diagnostics, don't affect the score, and don't appear in the report's `project` lists. `**` crosses directories; `*` and `?` stay within one path segment.
- 12c7279: Add the `pin-service-image` Compose rule (warning): flags service `image:` references with no tag or with the mutable `latest` tag, mirroring `pin-image-version` for Dockerfiles. Services with a `build:` context and `${VAR}`-templated references are skipped.
- 8aedfe8: `--score` now exits non-zero on the same condition as every other mode: an `error`-severity diagnostic is present. It previously exited 1 when the score was below 50, so the same project could pass with `--json` and fail with `--score`. If you relied on the old threshold as a CI gate, compare the printed score yourself (e.g. `[ "$(docker-doctor . --score)" -ge 50 ]`).

### Patch Changes

- d444521: Check services with an empty body. `services: { web: }` was skipped by every Compose rule, so the least-configured service in the file produced zero findings. An empty service now reports missing restart policy, resource limits, and the rest like any other service.
- 3e1e0f9: Recognize Docker Hardened Images (`dhi.io/…`): `prefer-slim-base` no longer flags them as heavy bases, and `no-root-user` treats their runtime variants as nonroot by default (`-dev` variants still report). Moving to a hardened base no longer costs score points.

## 0.4.4

### Patch Changes

- 035da22: `clean-package-cache` no longer flags `RUN` instructions that keep apt/apk caches in BuildKit cache mounts (`--mount=type=cache,target=/var/cache/apt`, the pattern Docker documents). A cache mount elsewhere, or a bind mount, still warns.
- 186801a: Compose diagnostics now include the line number of the offending service or key, so terminal output and the GitHub Action's file links point to the correct line instead of the top of the file. Keys that only exist through YAML merge keys (`<<: *anchor`) fall back to the service line.
- 74eba7b: Comment lines inside a line continuation no longer appear in an instruction's `raw` text. They made `sort-multiline-args` misread commented package lists as unsorted. Heredoc bodies keep their `#` lines, since those are shell content.

## 0.4.3

### Patch Changes

- 485a1ee: Sanitize scanned file paths before they reach a coding agent. Rule messages were already flattened, but the paths beside them were interpolated raw into both the handoff prompt and the `.docker-doctor/*.txt` reports, so a filename containing newlines could introduce its own line into an agent's instructions. Those per-rule reports now also flatten the message, matching the prompt.
- 37b3f7d: Warn when a config names a rule or category that does not exist. Keys are matched exactly, so a typo'd rule key — or a category written as `security` instead of `Security` — used to be accepted and then silently match nothing, leaving a suppression the user believed was active doing nothing. Unknown keys are reported on stderr rather than failing the scan, so a config naming a rule removed in a later release still runs.
- 1cda220: Fix `use-exec-form` missing bracket-wrapped `CMD`/`ENTRYPOINT` args that are not valid JSON. `CMD [node, index.js]` was accepted as exec form because the rule only checked for a leading `[` and a trailing `]`, but Docker treats anything that is not a JSON string array as shell form and runs it under `/bin/sh -c` — exactly what the rule exists to flag. Single-quoted elements and trailing commas were missed the same way.

  Exec-form detection now lives in one place, `parseExecForm` in `parsers/`, which `use-exec-form` and `use-pipefail` both use, so the two rules can no longer disagree about what exec form is. This surfaces new warnings on Dockerfiles that previously passed; the fix is to quote the elements (`CMD ["node", "index.js"]`).

- 8105153: Fix `use-pipefail` so its verdict reflects how Docker actually runs a `RUN`.

  - **`SHELL` is honoured.** The rule's own docs prescribe `SHELL ["/bin/bash", "-o", "pipefail", "-c"]` as the fix, but applying it never cleared the warning, because only the single `RUN` line was inspected. The active shell is now tracked per stage: a stage reached `FROM <previous stage>` inherits it, while a fresh base image or `scratch` resets it, matching BuildKit.
  - **Exec-form `RUN` is judged on its own argv.** `RUN ["/bin/bash", "-o", "pipefail", "-c", "…"]` no longer warns. Conversely, a `SHELL` directive no longer suppresses the warning for an exec-form `RUN` that execs a different shell — Docker runs that argv directly, so the `SHELL` prefix never applies. **This surfaces new warnings on Dockerfiles that previously passed.**
  - **Interior comments no longer flip the verdict.** The check reads the instruction's args, which have comment lines stripped, rather than the raw text. A `# TODO: use set -o pipefail` comment no longer silences a real finding, and a `# avoid curl | sh` comment no longer invents one.
  - **Pipefail detection requires the option adjacent to its flag.** The previous bare-substring match exempted any line merely containing the word. Lines such as `set -o errexit && echo pipefail | tee log` and `ssh -o StrictHostKeyChecking=no h | grep pipefail` now warn. The new pattern is also linear, replacing one that backtracked pathologically on long `RUN` lines.

  Known limitation: quoting is invisible to the check, so `RUN echo "set -o pipefail" >> .bashrc && cat x | grep y` still reads as configuring the option. Tracked as a `test.todo` alongside the existing quoted-pipes case.

- 77f056a: Reword all 25 rule summaries into one imperative voice ("Run the container as a non-root user", "Use multi-stage builds", "Add a .dockerignore file") and format code tokens in help text as backticks (`USER node`, `apk add --no-cache`). `rules list`, `rules explain`, and the docs show the new wording; rule keys, severities, and diagnostic messages are unchanged.
- 4a600a4: Route every rule through one `FROM` parser. `use-pipefail` carried its own regex, which required each `--flag` to precede the base image and lost the stage name when one followed it, so `FROM base --platform=linux/amd64 AS app` never registered `app` as a stage and later stages built on it stopped inheriting its `SHELL`. It now uses the shared `parseFromArgs`, as `pin-image-version` and `prefer-slim-base` already did, and `collectStageAliases` is built on it too.

  The reserved empty base is now recognised the same way everywhere via `isScratch`. `pin-image-version` compared case-sensitively while `use-pipefail` lowercased first, so `FROM SCRATCH` was reported as an image that "does not specify a tag" by one rule and treated as the empty stage by the other. It is treated as the empty stage everywhere now, so that diagnostic no longer appears.

- d78d960: Teach `no-root-user` and `avoid-dev-dependencies` about multi-stage inheritance. A stage built `FROM <previous stage>` inherits that stage's image config and layers, but `no-root-user` reset `USER` to root on every `FROM`, reporting a false positive when the parent stage had already dropped privileges, and `avoid-dev-dependencies` audited only the instructions after the last `FROM`, missing dev installs whose layers the final image inherits from a parent stage. Both rules now resolve the stage chain through a shared `parseFromArgs` helper in the image-ref parser.

## 0.4.2

### Patch Changes

- a458b4c: Sanitize scanned-file content before it enters agent handoff prompts, label it as untrusted data, and ask for explicit confirmation before launching an agent with its skip-approvals flag.
- d235f97: `categories` severity values other than "off" now actually override rule severities (previously they were silently ignored), and category handling moved into the core runners so programmatic API consumers get the same results as the CLI.
- f2a983a: Resolve YAML merge keys (`<<: *anchor`) when parsing Compose files, eliminating false `require-restart-policy` / `require-resource-limits` warnings on services that inherit those settings from an extension field.
- 37cca50: Discovered Dockerfiles, Compose files and `.dockerignore` files are now returned in sorted order, so repeated scans of an unchanged project produce byte-identical JSON reports (apart from the timestamp) and stable PR-comment row ordering. Previously the concurrent workspace walk emitted files in I/O-completion order.
- 34dc094: Fix the Dockerfile parser treating shell `<<` (arithmetic, here-strings) as a heredoc opener, which silently swallowed the rest of the file and produced false diagnostics.
- bfde65a: Declare `engines.node >= 20.11.0`. The CLI already required Node 20.11+ at runtime (`Array.prototype.toSorted`, `import.meta.dirname`); npm now warns at install time instead of crashing at first run on older Node.
- 3a41a43: Add a "What it catches" section with a before/after layer-ordering example, and correct the rule count to 25.
- bba2a18: Three rule-accuracy fixes: `no-root-user` now detects `USER root:root`, `USER root:0` and other `user:group` root spellings; `prefer-slim-base` recognizes minimal images by name (`alpine`, `busybox`, distroless) instead of only by tag, removing false positives on `alpine:3.19`; `use-dockerignore` now requires a `.dockerignore` next to the Dockerfile or at the scan root, instead of accepting any `.dockerignore` anywhere in the workspace.
- fc5569d: Exit with status 2 when a Dockerfile or Compose file cannot be read or parsed, and list the affected files on stderr. Previously an unparseable file contributed no diagnostics and the run could report a perfect score with exit 0 — a green CI gate over a file that was never analyzed.
- a581f49: The interactive wizard now scaffolds `.github/workflows/docker-doctor.yml` into the scanned directory instead of the current working directory, and asks before overwriting an existing workflow file (declining, or a non-interactive run, keeps the existing file).

## 0.4.1

### Patch Changes

- 152c0c8: Update document the `--global` install flag and the Docker Sandboxes kit.

## 0.4.0

### Minor Changes

- d2a7a45: Add `--global` flag to `docker-doctor install` — installs the agent skill into each agent's global skills directory (e.g. `~/.claude/skills`) instead of the current project. Groundwork for the Docker Sandboxes kit.

## 0.3.4

### Patch Changes

- 23be7e4: Tag the shared score URL with `utm_source=cli&utm_medium=terminal` so site analytics can tell the person who ran the scan apart from the visitors who follow their shared link.

## 0.3.3

### Patch Changes

- 42088be: Update tsdown dts generator config for typescript 7 support
- 78ae451: The post-scan wizard scaffolds workflows against `PunGrumpy/docker-doctor@v1` — the GitHub Action is now versioned independently of the CLI, with a floating major tag that moves only when the action itself changes.

## 0.3.2

### Patch Changes

- 1d838c6: Add a GitHub Action for running Docker Doctor in CI. `uses: PunGrumpy/docker-doctor@v0` scans the repository on every pull request and posts a sticky summary comment: a per-file status table, the health score linking to a shareable score card, and every finding linked to the exact line at the scanned commit. The gate is advisory by default and can be raised with `blocking: warning | error` (pull requests only — pushes never fail), and the score and per-severity counts are exposed as step outputs. The action is versioned in lockstep with the CLI: every release moves a floating major tag (`v0`, later `v1`) plus an exact `v<version>` tag for reproducible pins.

  The post-scan wizard's "Add Docker Doctor to GitHub Actions?" step now scaffolds a workflow that uses the action. It previously wrote a workflow invoking `bunx docker-doctor`, an npm package that does not exist.

## 0.3.1

### Patch Changes

- 3546391: Add coding-agent integration: a `docker-doctor install` command that installs the bundled agent skill for any agent-install-supported coding agent (Claude Code, Cursor, Codex, OpenCode, and more), and a post-scan handoff that replaces the old "View rules list" prompt — when a scan finds issues, the CLI now offers to launch a detected agent (`claude`, `codex`, `cursor-agent`) with the issues as its prompt, or copy that prompt to the clipboard. Handoffs write the full report to `.docker-doctor/` (auto-gitignored) and install the skill for the chosen agent.
- e6e7e88: Export the `DockerDoctorConfig` type (plus `RuleCategory`) and a `defineConfig` helper for typed `docker-doctor.config.ts` files, and fix the config type's `categories` field to accept a subset of categories (`Partial<Record<…>>`) — matching the validator's actual behavior and the documented examples.
- b730028: Support `docker-doctor.config.yaml` / `.yml` config files (resolved after `.json`, and via `--config`). A JSON Schema generated from the rule set is published at https://docker-doctor.vercel.app/schema.json for editor autocomplete/validation in YAML (`# yaml-language-server: $schema=…`) and JSON (`"$schema"` key) configs.

## 0.3.0

### Minor Changes

- 77aed82: Replace the saturating score formula with a monotonic, asymptotic curve.

  The score used to be `100 - penalty` (floored at 0), which meant any project with roughly 10 errors or 25 warnings scored exactly 0 and stayed there no matter how much worse it got — the score became inert on messy repos, and score-regression checks (e.g. "re-scan, confirm the score did not drop") stopped working once a project hit the floor.

  The score is now `round(100 * e^(-penalty / 70))`, using the same per-severity penalty weights as before (error 10, warning 4, info 1). This curve approaches 0 without ever getting stuck there, so the score keeps moving and stays meaningful across the whole range.

  **Breaking:**

  - Score values have changed. A given set of diagnostics will now produce a different numeric score than before (e.g. a single error used to score 90, now scores ~87; a project that used to floor at 0 will now show a small nonzero number that keeps decreasing as issues pile up).
  - Existing badges, dashboards, or stored scores will show different numbers after upgrading — this is expected, not a regression.
  - The `Excellent 🏆` / `Good ✅` / `Needs Work ⚠️` / `Critical 🚨` label thresholds (>=90 / >=75 / >=50 / below) are unchanged.
  - The JSON report now includes a `schemaVersion` field (currently `2`) to make future score/shape changes detectable.

### Patch Changes

- ff17a27: The Dockerfile parser now understands heredoc (`<<EOF`) syntax — bodies are folded into the owning instruction instead of being mis-parsed as separate instructions — so content-based rules now inspect heredoc commands and phantom instructions no longer appear.
- 21fb2e8: `effect` is no longer a runtime dependency of `@docker-doctor/cli`. The single `Schema.Struct` used to validate `docker-doctor.config.*` and the three `Data.TaggedError` error classes (`ConfigError`, `ParseError`, `FileNotFoundError`) have been replaced with a hand-rolled validator and plain `Error` subclasses that preserve the exact same validation rules, error `_tag` discriminants, and public API. The package's public types no longer reference `effect/Schema`, so consumers no longer pull in a pinned pre-release beta package for a tiny surface area.
- 9b855c5: Fixed the "Docs:" link printed after every scan. It previously pointed at `https://github.com/PunGrumpy/docker-doctor/docs`, which 404s (there is no `docs/` directory in the repository). It now points at `https://docker-doctor.vercel.app`, the project's actual documentation site.
- 859f48c: Fix four rule-specificity bugs in the Dockerfile rule engine:

  - `no-root-user` now resets its tracked user at each `FROM` (build stage), instead of letting a `USER` set in an earlier stage (e.g. a builder) silently satisfy the check for a later stage that never sets one. Multi-stage Dockerfiles may now surface a new diagnostic here.
  - `no-add-remote`, `prefer-copy-over-add`, and `use-dockerignore` now read the first non-flag operand of `ADD`/`COPY` instead of always taking the first whitespace-separated token, so a leading flag like `--chown` or `--from` no longer silently disables the check (e.g. `ADD --chown=node:node https://...` now correctly trips `no-add-remote`). As a side effect, `use-dockerignore` now explicitly skips `COPY --from=<stage>` since that never reads the build context. These fixes may surface new diagnostics.
  - `no-secrets-in-env` no longer matches secret keywords as an unanchored substring, so keys like `AUTHOR` or `OAUTH_ISSUER_URL` no longer false-positive as "potential secret found" (this is the only error-severity rule, so this previously failed CI on Dockerfiles with no secrets). Genuine segment matches like `DB_PASSWORD` still match. This removes diagnostics.
  - `order-layers` now resets its copy-tracking at each build stage, so a copy-everything in an earlier stage no longer implicates an install command in a later, correctly-ordered stage, and no longer substring-matches `"src"` anywhere in a path (e.g. `/usr/src/lib`, `mysrcdir`). This removes diagnostics.

  These are bug fixes to rule specificity; expect docker-doctor scores to move on existing Dockerfiles as false negatives are corrected and false positives are removed.

- a5641ab: Piped or redirected `--json`/`--score` output is no longer silently truncated. The scan action's output paths used `process.exit()` right after `console.log()`, which could abort the process before the async write to a pipe/file finished flushing. They now set `process.exitCode` and return, letting Node exit naturally once stdout has fully drained. Exit codes (`--score` below 50 exits 1; `--json`/default exit 1 on any error-severity diagnostic) are unchanged.

  The score threshold table (labels/emoji at 90/75/50/0) is now exported as `SCORE_BUCKETS` (and `getScoreBucket`) from `@docker-doctor/core`, replacing what used to be duplicated inline logic in `calculateScore`. The printed/JSON `label` strings are byte-identical to before.

- b4cc9a3: Fix image-reference parsing in `pin-image-version` and `prefer-slim-base`, which both used to split on the first `:` and got several common forms wrong:

  - Images with a registry port (`myregistry.example.com:5000/team/app`) are no longer mistaken for pinned/tagged just because the port number looks like a tag. `pin-image-version` now correctly flags these as unpinned.
  - Digest-pinned images (`node@sha256:...`) are no longer misread as an untagged full-OS image by `prefer-slim-base` — the strongest possible pin is now recognized and silently accepted by both rules.
  - Multi-stage build aliases (`FROM builder`, referencing an earlier `FROM ... AS builder`) are no longer flagged as unpinned or non-slim.
  - `${ARG}`-driven base images are skipped instead of producing a false diagnostic, since the actual image can't be determined statically.

  Image-reference parsing is now handled by a single shared parser (`parseImageRef`/`collectStageAliases` in `@docker-doctor/core`) instead of duplicated ad-hoc string splitting in each rule. Expect diagnostics to change on Dockerfiles that use registry ports, digest pins, or multi-stage aliases as their `FROM` target.

## 0.2.1

### Patch Changes

- 62078a3: Update terminal formatter to output a score sharing URL pointing to the web app dashboard with score, warnings, and errors parameters.
- 49fb8ba: Update terminal score box URL from GitHub repo to Vercel web app.

## 0.2.0

### Minor Changes

- ccfca12: Replace `readline/promises` text input with fully interactive keyboard-driven prompts.

  - `askConfirm`: vertical Yes/No layout with arrow keys, vim keys (h/j/k/l), and y/n shortcuts
  - `askSelect`: vertical option list with up/down / j/k navigation
  - Hidden cursor during prompts; restored on exit, Ctrl+C, SIGINT, and SIGTERM
  - Falls back gracefully to default values in non-TTY (CI/pipe) environments

### Patch Changes

- c47c581: Reduce score animation duration from 2 s to 300 ms (20 frames × 15 ms). Guard animation behind `isTTY`, `CI`, `NO_ANIMATION`, `TERM=dumb`, and `NODE_ENV=test` checks to ensure a clean experience in non-interactive environments.
- 0a04d98: Fix workspace discovery to correctly track and validate `.dockerignore` files, resolving false-positive warnings in the `useDockerignore` performance rule.
- a744994: Fix `no-secrets-in-env` rule to support space-separated `ENV KEY VALUE` format, ensuring hardcoded credentials in this format are correctly detected by the linter.
- 60b743d: Fix `FROM` and `COPY`/`ADD` instruction parsing in rules to correctly skip option flags (e.g. `--platform`, `--chown`), preventing false-positive diagnostics or layer ordering check failures.

## 0.1.0

### Minor Changes

- c11718b: Initial release
