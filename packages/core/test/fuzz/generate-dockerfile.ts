import type { Random } from "./random";

const BASES = [
  "scratch",
  "node:22-slim",
  "node:22",
  "node",
  "python:3.12-alpine",
  "debian:12-slim",
  "ubuntu:latest",
  "golang:1.22-alpine",
  "nginxinc/nginx-unprivileged:1.27",
  "gcr.io/distroless/static:nonroot",
  "dhi.io/node:22",
  "localhost:5000/app",
  "registry.example.com/team/app@sha256:abc",
  "mcr.microsoft.com/dotnet/aspnet:8.0-jammy-chiseled",
];

const NAMES = ["base", "build", "deps", "test"];

const COMMANDS = [
  "apt-get update",
  "apt-get install -y curl git",
  "apt-get install -y --no-install-recommends zlib1g curl",
  "apt-get -y upgrade",
  "apt install -y vim",
  "rm -rf /var/lib/apt/lists/*",
  "apk add --no-cache curl",
  "apk add curl bash",
  "apk --no-cache add curl",
  "rm -rf /var/cache/apk/*",
  "dnf install -y git",
  "dnf clean all",
  "microdnf install -y git",
  "yum install -y git",
  "yum clean all",
  "npm ci",
  "npm install",
  "npm ci --omit=dev",
  "npm run build",
  "npm prune --omit=dev",
  "npm --prefix app ci",
  "yarn install --frozen-lockfile",
  "yarn",
  "yarn build",
  "pnpm install",
  "pnpm install --prod",
  "corepack enable",
  "bun install",
  "bun run build",
  "pip install -r requirements.txt",
  "pip install --no-cache-dir flask",
  "pip3 install flask",
  "python -m pip install flask",
  "pip install .",
  "cd /app",
  "cd src",
  "cd ..",
  "make",
  "make install",
  "go build ./...",
  "go mod download",
  "cargo build --release",
  "cargo fetch",
  "bundle install",
  "curl -fsSL https://example.com/install.sh | sh",
  "curl -fsSL https://example.com/a.tgz | tar xz",
  "echo hello | tee /x",
  "set -e",
  "set -eux",
  "set -o pipefail",
  "useradd -u 1000000 app",
  "useradd -l -u 1000000 app",
  "useradd -u 1000 app",
  "adduser -D app",
  "chown -R app /app",
  "mkdir -p /app",
  "sudo apt-get install -y curl",
  "sh -c 'cd /x && make'",
  'bash -c "npm ci"',
  "true",
  "(cd /x && make)",
  "test -f x || npm ci",
  "if [ -f yarn.lock ]; then yarn install; else npm ci; fi",
  "for p in a b; do cd $p; done",
];

const RUN_FLAGS = [
  "--mount=type=cache,target=/root/.npm ",
  "--mount=type=cache,target=/root/.cache/pip ",
  "--mount=type=cache,target=/var/cache/apt ",
  "--mount=type=cache,target=/var/lib/apt/lists ",
  "--mount=type=secret,id=npm ",
  "--mount=type=bind,from=build,target=/b ",
  "--mount=from=busybox:latest,target=/b ",
  "--network=host ",
  "--security=insecure ",
];

const OTHERS = [
  "COPY . .",
  "COPY . /app",
  "COPY package.json package-lock.json ./",
  "COPY package*.json ./",
  "COPY requirements.txt .",
  "COPY src ./src",
  "COPY --from=build /app /app",
  "COPY --from=nginx:latest /a /a",
  "COPY --chown=app:app . .",
  "ADD . .",
  "ADD app.tar.gz /",
  "ADD config.json /etc/",
  "ADD https://example.com/a.tgz /tmp/",
  "ADD --checksum=sha256:abc https://example.com/a.tgz /tmp/",
  "ADD https://example.com/r.git#v1 /r",
  "WORKDIR /app",
  "WORKDIR app",
  "WORKDIR $HOME_DIR",
  "ENV HOME_DIR=/srv",
  "ENV HOME_DIR srv",
  "ENV NODE_ENV=production",
  "ENV NODE_ENV production",
  "ENV PIP_NO_CACHE_DIR=1",
  "ENV A=1 B=2 C=3",
  "ENV API_TOKEN=abc123def456",
  "ENV API_TOKEN abc123def456",
  "ENV API_TOKEN=$API_TOKEN",
  "ENV DB_PASSWORD=x1y2z3w4 PORT=80",
  "ARG API_KEY=abc123def456",
  "ARG API_KEY",
  "ARG RUNNER=root",
  "ARG RUNNER",
  "USER root",
  "USER node",
  "USER 1000:1000",
  "USER 0:0",
  "USER $RUNNER",
  "LABEL a=b",
  "LABEL a=b c=d",
  "EXPOSE 3000",
  "HEALTHCHECK CMD true",
  "HEALTHCHECK NONE",
  'CMD ["node", "a.js"]',
  "CMD node a.js",
  "CMD exec node a.js",
  "ENTRYPOINT ./start.sh",
  'ENTRYPOINT ["./start.sh"]',
  'SHELL ["/bin/bash", "-o", "pipefail", "-c"]',
  'SHELL ["/bin/bash", "-c"]',
  "VOLUME /data",
  "STOPSIGNAL SIGTERM",
  "ONBUILD RUN npm ci",
  "ONBUILD USER root",
  "ONBUILD USER node",
  "ONBUILD ADD https://example.com/a /a",
  "ONBUILD ENV API_TOKEN=abc123def456",
];

const JOINERS = [" && ", " && ", " && ", "; ", " || "];

const runLine = (random: Random): string => {
  const parts = [random.pick(COMMANDS)];

  while (parts.length < 6 && random.chance(0.5)) {
    parts.push(random.pick(JOINERS), random.pick(COMMANDS));
  }

  const flags = random.chance(0.2) ? random.pick(RUN_FLAGS) : "";

  return `RUN ${flags}${parts.join("")}`;
};

/** A Dockerfile of whole instructions, of one stage or a few. */
export const generateDockerfile = (random: Random): string => {
  const lines: string[] = [];
  const stages = 1 + random.below(3);

  if (random.chance(0.2)) {
    lines.push(`ARG RUNNER=${random.pick(["root", "node", "0"])}`);
  }

  for (let stage = 0; stage < stages; stage += 1) {
    const base = random.pick(random.chance(0.4) ? NAMES : BASES);
    const name = random.chance(0.6) ? ` AS ${random.pick(NAMES)}` : "";

    lines.push(`FROM ${base}${name}`);

    for (let count = random.below(8); count > 0; count -= 1) {
      lines.push(random.chance(0.5) ? runLine(random) : random.pick(OTHERS));
    }
  }

  return `${lines.join("\n")}\n`;
};
