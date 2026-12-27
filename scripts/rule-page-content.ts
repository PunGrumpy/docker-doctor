/**
 * Authored long-form content for the per-rule docs pages, keyed by full rule
 * key. `scripts/generate-rules-doc.ts` merges these with the rule facts from
 * `@docker-doctor/core` (message, category, severity, help) and fails the
 * generation if a rule is missing an entry here — or an entry no longer
 * matches a shipped rule — so the pages can never drift from the CLI.
 *
 * Writing guidance: each page targets the search phrase a developer types
 * when they hit the problem ("docker container running as root", "npm
 * install reruns every docker build"), so the `description` and prose should
 * use those words, not our internal rule vocabulary.
 */

export interface RuleExample {
  code: string;
  lang: string;
  title?: string;
}

interface RulePageContent {
  /** Meta description — one sentence, phrased the way people search. */
  description: string;
  /** Opening markdown: the problem in the reader's words. */
  intro: string;
  /** Markdown body of the "Why it matters" section. */
  why: string;
  /** Example that triggers the rule. */
  bad: RuleExample;
  /** Example that passes the rule. */
  good: RuleExample;
  /** Scanned for the sample diagnostic when `bad` is not scannable input. */
  diagnosticSource?: RuleExample;
  /** Optional extra markdown appended after "How to fix it". */
  notes?: string;
}

interface RulePages {
  readonly [ruleKey: string]: RulePageContent;
}

const APT_CLEAN_LAYER =
  "FROM debian:12-slim\nRUN apt-get update \\\n  && apt-get install -y --no-install-recommends curl \\\n  && rm -rf /var/lib/apt/lists/*";

const NODE_APP_AS_ROOT =
  'FROM node:22-slim\nWORKDIR /app\nCOPY . .\nRUN npm ci\nCMD ["node", "server.js"]';

const OVERRIDE_PAIRING =
  "Compose runs a base file merged with its override. When a directory holds a base file (`compose.yaml`, `compose.yml`, `docker-compose.yml` or `docker-compose.yaml`) and an override (`compose.override.yml`, `compose.override.yaml`, `docker-compose.override.yml` or `docker-compose.override.yaml`),";

const NOT_FOLLOWED =
  "Files passed with `-f`, `extends` and `include` are not followed.";

// Shared by the rules that report a setting a service lacks, which judge the
// service after its override merges in.
const OVERRIDE_PAIRING_NOTE = `${OVERRIDE_PAIRING} this rule judges each service after the override merges over the base, the way \`docker compose\` does without \`-f\`. A setting in either file counts. When the base sets one and the override takes it away with \`!reset\` or \`!override\`, the finding lands on the override at that tag, because only the override can give it back. Any other finding lands on the base at the service's line, because that is where you add the setting. A service that only the override defines is reported on the override. ${NOT_FOLLOWED}`;

const MODEL_PAIRING_NOTE = `${OVERRIDE_PAIRING} a model that either file declares satisfies a reference in the other, the way \`docker compose\` resolves them without \`-f\`. A finding lands in the file that writes the reference, at its line. ${NOT_FOLLOWED} When the project has a top-level \`include\`, the rule reports nothing, because an included file may declare the model.`;

