import type { ComposeMapping, ComposeValue } from "../../src/index";
import type { Random } from "./random";

const NAMES = ["api", "db", "proxy", "web", "worker"];

const IMAGES = [
  "nginx",
  "nginx:latest",
  "nginx:1.27-alpine",
  "redis@sha256:abc",
  "registry.example.com:5000/team/app",
  "ollama/ollama:0.5.0",
  "qdrant/qdrant:v1.12.0",
  "docker/mcp-gateway:v1",
  "tecnativa/docker-socket-proxy:0.3",
  "wollomatic/socket-proxy:1",
  "ghcr.io/open-webui/open-webui:main",
  "docker/model-runner:1",
];

const PORTS: readonly ComposeValue[] = [
  "8080:80",
  "127.0.0.1:8080:80",
  "0.0.0.0:8080:80",
  "80",
  "8000-8010:8000-8010",
  "53:53/udp",
  "11434:11434",
];

const VOLUMES: readonly ComposeValue[] = [
  "/var/run/docker.sock:/var/run/docker.sock",
  "/var/run/docker.sock:/var/run/docker.sock:ro",
  "/var/run:/host/run",
  "/:/host:ro",
  "/etc:/host/etc",
  "/etc/localtime:/etc/localtime:ro",
  "./src:/app",
  "./src:/app:ro",
  "..:/up",
  "~/.ssh:/root/.ssh",
  "~/.docker/config.json:/root/.docker/config.json:ro",
  "/run/containerd/containerd.sock:/x.sock",
  "data:/data",
  "host:/host",
  "/data",
  "./config.yaml:/qdrant/config/config.yaml:ro",
];

const ENVIRONMENT = [
  "MODE=prod",
  "API_TOKEN=abc123def456",
  "DB_PASSWORD=hunter2hunter",
  "DATABASE_URL=postgres://app:s3cr3tvalue@db/app",
  "CONTAINERS=1",
  "POST=1",
  "EXEC=1",
  "WEBUI_AUTH=False",
  "OLLAMA_HOST=127.0.0.1",
  "QDRANT__SERVICE__API_KEY=k",
  "DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS=true",
  "PASS_THROUGH",
];

const COMMANDS = [
  "node a.js",
  "gateway run --verify-signatures=false",
  "--block-secrets=false --allow-unauthenticated",
  "-allowPOST=.*",
  "server --password=hunter2hunter",
];

const USERS = ["root", "0", "0:0", "1000:1000", "node"];

const TEST_COMMANDS: readonly ComposeValue[] = [
  "curl -f http://localhost",
  ["CMD", "true"],
  ["NONE"],
];

const some = <T>(random: Random, items: readonly T[], most: number): T[] => [
  ...new Set(
    Array.from({ length: 1 + random.below(most) }, () => random.pick(items))
  ),
];

type Setting = (random: Random) => ComposeMapping;

const SETTINGS: readonly Setting[] = [
  (random) => ({ ports: some(random, PORTS, 3) }),
  (random) => ({ ports: some(random, PORTS, 1) }),
  (random) => ({ volumes: some(random, VOLUMES, 4) }),
  (random) => ({ volumes: some(random, VOLUMES, 2) }),
  (random) => ({
    environment: some(random, ENVIRONMENT, 4).filter(
      (entry, index, all) => all.indexOf(entry) === index
    ),
  }),
  (random) => ({ command: random.pick(COMMANDS) }),
  (random) => ({ user: random.pick(USERS) }),
  () => ({ privileged: true }),
  () => ({ privileged: false }),
  (random) => ({
    cap_add: some(
      random,
      ["ALL", "SYS_ADMIN", "CAP_SYS_MODULE", "NET_ADMIN"],
      3
    ),
  }),
  (random) => ({
    security_opt: some(
      random,
      ["seccomp:unconfined", "apparmor=unconfined", "no-new-privileges:true"],
      2
    ),
  }),
  (random) => ({
    devices: some(
      random,
      ["/dev/kvm:/dev/kvm", "/dev/sda:/dev/sda", "/dev/mem"],
      2
    ),
  }),
  () => ({ pid: "host" }),
  () => ({ ipc: "host" }),
  (random) => ({
    network_mode: random.pick(["host", "service:api", "service:web", "bridge"]),
  }),
  () => ({ restart: "always" }),
  () => ({ restart: "no" }),
  () => ({ mem_limit: "512m" }),
  () => ({ deploy: { resources: { limits: { cpus: "1" } } } }),
  (random) => ({ deploy: { mode: random.pick(["global-job", "replicated"]) } }),
  (random) => ({ depends_on: some(random, NAMES, 2) }),
  (random) => ({
    depends_on: {
      [random.pick(NAMES)]: {
        condition: random.pick([
          "service_completed_successfully",
          "service_healthy",
        ]),
      },
    },
  }),
  (random) => ({ healthcheck: { test: random.pick(TEST_COMMANDS) } }),
  () => ({ use_api_socket: true }),
  () => ({ env_file: ".env" }),
  (random) => ({
    volumes_from: some(random, NAMES, 1),
  }),
  (random) => ({
    networks: some(random, ["front", "back"], 2),
  }),
  (random) => ({
    build: random.pick<ComposeValue>([
      ".",
      { context: ".", network: "host" },
      { context: ".", dockerfile: "Dockerfile", target: "build" },
      {
        context: ".",
        dockerfile_inline: "FROM node\nUSER root\nCMD node a.js\n",
      },
      { args: { TOKEN: "abc123def456" }, context: "." },
    ]),
  }),
  (random) => ({
    models: some(random, ["llm", "missing"], 2),
  }),
  (random) => ({
    configs: some(random, ["sock", "conf"], 2),
  }),
  (random) => ({ pull_policy: random.pick(["always", "never", "missing"]) }),
  (random) => ({ extends: { service: random.pick(NAMES) } }),
  (random) => ({ container_name: random.pick(["one", "two"]) }),
];

const generateService = (random: Random, name: string) => {
  const service: Record<string, ComposeValue> = {};

  if (random.chance(0.9)) {
    service.image = random.pick(IMAGES);
  }

  for (let count = random.below(7); count > 0; count -= 1) {
    Object.assign(service, random.pick(SETTINGS)(random));
  }

  const parent = service.extends;

  // Compose refuses a service that extends itself.
  if (JSON.stringify(parent) === JSON.stringify({ service: name })) {
    delete service.extends;
  }

  return service;
};

/** The value of a Compose file, with its lists in their short form. */
export const generateCompose = (random: Random) => ({
  configs: {
    conf: { file: "./conf" },
    sock: { file: random.pick(["/var/run/docker.sock", "./sock"]) },
  },
  models: { llm: { model: random.pick(["ai/smollm2", "ai/smollm2:360M"]) } },
  networks: { back: null, front: null },
  services: Object.fromEntries(
    some(random, NAMES, 4).map((name) => [name, generateService(random, name)])
  ),
  // Compose reads no version. A name is as much of a note to it.
  [random.chance(0.1) ? "version" : "x-version"]: "3.8",
  volumes: {
    data: null,
    host: {
      driver: "local",
      driver_opts: {
        device: random.pick(["/etc", "/srv/x", "/var/run"]),
        o: "bind",
        type: "none",
      },
    },
  },
});