export const rulePageContent: RulePages = {
  "docker-doctor/absolute-workdir": {
    bad: {
      code: "FROM node:22-slim\nWORKDIR app\nCOPY . .",
      lang: "dockerfile",
      title: "Dockerfile — destination depends on the base image",
    },
    description:
      "Relative WORKDIR paths in a Dockerfile resolve against whatever came before. Why WORKDIR should always be absolute.",
    good: {
      code: "FROM node:22-slim\nWORKDIR /app\nCOPY . .",
      lang: "dockerfile",
      title: "Dockerfile — destination is unambiguous",
    },
    intro:
      "`WORKDIR app` doesn't mean `/app` — it means \"`app` relative to wherever the previous `WORKDIR` (or the base image's default) left us\". The directory your files actually land in depends on instruction order and on the base image, and both can change under you. This rule flags `WORKDIR` instructions with relative paths. A variable counts with the value it has in a plain `docker build`, from an `ENV` or from the default of an `ARG`. A path that starts with an unknown variable is not reported.",
    notes:
      "`WORKDIR` also creates the directory if it doesn't exist, so there's never a need for `RUN mkdir -p /app` before it. Use `WORKDIR` for all directory context instead of `cd` inside `RUN` — that half of the pattern is covered by [avoid-run-cd](/docs/reference/rules/avoid-run-cd).",
    why: "Relative `WORKDIR`s compound: `WORKDIR app` after an inherited `WORKDIR /usr/src` puts you in `/usr/src/app`, and a later refactor or base-image bump silently moves every `COPY`, `RUN`, and `CMD` that follows. That failure mode — files in an unexpected directory, runtime `MODULE_NOT_FOUND` errors, nothing obviously wrong in the diff — costs an afternoon. `WORKDIR /app` costs one character and can never mean anything else.",
  },

  "docker-doctor/avoid-dev-dependencies": {
    bad: {
      code: 'FROM node:22-slim\nWORKDIR /app\nCOPY package*.json ./\nRUN npm install\nCOPY . .\nRUN npm run build\nCMD ["node", "dist/server.js"]',
      lang: "dockerfile",
      title: "Dockerfile — typescript and jest ship to production",
    },
    description:
      "npm devDependencies in a production Docker image: why npm install bloats the final stage and how --omit=dev fixes it.",
    good: {
      code: 'FROM node:22-slim AS build\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci\nCOPY . .\nRUN npm run build\n\nFROM node:22-slim\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci --omit=dev\nCOPY --from=build /app/dist ./dist\nUSER node\nCMD ["node", "dist/server.js"]',
      lang: "dockerfile",
      title: "Dockerfile — dev deps live and die in the build stage",
    },
    intro:
      "A plain `npm install` in your Dockerfile's final stage installs **everything** — TypeScript, test runners, linters, build plugins — into an image whose only job is to run the app. `devDependencies` are routinely several times the size of the runtime dependencies they sit next to. This rule flags full dependency installs in the production stage.",
    notes:
      "Equivalents across ecosystems: `yarn install --production`, `pnpm install --prod`, `pip install` from a runtime-only requirements file, `bundle install --without development test`. Also prefer `npm ci` over `npm install` in images — it installs exactly what the lockfile says and fails loudly on drift, which is precisely what you want from a reproducible build.\n\nThe rule doesn't report an install that runs under `ENV NODE_ENV=production`, because npm and Yarn 1 skip `devDependencies` when it is set. Bun and pnpm 10 and later ignore `NODE_ENV`, so `bun install` and `pnpm install` are still reported there. Use `bun install --production` or `pnpm install --prod` instead. A value set by `ARG NODE_ENV=production` counts too, alone or copied with `ENV NODE_ENV=$NODE_ENV`.\n\nnpm has its own switch for the same job. `--omit=dev` has the environment form `NPM_CONFIG_OMIT=dev`, and the deprecated `--production` flag has `NPM_CONFIG_PRODUCTION=true`. The rule honours both for `npm`, as `ENV` lines, as assignments before the command (`NPM_CONFIG_OMIT=dev npm ci`), and as an `export` earlier in the same `RUN`. `export NODE_ENV=production && npm ci` counts the same way. A plain `NODE_ENV=production;` assignment does not, because the shell does not pass it on to `npm`. Flags on the `npm` command line outrank the environment variables and `NODE_ENV`. `--include=dev`, `--production=false` and an `--omit` list without `dev` put the `devDependencies` back, so the rule still reports that install.\n\nAn install is also not reported when the same `RUN` takes the `devDependencies` out again in the same directory: with `npm prune --omit=dev`, with a second install that omits them, or with `rm -rf node_modules`. `npm config set omit dev` counts for the installs behind it, in later `RUN` instructions too.",
    why: "Dev dependencies in production are dead weight with a blast radius: hundreds of megabytes per pull, plus hundreds of packages' worth of vulnerability-scanner findings and supply-chain exposure for tools that will never execute. The runtime stage should hold exactly the packages `require()`d at run time. Build-time tooling belongs in a build stage that gets discarded — the pattern described in [use-multi-stage](/docs/reference/rules/use-multi-stage).",
  },

  "docker-doctor/avoid-run-cd": {
    bad: {
      code: "FROM node:22-slim\nRUN cd /app && npm ci\nRUN npm run build   # runs in /, not /app — build fails",
      lang: "dockerfile",
      title: "Dockerfile — the cd is forgotten line to line",
    },
    description:
      "cd in a Dockerfile RUN doesn't persist to the next instruction. Use WORKDIR to change directories in Docker builds.",
    good: {
      code: 'FROM node:22-slim AS build\nWORKDIR /app\nCOPY package.json package-lock.json ./\nRUN npm ci\nCOPY . .\nRUN npm run build\n\nFROM node:22-slim\nWORKDIR /app\nCOPY package.json package-lock.json ./\nRUN npm ci --omit=dev\nCOPY --from=build /app/dist ./dist\nCMD ["node", "dist/server.js"]',
      lang: "dockerfile",
      title: "Dockerfile — WORKDIR persists for the rest of its stage",
    },
    intro:
      'Every `RUN` starts a fresh shell, so `RUN cd /app` changes directory for that one instruction and is forgotten by the next line — the most common "why is my file not where I put it" surprise in Dockerfile debugging. This rule flags `cd` used inside `RUN` to establish directory context.',
    notes:
      "A `cd` can be legitimate _within_ one compound command when you need a temporary directory change mid-pipeline (`RUN tar xzf src.tar.gz && cd src && make install && cd .. && rm -rf src`). The rule does not report a RUN that goes back at its end like this, nor a `cd` in a subshell, as in `RUN (cd /opt/tool && ./install.sh)`, or in a shell that is one command of several, as in `useradd app && su app -c 'cd /src && make'`. The rule's target is `cd` standing in for `WORKDIR` — directory context that the next instruction depends on.",
    why: '`cd` inside `RUN` either does nothing beyond its own line (a standalone `RUN cd /app` is a pure no-op) or buries the directory context mid-command where readers and tools can\'t see it. `WORKDIR` is the Dockerfile-native way to say "operations happen here": it persists across all subsequent `RUN`, `COPY`, `CMD`, and `ENTRYPOINT` instructions, creates the directory if needed, and appears at the top level of the file where directory context belongs.',
  },

  "docker-doctor/clean-package-cache": {
    bad: {
      code: "FROM debian:12-slim\nRUN apt-get update && apt-get install -y curl",
      lang: "dockerfile",
      title: "Dockerfile — index cache committed into the layer",
    },
    description:
      "apt, apk, dnf and yum caches bloat Docker images unless removed in the same RUN layer. The cleanup pattern for each package manager.",
    good: {
      code: APT_CLEAN_LAYER,
      lang: "dockerfile",
      title: "Dockerfile — layer committed already clean",
    },
    intro:
      "Package managers keep an index and download cache after installing — tens to hundreds of megabytes that a container image will never use. And because Docker layers are append-only, deleting the cache in a _later_ instruction removes nothing: the bytes are already committed. This rule flags package installs, upgrades and index updates whose `RUN` doesn't clean the cache behind them in the same layer. A stage that the final image does not build on is not reported, because its layers are thrown away.",
    notes:
      "The pattern per package manager:\n\n- With **apt-get**, append `&& rm -rf /var/lib/apt/lists/*`, or put the lists in a BuildKit cache mount (`RUN --mount=type=cache,target=/var/lib/apt …`). A tmpfs mount works too. A cache mount on `/var/cache/apt` alone leaves the lists in the layer, and so does `apt-get clean`.\n- **apk** — use `apk add --no-cache <pkg>` (no cleanup step needed). Each `apk add` and `apk upgrade` needs its own `--no-cache`, and `apk update` is not needed in front of them. `apk add --no-network` downloads nothing, so it is not reported\n- **dnf / yum / microdnf** — append `&& dnf clean all`. `yum clean all` and `microdnf clean all` do the same. `dnf clean packages` alone leaves the metadata in the layer.\n- **pip** — use `pip install --no-cache-dir <pkg>`, or set `ENV PIP_NO_CACHE_DIR=1`. A cache mount on `/root/.cache/pip` keeps the cache out of the layer too\n- **npm** — prefer `npm ci`, which is cache-friendly; add `&& npm cache clean --force` after plain `npm install`\n\nA cleanup counts when it stands behind the last command that fills the cache. One in front of it removes a cache that the command then writes again.",
    why: "This is the most common avoidable image bloat, and the layer mechanics make the intuitive fix wrong — a separate `RUN rm -rf /var/lib/apt/lists/*` line makes the image _larger_ (it adds a layer that merely hides files). The cleanup only counts if it happens inside the same `RUN` as the install, so the layer is committed already clean. Same principle behind [minimize-layers](/docs/reference/rules/minimize-layers), applied to the single worst offender.",
  },

  "docker-doctor/combine-apt-update-install": {
    bad: {
      code: "FROM debian:12-slim\nRUN apt-get update\nRUN apt-get install -y curl",
      lang: "dockerfile",
      title: "Dockerfile — update layer goes stale in cache",
    },
    description:
      "apt-get update and install in separate Docker RUN layers cause stale package caches and 404 errors. Why they must share one RUN.",
    good: {
      code: APT_CLEAN_LAYER,
      lang: "dockerfile",
      title: "Dockerfile — index fetched, used, and removed in one layer",
    },
    intro:
      "`RUN apt-get update` on its own line looks harmless, but Docker caches it as a layer. On a later build, that cached — now weeks-old — package index is reused while `apt-get install` runs fresh, and it either installs outdated packages or fails with `404 Not Found` because the index points at package versions the mirror no longer serves. This rule flags `apt-get update` and `apt-get install` living in separate `RUN` instructions.",
    notes:
      "`--no-install-recommends` skips the recommended-package tree that quietly doubles install size, and the trailing `rm -rf /var/lib/apt/lists/*` removes the package index from the image — covered in depth by [clean-package-cache](/docs/reference/rules/clean-package-cache). All three habits belong in the same `RUN`.\n\nThe rule starts from the `apt-get` spelling, but it reads the other half of the pair in either spelling. An `apt-get install` that has an `apt update` in the same `RUN` is not reported, which covers the cache mount example in the Docker build cache docs. A `RUN` that uses only `apt install` or only `apt update` is not checked.\n\nThe update has to stand in front of the install. An update in front of `apt-get upgrade` or `apt-get build-dep` is not reported, because they read the package index too. Nor is `apt-get install --update`, which runs the update itself.",
    why: 'The two commands are only correct as a unit: the update fetches the index, the install consumes it. Split across layers, Docker\'s cache can (and will) reuse one without the other — the classic "cached apt update" trap that makes builds fail mysteriously only on machines with an old build cache. Combining them in one `RUN` means the index is always exactly as fresh as the install that uses it, and lets you clean the index in the same layer so it never ships in the image.',
  },

  "docker-doctor/minimize-layers": {
    bad: {
      code: "FROM debian:12-slim\nRUN apt-get update\nRUN apt-get install -y curl\nRUN rm -rf /var/lib/apt/lists/*",
      lang: "dockerfile",
      title: "Dockerfile — cleanup in a later layer removes nothing",
    },
    description:
      "Too many RUN instructions bloat Docker images. When and how to combine consecutive RUN commands with && to reduce layers.",
    good: {
      code: APT_CLEAN_LAYER,
      lang: "dockerfile",
      title: "Dockerfile — install and cleanup share one layer",
    },
    intro:
      "Every `RUN` instruction commits a layer, and a layer only ever _adds_ bytes — files deleted in a later layer are hidden, not removed. A Dockerfile written as a long list of small `RUN` steps accumulates layers (and often stray intermediate files) that the final image drags around forever. This rule flags runs of consecutive `RUN` instructions that could be one. A stage that the final image does not build on is not reported, because its layers are thrown away.",
    notes:
      "Don't over-correct into one giant `RUN` for the whole Dockerfile — that destroys build caching, because any change reruns everything. Group commands that belong to one logical step (install + cleanup, download + verify + extract), and keep steps that change at different rates in separate layers so the cache can work. See [order-layers](/docs/reference/rules/order-layers) for the ordering half of this trade-off.",
    why: "The classic trap is cleanup in a separate step: `RUN apt-get install …` followed by `RUN rm -rf /var/lib/apt/lists/*` removes nothing from the image — the files are already committed in the earlier layer, and the `rm` just masks them. Combining related commands into a single `RUN` means temporary files can be created and deleted inside one layer, and the image only keeps the end state. Fewer layers also means less metadata overhead and faster extraction on pull.",
  },

  "docker-doctor/no-add-remote": {
    bad: {
      code: "FROM debian:12-slim\nADD https://example.com/tool.tar.gz /tmp/tool.tar.gz\nRUN tar -xzf /tmp/tool.tar.gz -C /usr/local/bin && rm /tmp/tool.tar.gz",
      lang: "dockerfile",
      title: "Dockerfile — unverified remote ADD",
    },
    description:
      "Why ADD with an unverified URL in a Dockerfile is risky, and how ADD --checksum makes BuildKit verify the download.",
    good: {
      code: "FROM scratch AS download\nADD --checksum=sha256:d3adb33f… https://example.com/tool.tar.gz /tool.tar.gz\n\nFROM debian:12-slim\nRUN --mount=from=download,target=/download \\\n  tar -xzf /download/tool.tar.gz -C /usr/local/bin",
      lang: "dockerfile",
      title: "Dockerfile — verified download, extracted in a later stage",
    },
    intro:
      '`ADD https://…` downloads a file straight into an image layer. It looks convenient, but nothing verifies the download, and — unlike `ADD` with a local archive — a remote archive is **not** auto-extracted, so the compressed file itself lands in the layer. This rule flags every `ADD` whose source Docker fetches, unless the instruction sets a non-empty `--checksum` or a Git URL names its commit. Docker downloads what begins with `http://` or `https://`, and clones a Git repository from `ssh://`, `git://`, an address such as `git@github.com:org/repo` with any user name, or an `https://` URL whose path ends in `.git`. It reads the source the way BuildKit does, so a quoted URL (`ADD "https://…" /dst`) and the JSON array form (`ADD ["https://…", "/dst"]`) count too. A variable in the source or in `--checksum` stands for the value that an `ARG` or `ENV` above it sets, in the same stage or in one it builds on, so `ADD $URL /dst` is judged on that value. An `ARG` with no default stays unknown and is not reported, because the build may pass it. A `--checksum` whose value turns out empty verifies nothing, so it does not count. When a service of a Compose file in the scan passes the argument in `build.args`, that value is judged next to the default.',
    notes:
      "A Git source can carry the commit in its URL instead of `--checksum`. The rule accepts a full 40- or 64-character commit after `#`, as in `ADD https://github.com/dvdksn/buildme.git#eb6279e0ad8a10003718656c6867539bd9426ad8 .`, and a [`checksum` or `commit` query](https://docs.docker.com/build/concepts/context/#url-queries), as in `.git?tag=v1.0&checksum=eb6279e`. A tag, a branch or a short commit after `#` is still reported.\n\n`--checksum` does not shrink the image. The downloaded file still gets its own layer, and the `rm` in the bad example above does _not_ remove it: it deletes the file in a later layer while the `ADD` layer still carries the full archive. The good example downloads the archive in a `scratch` stage and extracts it through a mount, so only the extracted tool reaches the final image. Docker's [build best practices](https://docs.docker.com/build/building/best-practices/#add-or-copy) use the same pattern.",
    why: "Without `--checksum`, nothing verifies the download, so you're trusting the remote server and the network path at every build. With `--checksum=sha256:<digest>`, BuildKit checks what it downloaded against the digest you pinned. For a Git source the checksum is the commit SHA, in full or as a prefix. Docker's [build best practices](https://docs.docker.com/build/building/best-practices/#add-or-copy) prefer `ADD` to fetching and unpacking the file by hand with `wget` and `tar`, because `ADD` ensures a more precise build cache and has built-in checksum validation.",
  },

  "docker-doctor/no-broad-bind-mount": {
    bad: {
      code: "services:\n  agent:\n    image: my-agent:1.2.0\n    volumes:\n      - ~:/home/agent\n      - ~/.aws:/root/.aws",
      lang: "yaml",
      title: "compose.yaml — the whole home directory and cloud credentials",
    },
    description:
      "Bind-mounting /, $HOME, ~/.ssh, or a parent directory into a Compose service exposes far more of the host than the service needs. Mount the narrowest path, read-only.",
    good: {
      code: "services:\n  agent:\n    image: my-agent:1.2.0\n    volumes:\n      - ./workspace:/home/agent/workspace\n      - ./config/aws:/root/.aws:ro\n      - /etc/localtime:/etc/localtime:ro",
      lang: "yaml",
      title:
        "A compose.yaml that mounts one project directory and keeps credentials and the time zone read-only",
    },
    intro:
      // oxlint-disable-next-line no-template-curly-in-string -- Compose interpolation syntax, shown literally
      "`- ~:/home/agent` is the fastest way to give a container access to _something_ under your home directory, and it also gives it everything else: SSH keys, cloud credentials, browser profiles, every other project. This rule flags bind mounts whose host source is the root filesystem (`/`, `C:\\`), the home directory (`~`, `$HOME`), a hidden directory under it (`~/.ssh`, `~/.aws`, `~/.docker`, …), a parent of the Compose project (`../`), or a host system directory (`/etc`, `/proc`, `/run`, `/home`, `/dev`, `/var`, `/var/lib/docker`, …). `/dev`, `/var` and `/var/lib` are reported only as the whole directory, so `/dev/dri`, `/var/www` and `/var/lib/app` pass. `/var/run` and the directories where Docker, containerd, Podman and the kubelet keep their state (`/var/lib/docker`, `/var/snap/docker`, `/var/lib/containerd`, `/var/lib/containers`, `/var/lib/kubelet`) are reported along with everything under them. The `C:` drive is read the same in each spelling, `C:\\`, `/mnt/c`, `/host_mnt/c` or `/c`, and `/private/etc` and `/private/var` are the macOS names of `/etc` and `/var`. `/home` and `/Users` are reported only as the whole directory. A path below them is read like the same path under `~`, so `/home/alice` is the home directory, `/home/alice/.ssh` is a hidden directory under it, and `/home/alice/projects/site` passes. Relative paths inside the project and narrow absolute paths like `/opt/models` pass. A read-only mount of exactly `/etc/localtime`, `/etc/timezone` or `/etc/ssl/certs` also passes, because images ask for the host time zone and CA bundle. The same paths mounted writable are still reported, since a container that can write `/etc/ssl/certs` can plant a CA the host then trusts. It understands both the short and long `volumes` syntax and resolves `${VAR:-default}` interpolation to its default. `$HOME` is the home directory in every form, such as `${HOME:?}` or `${HOME:-.}`, because a shell always sets it. `..` is followed from there, so `~/..` is `/home`. A variable with no default stands for one name that the file does not say. `/var/lib/${APP}` therefore passes, `/etc/${FILE}` is reported, and a path that starts with such a variable is not judged. A named volume of the `local` driver with `o: bind` in `driver_opts` is a bind mount too. When a service mounts it, the rule judges its `device` and reports the volume once, at that line. Compose also bind-mounts the `file` of a top-level `configs` or `secrets` entry. Those stand for one file, so `~/.npmrc` or `../db.txt` passes, and the rule reports an entry only when `file` names a socket or a directory it knows to be broad, such as `/`, `/etc` or `~/.ssh`. The rule checks each `pre_start` step and each entry of `jobs` the same way, because both run in a container of their own.",
    notes:
      "Two things usually fix a broad mount:\n\n- **Narrow the source**: mount `./data` or `/srv/app/uploads`, not the directory that happens to contain it. For credentials, copy the one profile the service needs into a project-local directory that is gitignored, or hand the value over as a Compose `secrets` entry.\n- **Make it read-only**: append `:ro` (short syntax) or set `read_only: true` (long syntax). The [prefer-read-only-bind-mount](/docs/reference/rules/prefer-read-only-bind-mount) rule tracks that half.\n\nHost-monitoring agents (cAdvisor, node exporters) legitimately mount `/proc` and `/sys`. Keep those read-only, and set this rule to `off` in `docker-doctor.config.json` if the warning is noise in a project dedicated to host monitoring.\n\nThe Docker socket is a special case with its own rule, [no-docker-socket-mount](/docs/reference/rules/no-docker-socket-mount), and is not reported here.",
    why: "A bind mount is a hole in the container boundary by design, and its size is whatever directory you name. Mounting `~` hands over `~/.ssh`, `~/.aws`, and `~/.docker/config.json`, so one compromised dependency in the service becomes a credential theft on the host. The problem got sharper when Docker Desktop and Docker Sandboxes moved to running containers in a VM: the file server for a bind mount runs on the host, and bugs in it turn a writable mount into a full VM escape. [CVE-2026-77179](https://accomplish.ai/blog/escaping-dockers-hypervisor/) did exactly that with an open file, a deleted directory, and a symlink, all from inside a mounted folder. A VM does not protect the host from a mount it shares with the guest; the only reliable defenses are mounting less and mounting read-only.",
  },

  "docker-doctor/no-docker-socket-mount": {
    bad: {
      code: "services:\n  mcp-gateway:\n    image: docker/mcp-gateway:0.9.0\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock",
      lang: "yaml",
      title: "compose.yaml — raw Docker socket bind mount",
    },
    description:
      "Bind-mounting /var/run/docker.sock into a Compose service hands the container root on the host. A filtering socket proxy limits what a service can ask the Docker daemon to do. use_api_socket does not.",
    good: {
      code: "services:\n  docker-proxy:\n    image: tecnativa/docker-socket-proxy:0.3.0\n    environment:\n      CONTAINERS: 1\n      INFO: 1\n      POST: 0\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock:ro\n    networks:\n      - docker-api\n  dozzle:\n    image: amir20/dozzle:v11.4.1\n    environment:\n      DOZZLE_REMOTE_HOST: tcp://docker-proxy:2375\n    ports:\n      - 127.0.0.1:8080:8080\n    networks:\n      - docker-api\n      - web\n\nnetworks:\n  docker-api:\n    internal: true\n  web: {}",
      lang: "yaml",
      title: "compose.yaml — a read-only log viewer behind a socket proxy",
    },
    intro:
      // oxlint-disable-next-line no-template-curly-in-string -- Compose interpolation syntax, shown literally
      "Mounting `/var/run/docker.sock` into a container is the standard trick for anything that needs to talk to Docker: CI runners, reverse proxies that watch containers, and increasingly AI-agent tooling like MCP gateways that launch tool containers on demand. It is also equivalent to giving that container root on the host, because the Docker API can start privileged containers, mount any host path, and read every volume. This rule flags any service that enables `use_api_socket` or whose `volumes` bind-mount the Docker socket, in either the short or long syntax. It resolves `${VAR:-default}` interpolation to its default and recognizes the socket under its other host spellings: `/run/docker.sock`, rootless and Docker Desktop sockets under a home directory, and the Windows named pipe, whether it is written in the short syntax or as a long-syntax mount with `type: npipe`. It also reports Docker Desktop's `docker.sock.raw`, any bind mount onto `/var/run/docker.sock`, such as a Podman socket, a Podman or containerd socket behind a variable, as in `${XDG_RUNTIME_DIR}/podman/podman.sock`, and a mount of the whole `/var/run` or `/run` directory, which holds the socket. The `file` of a top-level `configs` or `secrets` entry counts too, since Compose bind-mounts it into each container that uses the entry. A read-only mount does not help, because `:ro` does not stop a client from connecting to a socket. The rule checks each `pre_start` step and each entry of `jobs` the same way, because both run in a container of their own.",
    notes:
      "If the service genuinely needs the Docker API, put a filtering socket proxy between it and the daemon:\n\n- **Allow only the calls the service needs.** `tecnativa/docker-socket-proxy` and `linuxserver/socket-proxy` turn API sections on with variables, so a client that only reads can get `CONTAINERS=1` with `POST=0`. `wollomatic/socket-proxy` blocks every call until you allow it with a regular expression per HTTP method.\n- **Know what a section grants.** `CONTAINERS=1` is not list-only. Through GET calls a client can also read the logs and download the files of every container, and `POST=0` does not stop that.\n- **Keep the proxy off the network.** Do not publish its port, and reach it from the app over an internal network.\n\nThe rule does not report a raw socket mount on those three proxy images when they come from Docker Hub, `ghcr.io`, or `lscr.io` and the proxy is read-only, because a proxy has to mount the socket. It still reports a service with `build:`, and the same image name on any other registry, so a private mirror needs its own ignore entry. The exemption is for the proxy alone. A service that takes its mounts with `volumes_from`, and a `pre_start` step of the proxy that runs another image, hold the raw socket and are reported.\n\nThe rule treats a proxy as read-only until it finds a common write path. It then reports the mount again and names the reason. The paths below are the common ones, not a complete list, so a proxy that matches none of them can still be wider than the service needs.\n\n- **It can change things.** A Tecnativa or linuxserver proxy sets `POST=1` together with `CONTAINERS=1`, `EXEC=1`, `BUILD=1`, `SERVICES=1`, `PLUGINS=1`, `SWARM=1`, `AUTH=1` or `SECRETS=1`. A client can then start a privileged container, run commands in any container, build images, create a swarm service that bind-mounts the host root, or install a plugin, which is root-equivalent. `AUTH` and `SECRETS` count only with `POST`, because the Tecnativa README says that with `POST` off every section is read-only, `/auth` accepts only `POST`, and `GET /secrets` returns no secret data. The linuxserver proxy adds `LIBPOD_CONTAINERS=1` and `ALLOW_ARCHIVE=1`, which count together with `POST=1`. A wollomatic proxy passes any `-allowPOST`, `-allowPUT` or `-allowDELETE` flag, or sets `SP_ALLOW_POST`, `SP_ALLOW_PUT` or `SP_ALLOW_DELETE`, because it allows no such call until you ask for one. An empty pattern allows nothing, so it does not count. The Tecnativa README marks `POST` as security-critical, and the proxy reads a value as an integer, so `true` does not turn a section on.\n- **It is reachable from the network.** The proxy service publishes its own port on all interfaces, in the short or the long syntax. A port bound to `127.0.0.1` or `::1` is fine.\n\nThe rule reads `environment` in map and list form and `command`. It does not read `env_file`, so a proxy configured there keeps the exemption. It does not read `network_mode: host` or the per-container labels of the wollomatic proxy.\n\n`use_api_socket: true` is not a safer option. Compose mounts the same socket read-write and also copies your registry credentials into the container, so the rule reports it too.\n\nMounting the socket `:ro` does _not_ help. Writes go through the connected socket, not the file, so a read-only mount still allows every API call.\n\nThe Docker MCP gateway starts a container for each MCP server, which a read-only proxy refuses, so the rule gives the gateway its own help. Docker's [compose-static example](https://github.com/docker/mcp-gateway/tree/main/examples/compose-static) runs the gateway with `--static=true` and no socket, and runs each MCP server as its own Compose service. Docker marks static mode as experimental.",
    why: "The Docker daemon runs as root and its API has no notion of partial trust. Any client can do anything, including `docker run --privileged -v /:/host`, so a compromised process in a socket-mounted container escapes to the host in one API call. Agent stacks raise the stakes: an MCP gateway or agent runtime executes model-directed actions, so prompt injection anywhere in the toolchain becomes a path to that socket. The MCP gateway advisory CVE-2026-76099 names the Docker API socket as a precondition for host root.",
  },

  "docker-doctor/no-exposed-unauthenticated-service": {
    bad: {
      code: 'services:\n  ollama:\n    image: ollama/ollama:0.12.3\n    ports:\n      - "11434:11434"',
      lang: "yaml",
      title: "compose.yaml — Ollama on every host interface",
    },
    description:
      "Publishing Ollama, Qdrant, Docker Model Runner, the Docker MCP gateway or Open WebUI on all host interfaces without authentication lets anyone on the network use it. How to bind to loopback instead.",
    good: {
      code: "services:\n  ollama:\n    image: ollama/ollama:0.12.3\n    ports:\n      - 127.0.0.1:11434:11434\n  qdrant:\n    image: qdrant/qdrant:v1.15.0\n    networks:\n      - backend\n  app:\n    image: my-app:1.2.0\n    networks:\n      - backend\n\nnetworks:\n  backend:\n    internal: true",
      lang: "yaml",
      title: "compose.yaml — loopback bind and an internal network",
    },
    intro:
      // oxlint-disable-next-line no-template-curly-in-string -- Compose interpolation syntax, shown literally
      "A `ports` entry such as `11434:11434` publishes the container on every network interface of the host. For most services that is a deliberate choice. For some AI services it opens a door with no lock, because the service has no authentication to fall back on. This rule reports a service that runs one of these images, publishes a port on all interfaces, and sets nothing in Compose that turns authentication on.\n\n- **Ollama** has no server authentication, and its official image sets `OLLAMA_HOST=0.0.0.0:11434`, so a published port is reachable from the whole network. The rule stays silent when `OLLAMA_HOST` names a loopback address such as `127.0.0.1` or `localhost`.\n- **Qdrant** listens on `0.0.0.0` by default, and its `api_key` is commented out. The rule treats `QDRANT__SERVICE__API_KEY` or `QDRANT__SERVICE__READ_ONLY_API_KEY` in `environment` as authentication, unless the value is empty or defaults to nothing, as in `${KEY:-}`. It stays silent when the service has an `env_file` or gets a file under `/qdrant/config` from a volume, a config or a secret, because the key can come from there.\n- **The Docker MCP gateway** creates a bearer token by default. The rule reports it only when `command` contains `--allow-unauthenticated`.\n- **Docker Model Runner** is not authenticated, as [Docker's page](https://docs.docker.com/ai/model-runner/) says: any client that can reach it can pull, load and run models and send inference requests. Its `docker/model-runner` image sets `MODEL_RUNNER_PORT=12434`, and the server listens on that port on every interface of the container.\n- **Open WebUI** asks for a login by default. [Docker's Model Runner guide](https://docs.docker.com/ai/model-runner/openwebui-integration/) sets `WEBUI_AUTH=false` in its examples, which gives anyone who reaches the port the admin UI. Open WebUI keeps authentication on only when the value is `true` in any case, so the rule reports any other value, such as `false` or `0`. It stays silent when `WEBUI_AUTH` is unset or comes from the host.\n\nThe rule reads `ports` in the short and the long syntax. It reports an entry with no host address and an entry bound to `0.0.0.0`, `[::]` or another spelling of either, such as `::0`. A `${BIND:-0.0.0.0}` address resolves to its default. A `${BIND}` address with no default is unknown, so the rule does not report it. An entry with no host address takes the one that the networks of the service set in `com.docker.network.bridge.host_binding_ipv4`, if they do. `network_mode: host` counts as published. A service with `network_mode: service:<name>`, or `container:<name>` with the `container_name` of a service, shares that service's network, so the rule reports it when that service publishes a port on all interfaces or runs on the host network. `expose` does not, because it never opens a port on the host. The rule matches the image name, also when a private registry keeps the image under a path of its own, such as `registry.example.com/docker-hub/ollama/ollama`. It skips a service with `build:`, since its `image:` value is only a tag.",
    notes:
      "Pick the fix that matches how the service is used:\n\n- **Bind the port to loopback.** `127.0.0.1:11434:11434` keeps the service reachable from the host and closes it to the network.\n- **Drop `ports` and use an internal network.** Services on the same Compose network reach each other by name, and `internal: true` stops the network from routing outside.\n- **Turn authentication on.** Set `QDRANT__SERVICE__API_KEY` for Qdrant, leave `--allow-unauthenticated` off for the gateway, and remove `WEBUI_AUTH=false` from Open WebUI.\n- **Put an authenticating proxy in front.** Ollama has no authentication of its own, so a reverse proxy that checks a key is the way to share it.\n\nThe list holds only products whose default bind and authentication were confirmed in the product's own source or documentation. A missing product does not mean it is safe, only that the rule has not verified it.\n\nDocker publishes ports through its own firewall rules, which run before host firewalls such as ufw. A ufw deny rule does not close a published port, so do not treat the host firewall as the fix.\n\nThe rule reads the `environment` and `command` of the service. It does not read an `env_file` or a mounted Qdrant config file, so it treats authentication as unknown for those services and reports nothing. The rule does not yet cover Chroma, Weaviate or vLLM, because their default bind and authentication are unconfirmed. Gateway releases from 0.25.0 up to 0.43.0 served no authentication in container mode at all, whatever the flags said, so pin 0.43.1 or later.\n\nA monitoring or lab host that is meant to serve its whole network can set this rule to `off` in `docker-doctor.config.json`.",
    why: "These services hand over real capability and real data. Anyone who reaches Ollama can run prompts on your hardware, pull models, and delete the ones you installed. Anyone who reaches Qdrant can read and overwrite every collection, which in an agent stack is its memory. Anyone who reaches the MCP gateway can call every tool behind it, including tools that act with your stored secrets and OAuth tokens. [CVE-2026-76092](https://github.com/docker/mcp-gateway/security/advisories/GHSA-g879-4j4f-6vj7) describes exactly that for a gateway in a container, and its workaround is to bind the port to loopback or a trusted network. Loopback is not the whole answer for the gateway. [CVE-2025-64443](https://github.com/docker/mcp-gateway/security/advisories/GHSA-46gc-mwh4-cc5r) is a DNS rebinding flaw that lets a web page in your browser reach a gateway running in SSE or streaming mode, which the gateway fixed in v0.28.0. Keep the port off the network first, and keep the gateway current.",
  },

  "docker-doctor/no-host-namespaces": {
    bad: {
      code: "services:\n  agent:\n    image: my-agent:1.2.0\n    pid: host\n    ipc: host",
      lang: "yaml",
      title: "compose.yaml — the host's process and IPC namespaces",
    },
    description:
      "pid: host, ipc: host, uts: host, cgroup: host and userns_mode: host share the host's namespaces with a Compose service. What each one exposes and what to set instead.",
    good: {
      code: "services:\n  inference:\n    image: my-inference:1.2.0\n    shm_size: 2gb\n    pid: service:gateway\n  gateway:\n    image: my-gateway:1.2.0",
      lang: "yaml",
      title: "compose.yaml — shared memory sized, no host namespace",
    },
    intro:
      "Linux gives each container its own view of process IDs, shared memory, the hostname, control groups and user IDs. Compose lets a service drop any of these views and use the host's instead, with `pid: host`, `ipc: host`, `uts: host`, `cgroup: host` or `userns_mode: host`. It usually enters a file to make one tool work, such as a profiler that needs to see host processes or a training job that ran out of shared memory, and then stays. This rule reports each of those keys when it is set to `host`, one finding per key.\n\n- **`pid: host`** lets the container see and signal every process on the host.\n- **`ipc: host`** shares the host's shared memory and message queues with the container.\n- **`uts: host`** shares the host's hostname and domain name.\n- **`cgroup: host`** shows the container the host's whole cgroup tree instead of its own.\n- **`userns_mode: host`** turns off user namespace remapping for the container, so root in the container is root on the host.\n\n`pid: service:db` and `ipc: service:db` share a namespace with another service, not with the host, and the rule does not report them. `network_mode: host` is not reported here because it is common and often correct. The rule checks each `pre_start` step and each entry of `jobs` the same way, because both run in a container of their own.",
    notes:
      "Remove the key unless the service cannot work without it:\n\n- **Shared memory for PyTorch, vLLM and similar tools**: set `shm_size` on the service. This is the usual reason `ipc: host` is added, and a sized `/dev/shm` does the same job without sharing the host's IPC.\n- **A profiler or debugger that must see another process**: share the namespace with that one service using `pid: service:name`, or run the tool on the host.\n- **Rootless or remapped containers**: leave `userns_mode` unset so the daemon's remapping applies.\n\nHost monitoring agents, such as a node exporter that reads host process data, legitimately set `pid: host`. Set this rule to `off` in `docker-doctor.config.json` for a project that exists to run such a tool.",
    why: "Namespaces are what make a container's view of the machine smaller than the machine. A service that shares the host's PID namespace can inspect every process and its open files and signal them. One that shares the IPC namespace can read the shared memory of host processes. These settings also decide how far a container escape bug goes. In November 2025 runc fixed three escapes, [CVE-2025-31133](https://github.com/opencontainers/runc/security/advisories/GHSA-9493-h29p-rfm2), [CVE-2025-52565](https://github.com/opencontainers/runc/security/advisories/GHSA-qw9x-cqr3-wc7r) and [CVE-2025-52881](https://github.com/opencontainers/runc/security/advisories/GHSA-cgrx-mc8f-2prm). The advisories for the first two strongly recommend user namespaces, with the host's root user not mapped into the container, because that blocks most of the serious parts of the attacks. `userns_mode: host` opts a service out of that protection.",
  },

  "docker-doctor/no-plaintext-secrets": {
    bad: {
      code: "services:\n  agent:\n    image: my-agent:1.2.0\n    environment:\n      OPENAI_API_KEY: sk-proj-abc123\n      DB_PASSWORD: hunter2",
      lang: "yaml",
      title: "compose.yaml — credentials committed in plain text",
    },
    description:
      "API keys and passwords written literally in a Compose file end up in version control. Where to put Compose secrets instead: interpolation, env_file, or secrets.",
    good: {
      // oxlint-disable-next-line no-template-curly-in-string -- Compose interpolation syntax, shown literally
      code: "services:\n  agent:\n    image: my-agent:1.2.0\n    environment:\n      # resolved from the host environment / .env at compose up time\n      OPENAI_API_KEY: ${OPENAI_API_KEY}\n    env_file:\n      - .env.local # gitignored",
      lang: "yaml",
      title: "compose.yaml — values resolved outside the file",
    },
    intro:
      // oxlint-disable-next-line no-template-curly-in-string -- Compose interpolation syntax, shown literally
      "A Compose file is code: it gets committed, reviewed, forked, and pushed to template registries. A literal `OPENAI_API_KEY: sk-…` in `environment:` therefore publishes the credential to everyone with repo access, and to every clone, mirror, and backup, forever. This rule flags environment entries (map or list syntax) whose key looks like a credential (`PASSWORD`, `SECRET`, `TOKEN`, `API_KEY`, …) and whose value is a literal rather than a `${VAR}` interpolation. A literal default inside the interpolation, as in `${DB_PASSWORD:-hunter2}`, is reported too, because Compose uses it whenever the variable is unset. Literal text beside a variable counts when it can be the secret, as in `${PREFIX}hunter2`. A label in front of a variable, as in `Bearer ${API_TOKEN}`, does not. A URL without embedded credentials (`AUTH_URL: http://auth:8080`) names an endpoint, not a secret, so the rule skips it. The rule also skips a key whose last word describes a credential without holding it: where it lives (`file`, `path`, `dir`, `sock`, `socket`), how long it lasts or how long it is (`ttl`, `timeout`, `seconds`, `minutes`, `hours`, `days`, `expire`, `expires`, `expiry`, `expiration`, `expires_in`, `length`), how many or how large (`limit`, `budget`, `count`, `size`), which one it is or which scheme guards it (`name`, `type`, `mode`, `driver`, `method`, `policy`, `provider`, `algorithm`), whether it is on (`enabled`, `disabled`), or how and where a program uses it (`host`, `hostname`, `port`, `domain`, `realm`, `region`, `endpoint`, `backend`, `engine`, `arn`, `issuer`, `audience`, `scope`, `scopes`, `strategy`, `hasher`, `algo`, `alg`, `rounds`, `iterations`, `interval`, `format`, `prefix`). `POSTGRES_PASSWORD_FILE: /run/secrets/db_password`, `SSH_AUTH_SOCK`, `TOKEN_TTL_SECONDS`, `ACCESS_TOKEN_EXPIRE_MINUTES`, `TOKEN_LIMIT` and `POSTGRES_HOST_AUTH_METHOD` are not reported. A key that starts with `MAX_` or `MIN_` names a bound, so `MAX_TOKEN` is not reported either. A key that ends in a word that can hold the credential itself, such as `AUTH_HEADER`, `PASSWORD_HASH`, `SECRET_KEY` or `API_TOKEN_ID`, is still reported. The rule skips on/off values too: `true`, `false`, `yes`, `no`, `on`, `off`, `0` and `1`, as in `MYSQL_RANDOM_ROOT_PASSWORD=1`. `none`, `null`, `enabled` and `disabled` count as such values. A path (`/run/secrets/key`, `./gcp.json`, `C:/secrets/key`) names a file, so the rule skips it, unless it has the shape of a base64 key that starts with `/`. The spelling of a key does not matter: `clientSecret`, `app.jwt.secret`, `Jwt__Key` and `DB_PASSWORD2` are reported like `CLIENT_SECRET`. So are `MYSQL_PWD`, `SSH_PASSPHRASE`, `API_KEYS` and Laravel's `APP_KEY`, but not `PWD` or `OLDPWD`. A key that names a credential by its role or provider is reported too, such as `OPENAI_KEY`, `LITELLM_MASTER_KEY` or `N8N_ENCRYPTION_KEY`. The `_KEY` names covered start with a word such as `master`, `encryption`, `signing`, `access`, `service`, `admin`, `license`, `hmac`, `jwt` or a model provider. The names `PRIMARY_KEY`, `PUBLIC_KEY` and `AWS_ACCESS_KEY_ID` are not enough to report a value. A value that has the shape of a provider token is reported under any key name, those included. A value with no digit, no long unbroken run of characters, or the `EXAMPLE` suffix of the AWS sample ID is a placeholder and is not treated as a token. The shapes are `sk-`, `hf_`, the GitHub prefixes `ghp_`, `gho_`, `ghu_`, `ghs_` and `ghr_`, `github_pat_`, npm access tokens (`npm_`), AWS access key ids (`AKIA`, `ASIA`), live Stripe keys (`sk_live_`, `rk_live_`), GitLab `glpat-`, Slack `xoxb-` and its other `xox` forms, and Google `AIza`, each followed by a long literal run of characters. A report names the key and never the value. A URL value that carries a literal password in its user part, such as `DATABASE_URL: postgres://app:hunter2@db/app`, is reported under any key name, and so is a development password like `postgres://postgres:postgres@db`. A URL with only a user name (`ssh://git@host`), an empty password, a password that names a variable or a template slot (`${DB_PASSWORD}`, `$PW`, `#{pw}`, `{{pw}}`, `%s`), and a key that ends in `_FILE` are not reported. The same goes for a value that names its secret itself, under any key: a connection string (`Server=db;Password=hunter2`, `host=db password=hunter2`, `app:hunter2@tcp(db:3306)/app`), a query (`?token=hunter2`), a `password` in a JSON object or an `Authorization: Bearer` header is reported when the secret is literal. So is the text of a PEM private key. Keep the password out of the URL with `postgres://app:${DB_PASSWORD}@db/app`, which Compose resolves from the host environment. The rule reads `environment` and `build.args`, in list and map syntax, and does not read `command`, `healthcheck` or `labels`. A build arg stays in the image history, so anyone who can pull the image can read it. Pass the value as a Compose `secrets:` entry and read it in the Dockerfile with `RUN --mount=type=secret`. The rule also checks the `environment` of `pre_start` steps, of `post_start` and `pre_stop` hooks, of the `exec` of a `develop.watch` trigger, and of the entries of `jobs`.",
    notes:
      // oxlint-disable-next-line no-template-curly-in-string -- Compose interpolation syntax, shown literally
      "Pick the mechanism by how sensitive the value is:\n\n- **`${VAR}` interpolation**: Compose resolves it from the host environment or a `.env` file at `compose up` time; the compose file carries only the reference.\n- **`env_file`**: point it at a gitignored file to keep whole blocks of configuration out of version control.\n- **Compose `secrets`**: mounts the value as a file rather than an environment variable, which also keeps it out of `docker inspect` output and crash dumps.\n\nIf a real credential has already been committed, rotate it. Removing the line only hides it from the working tree, not from git history.",
    why: "Committed credentials are one of the most common real-world breach vectors, and compose files travel further than people expect: they get pasted into issues, copied into starter templates, and pushed to public forks. Agent stacks concentrate the risk, since one file often holds keys for a model provider, a search API, and a database at once. Apart from token-shaped values, the rule only inspects the key name, so it cannot tell a real key from a placeholder; treat a hit on a placeholder as a prompt to switch to interpolation before the placeholder becomes real.",
  },

  "docker-doctor/no-privileged-service": {
    bad: {
      code: "services:\n  runner:\n    image: my-runner:2.1.0\n    privileged: true",
      lang: "yaml",
      title: "compose.yaml — full host access via privileged",
    },
    description:
      "privileged: true in Docker Compose disables nearly every container isolation mechanism. What it actually grants and the narrower alternatives.",
    good: {
      code: "services:\n  runner:\n    image: my-runner:2.1.0\n    # grant only what the service actually needs\n    cap_add:\n      - NET_ADMIN\n    devices:\n      - /dev/net/tun",
      lang: "yaml",
      title: "compose.yaml — specific capabilities and devices only",
    },
    intro:
      '`privileged: true` is the biggest hammer in the Compose vocabulary: it gives the container every Linux capability, access to every host device, and turns off the seccomp, AppArmor, and cgroup device protections that make a container a container. It usually enters a file as a workaround, because some device wouldn\'t open or some syscall was blocked, and then never leaves. This rule flags every service that sets it, including the other spellings Compose reads as true (`"true"`, `yes`, `on`). It also flags `cap_add: [ALL]`, in any case and with or without the `CAP_` prefix, because that grants every capability and most of what privileged mode grants. The rule checks each `pre_start` step and each entry of `jobs` the same way, because both run in a container of their own. It also flags `privileged: true` on a `post_start` or `pre_stop` hook or on the `exec` of a `develop.watch` trigger, which gives that command every capability in the container of the service.',
    notes:
      "Almost every legitimate use has a narrower replacement:\n\n- **Network syscalls** (VPN, routing): `cap_add: [NET_ADMIN]`.\n- **One device**: `devices: [/dev/net/tun]` (or `/dev/dri`, `/dev/kvm`, …).\n- **GPU access for model inference**: `deploy.resources.reservations.devices` with the `gpu` capability, not `privileged`.\n- **Docker-in-Docker for CI**: prefer the host's socket via a scoped mechanism (see `no-docker-socket-mount`) or a rootless DinD setup.\n\nStart from nothing and add single capabilities until the service works, and the final list is rarely more than two entries. `SYS_ADMIN` is not a narrow capability. It covers mounts and a large part of the kernel, and [no-weakened-confinement](/docs/reference/rules/no-weakened-confinement) reports it.",
    why: "A privileged container is not meaningfully contained: it can load kernel modules, talk to raw disks, and remount host filesystems. Root inside is root on the host, so compromise of the service becomes compromise of the machine and every other workload on it. The setting also hides the service's real requirements, so nobody can later reconstruct which capability it actually needed; an explicit `cap_add`/`devices` list is both safer and better documentation.",
  },

  "docker-doctor/no-root-user": {
    bad: {
      code: NODE_APP_AS_ROOT,
      lang: "dockerfile",
      title: "Dockerfile — runs as root",
    },
    description:
      "Docker containers run as root by default. How to add a non-root USER to your Dockerfile and why it matters for container security.",
    good: {
      code: 'FROM node:22-slim\nWORKDIR /app\nCOPY package.json package-lock.json ./\nRUN npm ci --omit=dev\nCOPY . .\nUSER node\nCMD ["node", "server.js"]',
      lang: "dockerfile",
      title: "Dockerfile — drops to a non-root user",
    },
    intro:
      'Unless a Dockerfile says otherwise, every process in the container runs as root. Most images never say otherwise: there is no `USER` instruction, so the app inherits root from the base image. This rule flags a Dockerfile whose final stage still runs as root, even when a `USER` instruction sets `root`, UID `0`, or `ContainerAdministrator` in a Windows image.\n\nA `FROM scratch` image with no `CMD` and no `ENTRYPOINT` only holds files, so the rule does not report it. It does when a service of a Compose file in the scan may start that image with a `command` or an `entrypoint`. A service counts as one that may when the scan cannot trace its image or its settings, as with an image that no service here builds, `build: $CONTEXT`, or `extends` with a `file`.\n\nThe rule reads `USER` the way BuildKit does. Quotes and escape characters count for nothing, `00` is UID `0`, and a variable stands for the value that an `ARG` or `ENV` above it sets, in the same stage or in one it builds on. A variable that the file declares in another place only, such as above the first `FROM`, is empty, and Docker runs an empty user as root. One that no line declares is not reported, because the base image may set it, as the Jupyter images do for `USER $NB_UID`. Nor is an `ARG` with no default, as in `ARG UID` and `USER $UID`, because the build may pass it. An `ONBUILD USER` counts for a stage of the same file that builds on the stage with it.\n\nWhen a service of a Compose file in the scan builds the Dockerfile, the rule judges that image as well: the stage that `build.target` names, with the values of `build.args`. A Dockerfile whose last stage is fine but whose target runs as root is reported, and the message names the service. A service that sets another `user` runs its container as that user, so its build is not reported. Nor is the build of a job that ends.\n\nThe `user` of a Compose service replaces the one of the image, so `user: root` or `user: "0:0"` is reported in the Compose file, whatever its Dockerfile says. A service that another one waits on with `condition: service_completed_successfully`, a Swarm job, a `pre_start` step and a hook may run as root, since that is how a volume gets its owner.',
    notes:
      "Official language images usually ship a ready-made unprivileged user: `node` in the Node.js images, `nobody` almost everywhere. If your base image has none, create one:\n\n```dockerfile\nRUN useradd --no-log-init -r appuser\nUSER appuser\n```\n\nSwitch users **after** the instructions that need root (package installs, `chown`), and remember that `USER` resets to root at every new `FROM` — the final stage needs its own `USER` line. If the app must bind a port below 1024, listen on a high port instead and map it (`-p 80:8080`).\n\nRuntime variants of [Docker Hardened Images](https://docs.docker.com/dhi/) (the `dhi.io` registry) default to a nonroot user, so this rule does not report them. A `-dev` variant in the final stage still reports. The same goes for Docker's agent sandbox templates (`docker/sandbox-templates`), which default to `USER agent`. .NET chiseled and distroless images (`mcr.microsoft.com/dotnet/*` with `chiseled` or `distroless` in the tag) and `nginxinc/nginx-unprivileged` are not reported either. A base behind a build argument, as in `FROM $BASE`, is judged by the argument's default.",
    why: "A container is not a security boundary on its own. If an attacker gets code execution inside a root container — through your app, a dependency, or a supply-chain compromise — they hold root on any file or volume the container can reach, and any kernel or runtime vulnerability becomes a path to root **on the host**. Dropping to an unprivileged user turns most of those escalations into dead ends, which is why it is the first hardening step every container security guide agrees on.",
  },

  "docker-doctor/no-secrets-in-env": {
    bad: {
      code: [
        "FROM node:22-slim",
        "ENV DATABASE_PASSWORD=sup3rs3cret",
        "ARG NPM_TOKEN=npm_abc123",
      ].join("\n"),
      lang: "dockerfile",
      title: "Dockerfile — secret baked into the image",
    },
    description:
      "ENV and ARG values are baked into Docker image layers and readable with docker history. Where to put API keys and passwords instead.",
    good: {
      code: "FROM node:22-slim\n# Needed at build time? Use a BuildKit secret mount — never a layer:\nRUN --mount=type=secret,id=npmrc,target=/root/.npmrc npm ci --omit=dev",
      lang: "dockerfile",
      title: "Dockerfile — secret only exists during one RUN",
    },
    intro:
      "`ENV API_KEY=...` feels like configuration, but it is storage: the value is written into the image's metadata and distributed with every push and pull. `ARG` is no safer — build arguments are recorded in the layer history. Anyone who can pull the image can read them back with `docker history --no-trunc` or `docker inspect`. This rule flags `ENV` and `ARG` keys that look like credentials (`PASSWORD`, `SECRET`, `TOKEN`, `API_KEY`, …) with literal values. A literal default after `:-` or `-` in a variable reference counts as a literal value, because Docker uses it whenever the variable is unset. A variable that an `ARG` or `ENV` above gives a value counts as that value, so `ENV DB_PASSWORD=$SEED` below `ARG SEED=hunter2` is reported. Literal text beside a variable counts when it can be the secret, as in `$PREFIX-hunter2`. A label in front of a variable, as in `Bearer $API_TOKEN`, does not. A URL without embedded credentials (`AUTH_URL=http://auth:8080`) names an endpoint, not a secret, so the rule skips it. The rule also skips a key whose last word describes a credential without holding it: where it lives (`file`, `path`, `dir`, `sock`, `socket`), how long it lasts or how long it is (`ttl`, `timeout`, `seconds`, `minutes`, `hours`, `days`, `expire`, `expires`, `expiry`, `expiration`, `expires_in`, `length`), how many or how large (`limit`, `budget`, `count`, `size`), which one it is or which scheme guards it (`name`, `type`, `mode`, `driver`, `method`, `policy`, `provider`, `algorithm`), whether it is on (`enabled`, `disabled`), or how and where a program uses it (`host`, `hostname`, `port`, `domain`, `realm`, `region`, `endpoint`, `backend`, `engine`, `arn`, `issuer`, `audience`, `scope`, `scopes`, `strategy`, `hasher`, `algo`, `alg`, `rounds`, `iterations`, `interval`, `format`, `prefix`). `POSTGRES_PASSWORD_FILE=/run/secrets/pg`, `SSH_AUTH_SOCK`, `TOKEN_TTL_SECONDS`, `ACCESS_TOKEN_EXPIRE_MINUTES`, `TOKEN_LIMIT` and `POSTGRES_HOST_AUTH_METHOD` are not reported. A key that starts with `MAX_` or `MIN_` names a bound, so `MAX_TOKEN` is not reported either. A key that ends in a word that can hold the credential itself, such as `AUTH_HEADER`, `PASSWORD_HASH`, `SECRET_KEY` or `API_TOKEN_ID`, is still reported. The rule skips on/off values too: `true`, `false`, `yes`, `no`, `on`, `off`, `0` and `1`, as in `MYSQL_RANDOM_ROOT_PASSWORD=1`. `none`, `null`, `enabled` and `disabled` count as such values. A path (`/run/secrets/key`, `./gcp.json`, `C:/secrets/key`) names a file, so the rule skips it, unless it has the shape of a base64 key that starts with `/`. The spelling of a key does not matter: `clientSecret`, `app.jwt.secret`, `Jwt__Key` and `DB_PASSWORD2` are reported like `CLIENT_SECRET`. So are `MYSQL_PWD`, `SSH_PASSPHRASE`, `API_KEYS` and Laravel's `APP_KEY`, but not `PWD` or `OLDPWD`. A key that names a credential by its role or provider is reported too, such as `OPENAI_KEY`, `LITELLM_MASTER_KEY` or `N8N_ENCRYPTION_KEY`. The `_KEY` names covered start with a word such as `master`, `encryption`, `signing`, `access`, `service`, `admin`, `license`, `hmac`, `jwt` or a model provider. The names `PRIMARY_KEY`, `PUBLIC_KEY` and `AWS_ACCESS_KEY_ID` are not enough to report a value. A value that has the shape of a provider token is reported under any key name, those included. A value with no digit, no long unbroken run of characters, or the `EXAMPLE` suffix of the AWS sample ID is a placeholder and is not treated as a token. The shapes are `sk-`, `hf_`, the GitHub prefixes `ghp_`, `gho_`, `ghu_`, `ghs_` and `ghr_`, `github_pat_`, npm access tokens (`npm_`), AWS access key ids (`AKIA`, `ASIA`), live Stripe keys (`sk_live_`, `rk_live_`), GitLab `glpat-`, Slack `xoxb-` and its other `xox` forms, and Google `AIza`, each followed by a long literal run of characters. A report names the key and never the value. A URL value that carries a literal password in its user part, such as `ENV DATABASE_URL=postgres://app:hunter2@db/app`, is reported under any key name, and so is a development password like `postgres://postgres:postgres@db`. A URL with only a user name (`ssh://git@host`), an empty password, a password that names a variable or a template slot (`$PW`, `#{pw}`, `{{pw}}`, `%s`), and a key that ends in `_FILE` are not reported. The same goes for a value that names its secret itself, under any key: a connection string (`Server=db;Password=hunter2`, `host=db password=hunter2`, `app:hunter2@tcp(db:3306)/app`), a query (`?token=hunter2`), a `password` in a JSON object or an `Authorization: Bearer` header is reported when the secret is literal. So is the text of a PEM private key. The rule reads `ENV` and `ARG` values only, not `RUN`, `CMD`, `HEALTHCHECK` or `LABEL`.",
    notes:
      "Pick the mechanism by when the secret is needed:\n\n- **Run time** (database passwords, API keys): pass at startup — `docker run -e`, a Compose `env_file`, or your orchestrator's secret store (Docker/Kubernetes secrets). None of these touch the image.\n- **Build time** (private registry tokens): use a [BuildKit secret mount](https://docs.docker.com/build/building/secrets/) as above — the file is available during that single `RUN` and leaves no trace in any layer.\n\nIf a real secret has already been committed into an image, rotate it. Deleting the image or the `ENV` line later does not un-publish the layers.",
    why: "An image is an artifact, not a runtime. It gets pushed to registries, cached on CI runners, copied to laptops, and mirrored — every copy carries the secret, forever, in plain text. Leaked registry credentials are one of the most common causes of cloud compromises precisely because images travel further than the people who build them expect. A secret that reaches an image layer must be treated as leaked and rotated.",
  },

  "docker-doctor/no-unsafe-build-features": {
    bad: {
      code: [
        "# syntax=ghcr.io/example/dockerfile-frontend:latest",
        "FROM debian:12-slim",
        "RUN --security=insecure make install",
        "RUN --network=host ./fetch-assets.sh",
      ].join("\n"),
      lang: "dockerfile",
      title:
        "Dockerfile with a third-party frontend and two RUN steps that drop isolation",
    },
    description:
      "A # syntax= line makes BuildKit run a container as your Dockerfile frontend. Which frontends are safe to use, and why RUN --network=host and --security=insecure weaken the build.",
    good: {
      code: [
        "# syntax=docker/dockerfile:1",
        "FROM python:3.12-slim",
        "RUN --mount=type=cache,target=/root/.cache/pip pip install -r requirements.txt",
      ].join("\n"),
      lang: "dockerfile",
      title: "Dockerfile with the official frontend and a sandboxed RUN step",
    },
    intro:
      "A `# syntax=` line at the top of a Dockerfile names a container image. BuildKit pulls that image and runs it as the frontend that turns your Dockerfile into a build. Whatever you name there runs as part of your build. This rule reports a `# syntax=` line that selects a frontend outside the official set. It trusts `docker/dockerfile` and `docker/dockerfile-upstream` on Docker Hub, with any tag, so `docker/dockerfile:1` and `docker/dockerfile:1.7-labs` pass. A third-party frontend pinned by digest, such as `registry.example.com/team/frontend@sha256:…`, passes too, because you reviewed one exact artifact. A registry-qualified look-alike such as `ghcr.io/docker/dockerfile` is reported. BuildKit reads the directive only from the comment lines at the very top of the file. A `# syntax=` line after a blank line, a plain comment or an instruction does nothing, and the rule ignores it.\n\nThe rule also reports `RUN --security=insecure` and `RUN --network=host`. Both flags remove isolation from one build step. The rule reads only the flags that come right after `RUN`, so `RUN docker run --network=host app` passes.\n\nA Compose file can ask for the same things for the build of a service. The rule reports `build.network: host`, which gives every `RUN` step the network of the host. It reports `build.privileged: true` and `security.insecure` under `build.entitlements`, which both let a `RUN --security=insecure` run without a question to the user. And it reports a `BUILDKIT_SYNTAX` under `build.args` that selects a frontend outside the official set. Each finding points at its line in the Compose file.",
    notes:
      "Use the official frontend unless you have a reason not to:\n\n```dockerfile\n# syntax=docker/dockerfile:1\n```\n\nIf you need a third-party frontend, review it and pin the exact image by digest. A tag can move, a digest cannot.\n\nBuildKit lets you set a frontend outside the Dockerfile too, with `--build-arg BUILDKIT_SYNTAX=…`. It wins over the `# syntax=` line. The rule reads it from `build.args` in a Compose file, but it cannot see one on a command line. Check your build scripts and CI for it.\n\n`--security=insecure` and `--network=host` need the matching entitlements on the builder (`--allow security.insecure`, `--allow network.host`). If a build step needs one of them, keep it in a dedicated build and leave it out of the Dockerfile you publish.",
    why: "A frontend is not a parser that reads your file and stays out of the way. It is a container that BuildKit runs during the build, and it talks to BuildKit over an API. Two BuildKit advisories show what that costs when the frontend is not one you trust. [CVE-2026-33747](https://github.com/moby/buildkit/security/advisories/GHSA-4c29-8rgm-jvjj) let a custom frontend craft an API message that wrote files outside BuildKit's state directory. The advisory says the issue needs an untrusted frontend set with `#syntax` or `--build-arg BUILDKIT_SYNTAX`, and that a well-known frontend image such as `docker/dockerfile` is not affected. The fix shipped in BuildKit v0.28.1. [CVE-2026-61711](https://github.com/moby/buildkit/security/advisories/GHSA-7236-3392-c5c6) let a custom frontend send a crafted build request that turned off Seccomp and AppArmor for the build container, even when the user had not allowed the `security.insecure` entitlement. The fix shipped in BuildKit v0.31.1. The advisory's workaround is to use only frontends from trusted providers.\n\nThe RUN flags are the same trade made on purpose. `--security=insecure` runs the step without the sandbox, and `--network=host` shares the host's network with it. A build step that needs either one can reach more of the machine than a normal step can, so each one deserves a second look.",
  },

  "docker-doctor/no-version-key": {
    bad: {
      code: 'version: "3.8"\n\nservices:\n  web:\n    image: nginx:1.27-alpine',
      lang: "yaml",
      title: "compose.yaml — obsolete key, warning on every command",
    },
    description:
      "The version key in docker-compose.yml is obsolete and ignored. Why Compose warns about it and how to migrate.",
    good: {
      code: "services:\n  web:\n    image: nginx:1.27-alpine",
      lang: "yaml",
      title: "compose.yaml — services at the top level",
    },
    intro:
      '`version: "3.8"` at the top of a Compose file does nothing anymore. Compose v2 follows the unified [Compose Specification](https://compose-spec.io) and ignores the key entirely — recent versions print `the attribute `version` is obsolete` on every command. This rule flags Compose files that still declare it.',
    notes:
      "While updating, note the preferred filename is now `compose.yaml` (with `docker-compose.yml` kept for backwards compatibility), and the command is `docker compose` — the standalone `docker-compose` v1 binary is end-of-life.",
    why: "Beyond the warning noise, the key actively misleads: it suggests you're opting into a feature set, but the number has no effect — newer Compose features work regardless of what it says, so a reader trying to determine compatibility from `version: \"3.8\"` is reasoning from fiction. Removing the line loses nothing, silences the warning, and stops the file claiming something that isn't true.",
  },

  "docker-doctor/no-weakened-confinement": {
    bad: {
      code: "services:\n  agent:\n    image: my-agent:1.2.0\n    cap_add:\n      - SYS_ADMIN\n    security_opt:\n      - seccomp:unconfined",
      lang: "yaml",
      title: "compose.yaml — a broad capability and no syscall filter",
    },
    description:
      "cap_add SYS_ADMIN, SYS_MODULE, SYS_RAWIO or DAC_READ_SEARCH, and security_opt seccomp:unconfined, apparmor:unconfined, label:disable or systempaths=unconfined, weaken Compose container isolation. What each setting removes.",
    good: {
      code: "services:\n  agent:\n    image: my-agent:1.2.0\n    cap_add:\n      - NET_ADMIN\n    security_opt:\n      - no-new-privileges:true",
      lang: "yaml",
      title: "compose.yaml — one narrow capability, privilege gain blocked",
    },
    intro:
      "Docker starts a container with a short list of Linux capabilities, a seccomp filter that blocks dangerous syscalls, an AppArmor or SELinux profile, and masked paths under `/proc` and `/sys`. Each of those is a layer between a compromised process and the host kernel. `cap_add` and `security_opt` are how a Compose file removes them, and they are often added to get past one error and never taken out. This rule reports:\n\n- **`cap_add`** entries for `SYS_ADMIN`, `SYS_MODULE`, `SYS_RAWIO` and `DAC_READ_SEARCH`, in any case and with or without the `CAP_` prefix.\n- **`security_opt`** entries `seccomp:unconfined`, `apparmor:unconfined`, `label:disable`, `label=type:spc_t` and `systempaths=unconfined`, written with either `:` or `=`. `spc_t` is the SELinux type of a super privileged container, which has access to everything on the host.\n- **`devices`** entries that name all of `/dev` or a disk, such as `/dev/sda`, `/dev/nvme0n1` or `/dev/mapper/data`.\n- **`device_cgroup_rules`** entries that open the disks, such as `a *:* rwm` or `b 8:* rwm`, unless `cap_drop` takes `MKNOD` away.\n\nA raw disk holds every file of the host, whatever the permissions on the files say. A device with one purpose, such as `/dev/dri`, `/dev/net/tun` or a serial port, is not reported.\n\n`SYS_ADMIN` covers mounts and a large part of the kernel's interface. `SYS_MODULE` loads code into the host kernel. `SYS_RAWIO` reaches raw I/O ports and memory. `DAC_READ_SEARCH` bypasses file read checks, and with it a container can open host files by handle. `cap_add: [ALL]` is reported by [no-privileged-service](/docs/reference/rules/no-privileged-service) as an error.\n\n`NET_ADMIN`, `NET_RAW` and `SYS_PTRACE` are not reported, because VPN clients and monitoring tools need them. `NET_ADMIN` still has a cost. It lets a container make the host kernel [load a networking module](https://github.com/torvalds/linux/blob/v6.12/net/ipv4/tcp_ulp.c#L38-L51) such as `tls`, which a default container cannot do. The rule checks each `pre_start` step and each entry of `jobs` the same way, because both run in a container of their own.",
    notes:
      "Start from no extra access and add only what the error asks for:\n\n- **A device**: list it in `devices` instead of adding a capability.\n- **A mount**: use a volume, or a `tmpfs`, instead of `SYS_ADMIN`.\n- **A blocked syscall**: write a seccomp profile that allows that syscall and point `security_opt` at it with `seccomp:./profile.json`. The rule does not report a custom profile.\n- **Privilege gain**: add `no-new-privileges:true` to `security_opt`.\n\nSome low-level tools, such as profilers and sandboxes that run their own containers, ask for these settings. Set this rule to `off` in `docker-doctor.config.json` for a project that exists to run such a tool.",
    why: "A container shares the host's kernel, so the capabilities, syscall filter and security profile are the only things that limit what a compromised process can ask of it. Removing them widens the kernel surface it can attack and turns an ordinary bug into a host compromise. The runc escapes [CVE-2025-31133](https://github.com/opencontainers/runc/security/advisories/GHSA-9493-h29p-rfm2) and [CVE-2025-52565](https://github.com/opencontainers/runc/security/advisories/GHSA-qw9x-cqr3-wc7r) show how much rides on these defaults. Their advisories say not to run untrusted images, and for containers without user namespaces to avoid root privileges and turn on no new privileges. A service that adds `SYS_ADMIN` or sets `seccomp:unconfined` works against that advice.\n\nThe defaults do not replace a patched host kernel. [Dirty Wrap](https://agus.red/DirtyWrap) (CVE-2026-145930) needs only system calls that Docker's default seccomp profile allows. Its author reports escaping a default container on Ubuntu hosts that had loaded the `tls` module. Docker Doctor reads your files, not your host, so keep the kernel updated separately.",
  },

  "docker-doctor/no-weakened-mcp-gateway": {
    bad: {
      code: "services:\n  gateway:\n    image: docker/mcp-gateway:v0.43.1\n    command:\n      - --transport=streaming\n      - --servers=fetch\n      - --verify-signatures=false\n      - --block-secrets=false\n    environment:\n      - DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS=1",
      lang: "yaml",
      title: "compose.yaml — the gateway with every protection off",
    },
    description:
      "Running the Docker MCP gateway with --verify-signatures=false, --block-secrets=false or DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS=1 turns off its image signature check, its secret scanning or its remote URL check. What each protects and how to keep them on.",
    good: {
      code: "services:\n  gateway:\n    image: docker/mcp-gateway:v0.43.1\n    command:\n      - --transport=streaming\n      - --servers=fetch",
      lang: "yaml",
      title: "compose.yaml — the gateway on its defaults",
    },
    intro:
      "The Docker MCP gateway sits between an MCP client and the MCP servers it runs. `docker mcp gateway run` turns on three protections by default. A Compose `command:` or `entrypoint:` can turn off the first two, and `environment:` the third. This rule reports a service that runs the `docker/mcp-gateway` image and turns one of them off:\n\n- **`--verify-signatures`** verifies Docker MCP images from the Docker Hub `mcp/` namespace before the gateway pulls or runs them, and requires those images to be referenced by digest.\n- **`--block-secrets`** scans tool-call arguments and text responses for secret-like values before and after each tool call.\n- **Remote URL checks** require remote MCP URLs and other untrusted fetches to be public HTTPS, and reject loopback, private, link-local and cloud metadata addresses. `DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS` set to `1` or `true`, in any case, turns them off.\n\nThe gateway reads its flags with Go's pflag, so the rule reads them the same way. `--block-secrets=false`, `=0`, `=f` and `=False` all turn the flag off, and the last occurrence of a flag wins. `--block-secrets false` with a space does not turn it off. pflag treats `false` as an argument, and `gateway run` refuses to start. The rule reads a flag as Compose passes it, with the default of a variable filled in and the quotes of a command string taken away, and it reads the script of `sh -c`. The rule matches the image name, also when a private registry keeps the image under a path of its own. It skips a service with `build:`, since its `image:` value is only a tag.",
    notes:
      "Remove the `=false` flags and let the defaults apply. If an image fails verification, reference it by digest, as the `mcp/` images require, instead of turning the check off. If `--block-secrets` blocks a value that is not a secret, change the tool's input rather than the gateway.\n\nIf the gateway must reach a local or HTTP MCP server during development, set `DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS` in a development-only override file, not in the Compose file you deploy.\n\nThe rule reads flags from `entrypoint` and `command`, in the order Compose passes them, and the variable from `environment`. It does not read a variable set by `env_file` or passed through from the host. See the [`gateway run` reference](https://docs.docker.com/reference/cli/docker/mcp/gateway/gateway_run/) for every flag and its default.",
    why: "Docker's [security model for the gateway](https://github.com/docker/mcp-gateway/blob/main/docs/security.md) assumes the code inside an MCP server may be malicious. Signature verification is how the gateway knows an `mcp/` image is the one Docker built and reviewed, and not a look-alike pushed under a tag. Secret blocking is how it keeps a tool from receiving your tokens in its arguments or echoing them back into the model's context. The same document calls `--verify-signatures=false` an explicit opt-out, and `DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS=1` a development and test opt-out that lets a remote URL reach the host's network and cloud metadata endpoints. Once a file sets either, what follows is the configuration working as written, not a gateway bug.",
  },

  "docker-doctor/order-layers": {
    bad: {
      code: NODE_APP_AS_ROOT,
      lang: "dockerfile",
      title: "Dockerfile — every code edit reruns npm ci",
    },
    description:
      "npm install reruns on every Docker build? Fix Dockerfile layer order so dependency installs cache until the lockfile actually changes.",
    good: {
      code: 'FROM node:22-slim\nWORKDIR /app\nCOPY package.json package-lock.json ./\nRUN npm ci --omit=dev\nCOPY . .\nCMD ["node", "server.js"]',
      lang: "dockerfile",
      title: "Dockerfile — npm ci caches until the lockfile changes",
    },
    intro:
      "If `COPY . .` sits above your install command, every source-file edit invalidates the copy layer — and everything after it, including the install. That is why `npm ci` (or `pip install`, or `bundle install`) reruns from scratch on every build even though the dependencies didn't change. This rule flags installs that run after the full application source has been copied.",
    notes:
      "The same pattern applies to every ecosystem: `requirements.txt` before `pip install`, `go.mod`/`go.sum` before `go mod download`, `Gemfile` before `bundle install`, `Cargo.toml` before the build. Pair it with a [`.dockerignore`](/docs/reference/rules/use-dockerignore) so stray files can't invalidate the copy layer either.\n\nThe rule counts a copy of the whole build context, of `src`, or of anything under `src/` as a copy of the source. Dependency manifests and lockfiles under `src/` are the exception: `COPY src/package.json src/package-lock.json ./` before `npm ci` is the layout this rule asks for, so it is not flagged.\n\nThe install commands it knows are `npm install`, `npm i`, `npm ci`, `yarn install`, a bare `yarn` (alone or with flags such as `--frozen-lockfile`), `pnpm install`, `bun install`, `pip install`, `pip3 install`, `go mod download`, `bundle install` and `cargo fetch`. Others, such as `uv sync`, `poetry install`, `composer install` and `dotnet restore`, are not checked. An install from a local store, such as `pnpm install --offline` behind a `pnpm fetch` or `pip install --no-index`, downloads nothing and is not flagged.\n\nInstalling the project itself has to come after the copy, so the rule skips a `pip install` whose targets are all local paths, such as `pip install .` or `pip install -e .`, in two cases: the command has `--no-deps`, or a `pip install` of your dependencies already ran earlier in the same stage, before the copy. Upgrading `pip`, `setuptools` or `wheel` does not count, because it installs none of your dependencies, and neither does another tool's install such as `npm ci`, because it caches nothing for Python. `pip3` is treated the same as `pip`. A bare `pip install .` with no earlier install is still flagged, because pip resolves the dependencies again on every build. So is an install that names a package or a requirements file (`pip install -r requirements.txt`), and so is a global install such as `npm install -g pnpm`: move it above the copy and its download is cached.",
    why: "Docker caches layers top-down: the first changed instruction invalidates everything below it. Dependency manifests change rarely; source files change constantly. Put the rarely-changing thing first — copy just the manifest and lockfile, install, _then_ copy the source — and dependency installation caches across builds. This one reordering routinely takes CI builds from minutes to seconds, and it costs four lines.",
  },

  "docker-doctor/pin-image-version": {
    bad: {
      code: "FROM node\nWORKDIR /app",
      lang: "dockerfile",
      title: "Dockerfile — floating base image",
    },
    description:
      "Why FROM node or FROM node:latest breaks reproducible Docker builds, and how to pin base image tags (or digests) properly.",
    good: {
      code: "FROM node:22.2.0-slim\nWORKDIR /app",
      lang: "dockerfile",
      title: "Dockerfile — pinned tag",
    },
    intro:
      '`FROM node` and `FROM node:latest` mean "whatever the registry serves today". The same Dockerfile produces different images on different days, so a build that passed CI last week can fail — or ship different behavior — this week without a single line changing. This rule flags any `FROM` that uses no tag or the `latest` tag. A base that takes its tag from a build argument is judged by the default of that argument, so `ARG VERSION=latest` followed by `FROM node:$VERSION` is reported. Quotes around the base count for nothing, and the rule follows a variable through every form that BuildKit knows: a word behind `:-` or `:+`, a prefix cut off with `#`, a suffix cut off with `%`, and a replacement with `/`. A build argument with no default is skipped, unless the `FROM` line gives a fallback of its own. Two more cases are not judged: a default that leaves the name, tag or digest empty, and a platform argument that BuildKit always fills in, such as `$TARGETARCH`. When a service of a Compose file in the scan passes the argument in `build.args`, that value is judged next to the default, and the message names the service.\n\nThe rule also flags a `COPY --from` that names an image with the `latest` tag, such as `COPY --from=ghcr.io/astral-sh/uv:latest /uv /bin/`. Docker pulls that image like a base image, and the files it copies change whenever the tag moves. A `RUN --mount=from=ghcr.io/astral-sh/uv:latest,target=/uv` mounts files from such an image, so it is flagged too. Both also count behind `ONBUILD`, where every image built on this one runs them.',
    notes:
      "How specific to pin is a spectrum:\n\n- `node:22-slim` — tracks patch releases automatically; fine for most apps.\n- `node:22.2.0-slim` — exact version; rebuilds are stable until you bump it.\n- `node:22.2.0-slim@sha256:…` — digest-pinned; byte-for-byte immutable, the strictest supply-chain posture.\n\nWhichever you choose, let a bot (Renovate, Dependabot) propose the bumps so pinning doesn't decay into running years-old bases.\n\n`COPY --from` and `RUN --mount=from=` also accept a stage name or a named build context, so a source with no tag, such as `COPY --from=nginx`, is not reported. Neither is one that contains a variable, because neither of them expands build arguments.",
    why: 'Unpinned bases break the core promise of a Dockerfile: reproducibility. Debugging becomes guesswork ("it works on my rebuild"), rollbacks stop being rollbacks because rebuilding an old commit pulls a new base, and you silently absorb every change the upstream image publishes — including breaking ones and, in a registry-compromise scenario, malicious ones. Pinning turns base-image updates into a reviewable diff instead of a background surprise.',
  },

  "docker-doctor/pin-model-version": {
    bad: {
      code: "services:\n  agent:\n    image: my-agent:1.2.0\n    models: [gemma3]\nmodels:\n  gemma3:\n    model: ai/gemma3",
      lang: "yaml",
      title: "compose.yaml — whichever weights the registry serves today",
    },
    description:
      "Docker Compose models without a tag pull different weights over time. How to pin Docker Model Runner models to a specific version.",
    good: {
      code: "services:\n  agent:\n    image: my-agent:1.2.0\n    models: [gemma3]\nmodels:\n  gemma3:\n    model: ai/gemma3:4B-Q4_0\n    context_size: 10000",
      lang: "yaml",
      title: "compose.yaml — exact quantization, reproducible behavior",
    },
    intro:
      "The top-level `models:` element (Docker Model Runner, Compose ≥ 2.38) declares AI models as OCI artifacts, and OCI rules apply: `model: ai/gemma3` with no tag resolves to whatever the registry currently serves. For a model, drift means _different weights_: often a different parameter count or quantization, with different memory needs and different behavior on the same prompts. This rule flags top-level models whose `model:` reference has no tag or uses `latest`, and applies the same check to the earlier service-level `provider: { type: model }` syntax.",
    notes:
      "Model tags encode size and quantization (`ai/gemma3:4B-Q4_0`), so the pin also documents the VRAM footprint you tested against. That pairs well with `context_size`, which trades context length against memory on the same weights. Pinning matters double for agents: tool-calling reliability varies sharply between model versions, so an unpinned model can turn a working agent into a flaky one without any code change.",
    why: "An unpinned model is an unversioned dependency at the most behavior-sensitive layer of the stack. When outputs change, nothing in git explains why: the compose file is identical, the app is identical, only the silently updated weights differ. Debugging that means re-benchmarking prompts instead of reading a diff. A pinned tag turns 'the model changed' from a hypothesis into a visible line in version control, exactly like `pin-service-image` does for service images.",
  },

  "docker-doctor/pin-service-image": {
    bad: {
      code: "services:\n  web:\n    image: nginx\n  cache:\n    image: redis:latest",
      lang: "yaml",
      title: "compose.yaml — images that mean something different every pull",
    },
    description:
      "Compose services with an untagged or :latest image deploy a different container every pull. How to pin service images to a tag or digest.",
    good: {
      code: "services:\n  web:\n    image: nginx:1.27-alpine\n  cache:\n    image: redis:7.4-alpine",
      lang: "yaml",
      title: "compose.yaml — every host resolves the same image",
    },
    intro:
      // oxlint-disable-next-line no-template-curly-in-string -- Compose interpolation syntax, shown literally
      '`image: nginx` and `image: redis:latest` both mean "whatever the registry serves today". In a Compose file that\'s worse than in a Dockerfile, because the file _is_ the deployment: two hosts running the same file can silently run different software, and so can one host after a reboot pulls fresh. This rule flags service images with no tag or with the mutable `latest` tag. Services built from a local `build:` context are skipped, and so is a service that runs an image another service builds, in the same file or in the override pair it belongs to. An override that takes `build` away with `!reset` leaves the image to be pulled, so an unpinned one is reported at that tag. A service with `pull_policy: never` is skipped too, because Compose only uses the image already on the host. A `${VAR:-default}` reference is judged by its default, so `redis:${REDIS_TAG:-latest}` is reported, and a reference that still depends on a variable with no default is skipped. The `image` of a `pre_start` step or of an entry of `jobs` is judged the same way. A step with no `image` runs the image of its service, so it is not reported.\n\nA service can need more images than its own, and the rule judges two of them the same way. One is the source of a volume with `type: image`, unless it is the name of a service. The other is an image that `build.additional_contexts` names with `docker-image://`. Such a context can replace the base image that a Dockerfile pins, so `node:22-alpine: docker-image://node:latest` builds from `latest`.',
    notes: [
      "A version tag (`nginx:1.27-alpine`) is the practical default: readable, and mutated rarely enough for most services. For supply-chain-sensitive deployments, pin the digest (`nginx:1.27-alpine@sha256:…`). A digest is immutable by construction, and the tag next to it stays as documentation. Renovate and Dependabot both understand Compose files, so pinned versions don't have to mean stale versions. The same reasoning for Dockerfile base images lives in `pin-image-version`.",
      "A service that runs an image another service builds is still reported when its own `pull_policy` is `always`, `daily`, `weekly` or `every_<duration>`, because Compose then pulls from the registry over the built image. The same policy on the service that builds the image has the same effect. `myapp` and `myapp:latest` count as the same image.",
      "The rule judges the `image:` lines each Compose file writes, so an override's `image:` is checked in the override, at its own line. An image that the override removes with `image: !reset null`, or replaces with an empty `!override`, names no image and is not checked.",
    ].join("\n\n"),
    why: "Unpinned images break the two properties a deployment file exists to provide. Reproducibility: \"works on staging\" means nothing if production pulled a different `latest` an hour later. Rollback: re-deploying yesterday's compose file after a bad release still pulls today's image, so the rollback undoes nothing. Pinning makes the file's git history an accurate record of what actually ran, which is also what an incident review needs.",
  },

  "docker-doctor/prefer-copy-over-add": {
    bad: {
      code: "FROM node:22-slim\nWORKDIR /app\nADD package.json ./\nADD src/ ./src/",
      lang: "dockerfile",
      title: "Dockerfile — ADD used as a plain copy",
    },
    description:
      "COPY vs ADD in a Dockerfile: why COPY is the right default and when ADD is the correct tool.",
    good: {
      code: "FROM node:22-slim\nWORKDIR /app\nCOPY package.json ./\nCOPY src/ ./src/",
      lang: "dockerfile",
      title: "Dockerfile — COPY states exactly what happens",
    },
    intro:
      "Use `COPY` for ordinary files and directories. `ADD` can also unpack local tar archives, download files, or clone Git repositories. This rule reads quoted sources and JSON arrays as well as unquoted paths.",
    notes:
      "Keep `ADD` for a Git source such as `ADD git@github.com:moby/buildkit.git#v0.14.1:docs /src/`. For a download or a Git source, use `ADD --checksum` so BuildKit verifies what it fetched. See [no-add-remote](/docs/reference/rules/no-add-remote).\n\nDocker recognizes local tar archives by their contents. This rule checks filenames instead. It recognizes zstd tar names such as `app.tar.zst` and `app.tzst`, but treats `app.zip` and `app.zst` as ordinary files. With `--unpack=false`, `ADD` copies local archives without extracting them, so use `COPY` instead.\n\nThe rule stays silent when a source starts with a variable, as in `ADD $JAR_URL /app.jar`, because `COPY` fails if the value is a URL. It also stays silent when a source ends with a variable, as in `ADD rootfs.$EXT /`, or has a pattern such as `rootfs.tar.*`, because either may name a tar archive. `ADD app-$VERSION.txt /` is still reported.",
    why: "`ADD app.tar.gz /opt/` extracts the files by default. If you want the archive itself in the image, `COPY app.tar.gz /opt/` keeps it intact.",
  },

  "docker-doctor/prefer-read-only-bind-mount": {
    bad: {
      code: "services:\n  web:\n    image: nginx:1.27-alpine\n    volumes:\n      - /opt/certs:/etc/nginx/certs\n      - type: bind\n        source: /srv/site\n        target: /usr/share/nginx/html",
      lang: "yaml",
      title:
        "compose.yaml — host paths the service only reads, mounted writable",
    },
    description:
      "Compose bind mounts are writable by default. When a service only reads a host directory, add :ro or read_only: true so a compromised container cannot change files on the host.",
    good: {
      code: "services:\n  web:\n    image: nginx:1.27-alpine\n    volumes:\n      - /opt/certs:/etc/nginx/certs:ro\n      - type: bind\n        source: /srv/site\n        target: /usr/share/nginx/html\n        read_only: true",
      lang: "yaml",
      title: "compose.yaml — the same mounts, read-only",
    },
    intro:
      "A Compose bind mount is read-write unless you say otherwise, and most of them never needed to be: certificates, model weights, static assets, and configuration are read by the service and written by you. This rule reports bind mounts whose host source lies outside the Compose project (an absolute path, `~`, or `../`) and that are not marked read-only, in either the short syntax (`:ro`) or the long syntax (`read_only: true`). Relative mounts inside the project (`./src:/app/src`) are the usual dev-loop mounts and are not reported; neither is the Docker socket, which has [its own rule](/docs/reference/rules/no-docker-socket-mount). The rule checks each `pre_start` step and each entry of `jobs` the same way, because both run in a container of their own.",
    notes:
      "Append `:ro` to a short-syntax mount, or add `read_only: true` under a long-syntax one. If the service does write there, ask whether the host directory is really the right place: a named volume keeps the data without exposing a host path at all, and [no-broad-bind-mount](/docs/reference/rules/no-broad-bind-mount) covers the case where the path is not just writable but far too wide.\n\nThe rule reports at `info` severity, so it does not affect the health score by much on its own. Raise it to `warning` in `docker-doctor.config.json` for services that run untrusted code, such as coding agents and CI runners.",
    why: "Read-only is the cheapest hardening a bind mount can get, and it removes a whole class of attack rather than one bug. A container that can write to a host directory can plant files where the host will later execute or trust them. On Docker Desktop and Docker Sandboxes, where containers run in a VM and the mount is served from the host, a writable mount is also the precondition for VM-escape bugs: [CVE-2026-77179](https://accomplish.ai/blog/escaping-dockers-hypervisor/) needed to create a file, delete its directory, and replace it with a symlink, none of which works on a read-only mount. The isolation that a VM promises holds only for the paths the guest cannot write.",
  },

  "docker-doctor/prefer-slim-base": {
    bad: {
      code: "FROM node:22\nWORKDIR /app",
      lang: "dockerfile",
      title: "Dockerfile — ~1 GB of OS before the app starts",
    },
    description:
      "Docker image too big? Switching from full OS base images to slim, alpine, or distroless variants cuts hundreds of megabytes.",
    good: {
      code: "FROM node:22-slim\nWORKDIR /app",
      lang: "dockerfile",
      title: "Dockerfile — same runtime, ~75% smaller",
    },
    intro:
      "`FROM node:22` starts you at roughly a gigabyte before your app contributes a byte — the full image ships compilers, version control, and an entire development userland your service will never call. This rule suggests base image variants that start from what the app needs instead: `-slim`, `-alpine`, or distroless.",
    notes:
      "Choosing between the variants:\n\n- **`-slim`** — same distro and libc, minimal package set. The safe default; native modules keep working.\n- **`-alpine`** — smallest mainstream option, but musl libc instead of glibc, which occasionally bites native dependencies.\n- **Distroless** (`gcr.io/distroless/*`) — no shell, no package manager, nothing but the runtime. Smallest attack surface; best applied as the final stage of a [multi-stage build](/docs/reference/rules/use-multi-stage).\n\nIf a build tool is missing in a slim base, install it in the build stage — not by retreating to the full image for production.\n\nImages pulled from the `dhi.io` registry ([Docker Hardened Images](https://docs.docker.com/dhi/)) are minimal by construction, `-dev` variants included, so this rule skips them. It also skips `docker/sandbox-templates`, Docker's agent sandbox images. The rule also recognizes Chainguard, Wolfi, UBI `-minimal` and `-micro`, chiseled Ubuntu and minideb images as minimal by name.\n\nThe rule checks only the stages that end up in the image: the final stage and any earlier stage it builds `FROM`. A full image in a discarded build stage adds nothing to the final image.",
    why: "Every megabyte in the base is pulled on every deploy, stored in every registry copy, scanned by every vulnerability scan — and every package is attack surface and CVE noise regardless of whether your app uses it. The bulk of most images' vulnerability-report volume comes from OS packages the application never touches. Slimmer bases mean faster pulls and cold starts, cheaper storage, and dramatically shorter scan reports.",
  },

  "docker-doctor/require-healthcheck": {
    bad: {
      code: NODE_APP_AS_ROOT,
      lang: "dockerfile",
      title: "Dockerfile — 'running' is the only signal",
    },
    description:
      "Docker HEALTHCHECK examples and why containers without one report as running even when the app inside is dead.",
    good: {
      code: 'FROM node:22-slim\nWORKDIR /app\nCOPY package.json package-lock.json ./\nRUN npm ci --omit=dev\nCOPY . .\nUSER node\nHEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \\\n  CMD ["node", "-e", "fetch(\'http://localhost:3000/health\').then((res) => process.exit(res.ok ? 0 : 1))"]\nCMD ["node", "server.js"]',
      lang: "dockerfile",
      title: "Dockerfile — Docker probes the app itself",
    },
    intro:
      'Without a `HEALTHCHECK`, Docker\'s definition of a healthy container is "the process has not exited". An app that is deadlocked, out of database connections, or returning 500s on every request still shows `Up 3 hours`. This rule suggests adding a `HEALTHCHECK` instruction so the runtime can actually see whether the app works.\n\nThe rule reads the final stage and the stages that it builds on, with their `ONBUILD` triggers. It reports an image that has a `CMD`, an `ENTRYPOINT` or an `EXPOSE` and no `HEALTHCHECK`. An instruction in a stage that the image leaves out does not count. Nor does the `EXPOSE` of a `FROM scratch` image that nothing starts.\n\nWhen a service of a Compose file in the scan builds the Dockerfile, the rule judges the stage that `build.target` names as well, and the message names the service. When the scan cannot tell which stage a service builds, as with `target: $TARGET`, the rule reads every stage as part of the image.',
    notes:
      "The check must exist in the image — slim bases often lack `curl`, so either install it, use `wget --spider -q`, or ship a tiny built-in prober (for Node, a five-line script using `fetch` avoids any extra package). Keep the endpoint cheap and honest: it should verify the app can do real work, not just that the HTTP server accepts connections. `--start-period` gives slow-booting apps grace before failures count.",
    why: 'Health status is what turns Docker from "process supervisor" into something operationally useful: `docker ps` shows `(healthy)`/`(unhealthy)`, restart tooling and orchestrators can replace containers that stopped serving, and Compose\'s `depends_on: condition: service_healthy` — see [use-depends-on-condition](/docs/reference/rules/use-depends-on-condition) — can hold dependents until a service is genuinely ready rather than merely started. None of that works on a container that never defines what healthy means.',
  },

  "docker-doctor/require-labels": {
    bad: {
      code: "FROM node:22 AS build\nLABEL team=red\nFROM node:22-slim\nCOPY --from=build /usr/local/bin/node /usr/local/bin/node",
      lang: "dockerfile",
      title: "Dockerfile with labels only in the build stage",
    },
    description:
      "OCI image labels: using LABEL org.opencontainers.image.* to link a Docker image back to its source repo, revision, and license.",
    good: {
      code: 'FROM node:22-slim\nLABEL org.opencontainers.image.source="https://github.com/acme/api" \\\n      org.opencontainers.image.description="Acme API server" \\\n      org.opencontainers.image.licenses="MIT"\nWORKDIR /app\nCOPY . .\nCMD ["node", "server.js"]',
      lang: "dockerfile",
      title: "Dockerfile — image carries its provenance",
    },
    intro:
      "Six months from now, someone will be staring at an image in a registry asking: which repo builds this, which commit is it, who owns it? Without labels the answer is archaeology. This rule suggests adding `LABEL` metadata — ideally the standard `org.opencontainers.image.*` keys — so the image itself carries the answer.",
    notes:
      "The final image inherits labels from earlier stages it builds `FROM`. `COPY --from` transfers files, not labels.\n\nKeep static labels (source, license, description) in the Dockerfile and inject per-build values at build time: `docker build --label org.opencontainers.image.revision=$GIT_SHA`. If you build with `docker/metadata-action` in GitHub Actions, the standard OCI labels are generated for you. The full key list lives in the [OCI image spec annotations](https://github.com/opencontainers/image-spec/blob/main/annotations.md).",
    why: "Labels are machine-readable provenance. Registries (GitHub Container Registry among them) read `org.opencontainers.image.source` to link an image to its repository; vulnerability scanners and SBOM tools pick up version and license labels; incident responders use `revision` to go from a running container to the exact commit. It's a few bytes of metadata that makes every downstream tool smarter, and CI can inject the dynamic values so they're never stale.",
  },

  "docker-doctor/require-resource-limits": {
    bad: {
      code: "services:\n  api:\n    image: acme/api:1.4.2",
      lang: "yaml",
      title: "compose.yaml — one leak can take down the host",
    },
    description:
      "Docker Compose services without memory or CPU limits can starve the host. How to set deploy.resources.limits.",
    good: {
      code: 'services:\n  api:\n    image: acme/api:1.4.2\n    restart: unless-stopped\n    deploy:\n      resources:\n        limits:\n          cpus: "1.0"\n          memory: 512M',
      lang: "yaml",
      title: "compose.yaml — the leak is contained at 512 MB",
    },
    intro:
      "By default a Compose service can use every byte of memory and every CPU cycle the host has. One service with a memory leak doesn't just die — it drags the whole machine down first, taking every co-located service with it. This rule flags services that define no resource limits.",
    notes: [
      '`docker compose` applies `deploy.resources.limits` directly (no Swarm required). Size limits from observed usage plus real headroom — a limit that\'s too tight turns normal traffic spikes into OOM kills. Note that Java and Node runtimes size their heaps from the container limit only in recent versions; older runtimes may need explicit flags (`-Xmx`, `--max-old-space-size`) to match.\n\nThe service-level `mem_limit`, `cpus`, and `cpu_quota` keys are the older spelling of the same limits and satisfy the rule too. A limit of zero or less, such as `mem_limit: "0"` or `cpu_quota: -1`, limits nothing, so it does not.',
      "A one-shot job, such as a migration that another service waits on with `condition: service_completed_successfully`, still needs a limit. Only [require-restart-policy](/docs/reference/rules/require-restart-policy) exempts it.",
      "A service with a `provider:` mapping is skipped. Compose hands it to a provider instead of running it as a container, so a limit has nothing to apply to.",
      OVERRIDE_PAIRING_NOTE,
    ].join("\n\n"),
    why: "Limits are the isolation part of running containers. With a memory limit, a leaking service is OOM-killed at its cap and restarts — see [require-restart-policy](/docs/reference/rules/require-restart-policy) — while its neighbors keep serving; without one, the _host_ OOM killer picks a victim, and it often picks wrong (your database, for instance). CPU limits likewise keep one busy-looping service from starving everything else. Setting limits also forces the question every production service should answer: how much is this supposed to use?",
  },

  "docker-doctor/require-restart-policy": {
    bad: {
      code: "services:\n  api:\n    image: acme/api:1.4.2",
      lang: "yaml",
      title: "compose.yaml — crash at 3 a.m., down until morning",
    },
    description:
      "Docker Compose services don't restart after a crash or reboot by default. Choosing between restart: always and unless-stopped.",
    good: {
      code: 'services:\n  api:\n    image: acme/api:1.4.2\n    restart: unless-stopped\n    deploy:\n      resources:\n        limits:\n          cpus: "1.0"\n          memory: 512M',
      lang: "yaml",
      title: "compose.yaml — restarts on crash and after reboot",
    },
    intro:
      "The default restart policy is `no`: when a service crashes at 3 a.m. — or the host reboots after a power cut or kernel update — the container simply stays down until a human notices. This rule flags Compose services with no restart policy.",
    notes: [
      "`on-failure[:max-retries]` restarts only on non-zero exits, useful for one-shot jobs that should retry a bounded number of times. Restart policies handle a _dead_ process; they can't see a process that's alive but broken — pair them with a [HEALTHCHECK](/docs/reference/rules/require-healthcheck) so unhealthy states are visible too. Docker restarts with exponential backoff, so a crash-looping service won't peg the host.",
      "A service that another service names under `depends_on` with `condition: service_completed_successfully` is a one-shot job, such as a database migration or a bucket setup. The rule skips it, because `restart: always` would run the job again every time it finishes. Give such a job `restart: on-failure` if it should retry, or nothing. A service under `profiles:` is optional, not one-shot, so it is still checked.",
      "A service with `deploy.mode: replicated-job` or `deploy.mode: global-job` is a Swarm job, [designed to complete and exit with code 0](https://docs.docker.com/reference/compose-file/deploy/#mode), so the rule skips it too. The `replicated` and `global` modes keep their tasks running and are still checked.",
      "A service with a `provider:` mapping is skipped. Compose hands it to a provider instead of running it as a container, so a restart policy has nothing to restart.",
      OVERRIDE_PAIRING_NOTE,
    ].join("\n\n"),
    why: "Crashes are normal operation: OOM kills, unhandled exceptions, dropped database connections, host reboots. A restart policy is the difference between a 10-second blip and an outage that lasts until someone checks. `unless-stopped` is the policy that matches operational intent — it restarts on any crash and after reboot, but stays down when you _deliberately_ stopped the service (whereas `always` will resurrect it at the next daemon restart, surprising whoever stopped it for maintenance).",
  },

  "docker-doctor/sort-multiline-args": {
    bad: {
      code: "FROM debian:12-slim\nRUN apt-get update && apt-get install -y --no-install-recommends \\\n    git \\\n    curl \\\n    libpq-dev \\\n    ca-certificates \\\n    curl \\\n  && rm -rf /var/lib/apt/lists/*",
      lang: "dockerfile",
      title: "Dockerfile — is anything duplicated? Who can tell",
    },
    description:
      "Sorting multi-line package lists in a Dockerfile alphabetically: cleaner diffs, no duplicate packages, easier reviews.",
    good: {
      code: "FROM debian:12-slim\nRUN apt-get update && apt-get install -y --no-install-recommends \\\n    ca-certificates \\\n    curl \\\n    git \\\n    libpq-dev \\\n  && rm -rf /var/lib/apt/lists/*",
      lang: "dockerfile",
      title: "Dockerfile — sorted; the duplicate curl is now obvious to spot",
    },
    intro:
      "A long unsorted package list in a `RUN apt-get install` or `apk add` turns every change into a hunt: is `libpq-dev` already in here? Did two branches both append `git` at the end? This rule suggests keeping multi-line package lists sorted alphabetically.",
    notes:
      "The rule reads the lists of `apt`, `apt-get`, `apk`, `dnf`, `yum` and `microdnf`. Versions, options and their values are not compared, and neither are names it cannot know, such as `$EXTRA_PACKAGES` or `$(cat packages.txt)`.",
    why: "Sorted lists make duplicates impossible to miss, merge conflicts rarer (two branches appending to the same last line is the classic conflict), and reviews instant — a one-line diff in a sorted list is exactly the package that changed. It's the same reason import statements get sorted. Zero runtime effect, purely a maintainability win, and `docker-doctor` only asks for it once the list spans multiple lines.",
  },

  "docker-doctor/undefined-model-reference": {
    bad: {
      code: "services:\n  agent:\n    image: my-agent:1.2.0\n    models:\n      gemma:\n        endpoint_var: MODEL_RUNNER_URL\nmodels:\n  gemma3:\n    model: ai/gemma3:4B-Q4_0",
      lang: "yaml",
      title: "compose.yaml — service binds a model name that doesn't exist",
    },
    description:
      "A Compose service references a model that isn't declared under the top-level models element. Why the names must match and how the binding works.",
    good: {
      code: "services:\n  agent:\n    image: my-agent:1.2.0\n    models:\n      gemma3:\n        endpoint_var: MODEL_RUNNER_URL\nmodels:\n  gemma3:\n    model: ai/gemma3:4B-Q4_0",
      lang: "yaml",
      title: "compose.yaml — reference and declaration agree",
    },
    intro:
      "With Docker Model Runner, a service consumes a model in two steps: the top-level `models:` element declares it under a name and maps it to an OCI artifact, and the service's own `models:` section references that name, either as a plain list or as a map with `endpoint_var`/`model_var` bindings. The names must match exactly. A typo, or a model renamed in one place but not the other, leaves a reference with nothing to resolve to. The rule checks literal names. Compose can substitute variables in list entries, so the rule skips those entries when the project declares models. Mapping keys are always literal.",
    notes: [
      "The binding is how connection details reach your app: Compose starts the declared model via Model Runner and injects its URL and identifier into the service's environment, using either the default variables or the names you chose with `endpoint_var`/`model_var`. That's also why this error can surface confusingly late: the symptom is an agent failing to reach its endpoint at startup, several layers away from the one-word mismatch in the compose file. The rule intentionally has no opinion in the other direction; a declared model that no service references yet is fine.",
      MODEL_PAIRING_NOTE,
    ].join("\n\n"),
    why: "This is a hard error caught cheap. The mismatch is invisible to a YAML syntax check, because both sections are individually valid. At runtime it appears as environment variables that were never injected, which reads like an app bug, not a compose bug. A linter comparing the two name sets finds it before anything is pulled or started, which is exactly the class of cross-reference mistake static analysis exists for.",
  },

  "docker-doctor/use-depends-on-condition": {
    bad: {
      code: "services:\n  web:\n    build: .\n    depends_on:\n      - db\n\n  db:\n    image: postgres:17-alpine",
      lang: "yaml",
      title: "compose.yaml — app starts before postgres accepts connections",
    },
    description:
      "docker compose depends_on doesn't wait for the database to be ready. Using condition: service_healthy to fix startup race conditions.",
    good: {
      code: 'services:\n  web:\n    build: .\n    depends_on:\n      db:\n        condition: service_healthy\n\n  db:\n    image: postgres:17-alpine\n    healthcheck:\n      test: ["CMD-SHELL", "pg_isready -U postgres"]\n      interval: 5s\n      timeout: 3s\n      retries: 5',
      lang: "yaml",
      title: "compose.yaml — app waits until postgres is actually ready",
    },
    intro:
      "Short-form `depends_on: [db]` controls start **order**, not readiness: Compose starts the app the instant the database _container_ exists — several seconds before the database inside it accepts connections. The app's first connection attempt fails, and you're in crash-loop-until-the-race-resolves territory. This rule flags short-form `depends_on` lists. A list whose entries all get a condition from the other file of an override pair passes, because Compose merges the two.",
    notes: [
      "The conditions: `service_healthy` (wait for the healthcheck to pass — what you want for databases and queues), `service_started` (the old short-form behavior), and `service_completed_successfully` (wait for a one-shot task like a migration job to exit 0 — handy for `migrate → app` sequences). Startup ordering complements, but doesn't replace, connection retry logic in the app: services can still become unready _later_.",
      "A list that names only services with a `provider:` mapping is accepted. Compose does not wait on a provider service, so a condition on it would change nothing.",
      '`service_healthy` needs a healthcheck on the dependency: `docker compose up` stops with `container <name> has no healthcheck configured` when it waits on a container without one. So when a listed service sets no `healthcheck`, or turns it off with `disable: true` or `test: ["NONE"]`, the finding names it and asks for a healthcheck first. The rule reads the merged project, so a healthcheck the base file sets counts for a list in its override. It cannot see a `HEALTHCHECK` in the image.',
    ].join("\n\n"),
    why: '"Web can\'t connect to postgres on `docker compose up`, but works after a restart" is one of the most-asked Compose questions, and this race is the answer. The fix is built in: give the dependency a `healthcheck` that verifies real readiness, and make the dependent wait with `condition: service_healthy`. Compose then holds the app until the database has _proven_ it accepts connections — no `sleep 10`, no wait-for-it scripts, no retry-loop scaffolding around startup.',
  },

  "docker-doctor/use-dockerignore": {
    bad: {
      code: "$ docker build .\n=> transferring context: 482.16MB   # node_modules, .git, logs — all of it\n=> [4/5] COPY . .                    # …and now it's in the image",
      lang: "text",
      title: "Build without .dockerignore",
    },
    description:
      "Missing .dockerignore? Why node_modules, .git and .env end up in your Docker image, slow down builds, and how to write one.",
    diagnosticSource: {
      code: 'FROM node:22-slim\nWORKDIR /app\nCOPY . .\nRUN npm ci\nCMD ["node", "index.js"]',
      lang: "dockerfile",
    },
    good: {
      code: "node_modules\n.git\ndist\n*.log\n.env*\nDockerfile\ncompose.yaml",
      lang: "text",
      title: ".dockerignore",
    },
    intro:
      "Without a `.dockerignore`, `docker build` ships your **entire** project directory to the daemon as build context — `node_modules`, `.git` history, logs, local `.env` files — and `COPY . .` happily bakes all of it into the image. This rule fires when a Dockerfile is not accompanied by a `.dockerignore` file.",
    notes:
      'Start from the entries above and add your ecosystem\'s equivalents (`__pycache__`, `target/`, `vendor/`, `.venv`). Ignoring `node_modules` is not optional polish — a host-platform `node_modules` copied into a Linux image is also a common source of "works locally, crashes in Docker" native-module bugs. The install should happen _inside_ the build, ordered for cache as described in [order-layers](/docs/reference/rules/order-layers).',
    why: "Three failures, one missing file. **Speed:** a multi-hundred-megabyte context is uploaded on every single build before the first instruction runs. **Cache:** `COPY . .` fingerprints everything it copies, so an updated log file or editor swap file invalidates the layer — and every layer after it — even though nothing meaningful changed. **Security:** `.env` files, credentials, and the full `.git` history quietly become part of an artifact that gets pushed to registries. A `.dockerignore` fixes all three and takes a minute to write.",
  },

  "docker-doctor/use-exec-form": {
    bad: {
      code: "FROM node:22-slim\nWORKDIR /app\nCOPY . .\nCMD node server.js",
      lang: "dockerfile",
      title: "Dockerfile — the shell eats SIGTERM",
    },
    description:
      "Docker container takes 10 seconds to stop? Shell form CMD swallows SIGTERM. How exec form fixes signal handling and graceful shutdown.",
    good: {
      code: 'FROM node:22-slim\nWORKDIR /app\nCOPY . .\nCMD ["node", "server.js"]',
      lang: "dockerfile",
      title: "Dockerfile — the app is PID 1 and receives signals",
    },
    intro:
      '`CMD node server.js` (shell form) doesn\'t run your app as PID 1 — it runs `/bin/sh -c "node server.js"`, and the shell becomes PID 1 with your app as its child. When Docker sends `SIGTERM` on `docker stop`, the shell receives it and does **not** forward it. Your app never hears the shutdown request. This rule flags shell-form `CMD` and `ENTRYPOINT` instructions.',
    notes:
      "Exec form is a JSON array, so it must use **double quotes**, and there is no shell: `$VAR`, pipes, and `&&` won't work inside it. If you genuinely need shell features at startup, wrap them in an entrypoint script that ends with `exec node server.js` — `exec` replaces the shell so the app still ends up as PID 1. Then make sure the app actually handles `SIGTERM`; PID 1 gets no default signal handlers.\n\nThe rule does not report a shell-form `CMD` or `ENTRYPOINT` whose first command word is `exec` followed by a command, such as `ENTRYPOINT exec top -b`, which is the shell-form example in the Dockerfile reference. Leading `NAME=value` words are skipped first. The command line must not be a pipeline or a background job, because the shell runs each part of those in a subshell and stays PID 1, so `CMD exec node x | tee log` and `CMD exec node x &` are still reported. A command like `cd /app && exec node server.js` is still reported too, because the shell stays PID 1 until `exec` runs.\n\nThe rule also skips shell form once a `SHELL` instruction is in effect in the stage, set there or in an earlier stage it is built `FROM`, because Docker's [JSONArgsRecommended](https://docs.docker.com/reference/build-checks/json-args-recommended/) build check treats setting `SHELL` as a conscious choice of shell form.",
    why: 'The visible symptom is every `docker stop` and every rolling deploy hanging for the 10-second grace period and ending in `SIGKILL`. The invisible symptom is worse: your graceful-shutdown code — draining requests, closing database connections, flushing queues — never runs, because the process is killed, not asked to exit. Exec form (`CMD ["node", "server.js"]`) makes your app PID 1 so signals reach it directly.',
  },

  "docker-doctor/use-multi-stage": {
    bad: {
      code: 'FROM node:22\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci\nCOPY . .\nRUN npm run build\nCMD ["node", "dist/server.js"]',
      lang: "dockerfile",
      title: "Dockerfile — build tools ship to production",
    },
    description:
      "How multi-stage Docker builds keep compilers and build tools out of your production image and cut image size dramatically.",
    good: {
      code: 'FROM node:22 AS build\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci\nCOPY . .\nRUN npm run build\n\nFROM node:22-slim\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci --omit=dev\nCOPY --from=build /app/dist ./dist\nUSER node\nCMD ["node", "dist/server.js"]',
      lang: "dockerfile",
      title: "Dockerfile — build stage discarded, runtime stays clean",
    },
    intro:
      "A single-stage Dockerfile ships everything the build needed: compilers, dev dependencies, source code, package-manager caches. None of that runs in production — it just rides along in every pull. This rule suggests splitting build and runtime into separate stages when a Dockerfile shows build activity but only one `FROM`. The commands it takes for a build are `npm run build`, `pnpm run build`, `pnpm build`, `yarn build`, `bun run build`, `cargo build`, `go build`, `make` and `cmake`. A script such as `build:prod` counts, `build-info` and `make --version` do not.",
    notes:
      "Everything in the `build` stage — dev dependencies, source, caches — is discarded; only what the final stage explicitly copies survives. For compiled languages the gap is even larger: a Go or Rust binary can run `FROM gcr.io/distroless/static`, taking the image from gigabytes to tens of megabytes.",
    why: "The runtime image should contain the app and its runtime, nothing else. Multi-stage builds get you there without shell gymnastics: one stage has the full toolchain, the final stage starts from a clean base and `COPY --from` pulls in only the built artifacts. The payoff is smaller images (often by hundreds of megabytes), faster pulls and cold starts, and a much smaller attack surface — a compiler in a production container only ever helps an attacker.",
  },

  "docker-doctor/use-pipefail": {
    bad: {
      code: "FROM debian:12-slim\nRUN curl -fsSL https://example.com/install.sh | sh",
      lang: "dockerfile",
      title: "Dockerfile — a failed curl still builds green",
    },
    description:
      "curl | sh in a Dockerfile succeeds even when curl fails. How set -o pipefail makes Docker RUN pipelines fail loudly.",
    good: {
      code: 'FROM debian:12-slim\nSHELL ["/bin/bash", "-o", "pipefail", "-c"]\nRUN curl -fsSL https://example.com/install.sh | sh',
      lang: "dockerfile",
      title: "Dockerfile — any failure in the pipe fails the build",
    },
    intro:
      'A shell pipeline\'s exit code is the exit code of its **last** command. So `RUN curl -fsSL https://example.com/install.sh | sh` succeeds as long as `sh` exits 0 — even if `curl` got a 404 and piped it nothing. The build goes green with the tool silently not installed. This rule flags `RUN` pipelines executed without `pipefail`. It reads the `RUN` as a shell does, so a pipe inside `"$(…)"` and one in the script of a `bash -c "…"` count. It does not count a `|` that is not a pipe, such as an alternative in a `case` pattern (`x86_64 | amd64)`) or in `[[ $x =~ (a|b) ]]`, the `>|` redirect, a bar inside arithmetic expansion (`$(( ))`) or a parameter expansion, a bar inside quotes, or an escaped `\\|`. `set -o pipefail` counts for the pipes behind it. A pipe that reads from `echo` or `printf`, as in `echo "$SUM  app.tgz" | sha256sum -c -`, is not reported, because those do not fail.',
    notes:
      "`pipefail` is a bash/ash feature, and Debian-family images run `RUN` under `/bin/sh` (dash), which supports it only in newer releases and not in Debian 12 — hence the `SHELL` instruction in the fix. On Alpine, BusyBox ash supports it, so `RUN set -o pipefail && curl … | sh` works per-line without changing `SHELL`. Setting `SHELL` once at the top covers every subsequent `RUN` in the stage.\n\nThe rule does not report a shell-form `RUN` while the stage's `SHELL` is `cmd`, `powershell` or `pwsh`, because those shells have no `pipefail` option. A later `SHELL` that names a POSIX shell, or a fresh `FROM` of a base image, brings the check back.",
    why: "Silent partial failure is the worst kind in a build: the image ships and the problem surfaces at run time, far from the line that caused it. With `set -o pipefail`, a failure anywhere in the pipeline fails the `RUN`, which fails the build — turning a production surprise into an immediate, pointing-at-the-right-line build error. One flag converts wrong-but-green into red.",
  },

  "docker-doctor/useradd-no-log-init": {
    bad: {
      code: "FROM debian:12-slim\nRUN useradd -u 100000 appuser\nUSER appuser",
      lang: "dockerfile",
      title: "Dockerfile — a high UID balloons the layer",
    },
    description:
      "useradd with a high UID can add gigabytes to a Docker image via /var/log/faillog. Why useradd needs --no-log-init in Dockerfiles.",
    good: {
      code: "FROM debian:12-slim\nRUN useradd --no-log-init -u 100000 appuser\nUSER appuser",
      lang: "dockerfile",
      title: "Dockerfile — accounting files never created",
    },
    intro:
      '`RUN useradd -u 100000 appuser` can silently add **gigabytes** to an image. `useradd` initializes the `/var/log/faillog` and `/var/log/lastlog` accounting files, which are indexed by UID — creating a high-UID user makes them enormous sparse files, and Docker\'s layer format stores sparse files at their full apparent size. This rule flags a `useradd` that sets a UID of six or more digits without `--no-log-init` or its short form `-l`, the same cut-off as hadolint\'s DL3046. A `useradd` with no `-u`, a shorter UID, or a UID that comes from a variable is not reported. The rule reads the commands a `RUN` runs. That includes a `useradd` after `&&`, `;`, `if`, `then`, `do` or `!`, behind `sudo`, `env`, `exec`, `command`, `time`, `nice` or `xargs`, on a line of a `RUN <<EOF` body, and in the script of a `sh -c "…"` or a `su -c "…"`. A word that only names `useradd`, as in `echo "useradd -u 100000 app"`, does not count.',
    notes:
      "`-r` creates a system account (no home directory, UID from the system range), which is usually what a service container wants. On Alpine the equivalent tool is `adduser -S`, which doesn't have this problem. Creating a non-root user in the first place is the subject of [no-root-user](/docs/reference/rules/no-root-user).\n\nThe rule misses a few real cases on purpose. `lastlog` keeps a 292-byte record for each UID, so UID 65532 (the usual `nonroot` user) already makes a sparse file of about 19 MB, and a UID under 100000 is never reported. That size is small next to the gigabytes of a UID in the millions. A UID read from a variable is also skipped, because the rule cannot know its value. Add `-l` to those `useradd` calls if the extra layer size matters to you.",
    why: "This is a genuine footgun (docker/docker#5419): the Dockerfile looks completely innocent, the build succeeds, and the image is mysteriously huge — nothing in the file hints that a login-accounting quirk from the 1990s is the cause. `--no-log-init` skips initializing those files, which containers never use anyway (nobody interactively logs into a container through the login subsystem). There is no downside; it's pure insurance.",
  },
};
