import {
  composeField,
  isComposeMapping,
  isComposeNumber,
  isComposeSequence,
  isComposeString,
} from "../parsers/compose-value";
import { readComposeValue } from "../parsers/variable-value";
import { hasText } from "../text";
import type {
  ComposeMapping,
  ComposeRule,
  ComposeValue,
  Diagnostic,
} from "../types/index";
import { deviceRisks, normalizeCapability } from "./compose-devices";
import { composeFileMounts } from "./compose-file-mounts";
import { inheritedSockets, isReadOnlyProxy } from "./compose-inherited-sockets";
import type { HostPathScope, VolumeMount } from "./compose-mounts";
import {
  bindMountSource,
  classifyHostPath,
  isBroadDirectoryOrSocket,
  isComposeTrue,
  isReadOnlyExemptHostPath,
  mountedVolumeName,
  dockerSocketMount,
  resolvedComposeString,
  volumeBindMount,
  volumeMount,
} from "./compose-mounts";
import {
  environmentVariables,
  gatewayArgs,
  isMcpGateway,
  pflagBool,
} from "./compose-ports";
import type { ComposeUnit } from "./compose-services";
import {
  composeContainers,
  composeHooks,
  composeServices,
  startedContainers,
  startedHooks,
} from "./compose-services";
import { socketProxyRisk } from "./compose-socket-proxy";
import { createDiagnostic } from "./create-diagnostic";
import { quoteBehind, quoteResolved, quoteText } from "./quote-text";
import { findSecretsInValue } from "./variable-secrets";

export const noPrivilegedService: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    const diagnostics: Diagnostic[] = [];

    for (const { config, path, subject } of startedContainers(composeContent)) {
      if (isComposeTrue(config.privileged)) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `${subject} runs in privileged mode. A privileged container has full access to the host's devices and kernel, so compromising this service compromises the host.`,
            this.help,
            context?.locate?.([...path, "privileged"])
          )
        );
      }

      const { cap_add: capAdd } = config;

      if (!isComposeSequence(capAdd)) {
        continue;
      }

      for (const [index, entry] of capAdd.entries()) {
        if (isComposeString(entry) && normalizeCapability(entry) === "ALL") {
          diagnostics.push(
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              `${subject} adds every Linux capability with cap_add '${entry.trim()}'. That grants the kernel powers of privileged mode, so compromising this service compromises the host.`,
              this.help,
              context?.locate?.([...path, "cap_add", index])
            )
          );
        }
      }
    }

    for (const { config, path, subject } of startedHooks(composeContent)) {
      if (isComposeTrue(config.privileged)) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `${subject} runs its command in privileged mode. That gives the command every Linux capability, so compromising it compromises the host.`,
            this.help,
            context?.locate?.([...path, "privileged"])
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "error",
  help: "Remove `privileged: true` and `cap_add: [ALL]` from the service and its lifecycle hooks, and grant the narrowest specific capability the service needs. `ALL` and `SYS_ADMIN` work like privileged mode. Use `devices` for individual device access.",
  key: "docker-doctor/no-privileged-service",
  message: "Do not run services in privileged mode",
};

const HOST_NAMESPACE_EFFECTS = new Map([
  ["cgroup", "the container sees the host's whole cgroup tree, not its own."],
  ["ipc", "the container shares the host's shared memory and message queues."],
  ["pid", "the container can see and signal every process on the host."],
  [
    "userns_mode",
    "root in the container is root on the host, because user namespace remapping is off.",
  ],
  ["uts", "the container shares the host's hostname and domain name."],
]);

export const noHostNamespaces: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    const diagnostics: Diagnostic[] = [];

    for (const { config, path, subject } of startedContainers(composeContent)) {
      for (const [key, value] of Object.entries(config)) {
        const effect = HOST_NAMESPACE_EFFECTS.get(key);

        if (
          effect !== undefined &&
          resolvedComposeString(value)?.trim().toLowerCase() === "host"
        ) {
          diagnostics.push(
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              `${subject} sets '${key}: host', so ${effect}`,
              this.help,
              context?.locate?.([...path, key])
            )
          );
        }
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "Remove the key so the service gets its own namespace. If `ipc: host` is there for shared memory, as PyTorch and vLLM often need, set `shm_size` instead.",
  key: "docker-doctor/no-host-namespaces",
  message:
    "Do not share the host PID, IPC, UTS, cgroup or user namespace with services",
};

const CAPABILITY_RISKS = new Map([
  [
    "DAC_READ_SEARCH",
    "lets it read any file on the host it can name by handle, whatever the permissions",
  ],
  ["SYS_ADMIN", "lets it mount filesystems and reach most of the kernel"],
  ["SYS_MODULE", "lets it load code into the host kernel"],
  ["SYS_RAWIO", "lets it read and write the host's raw I/O ports and memory"],
]);

const SECURITY_OPT_RISKS = new Map([
  ["apparmor:unconfined", "turns off the AppArmor profile"],
  ["label:disable", "turns off SELinux separation"],
  [
    "label:type:spc_t",
    "runs it as SELinux's super privileged container type, which nothing confines",
  ],
  ["seccomp:unconfined", "turns off the syscall filter"],
  [
    "systempaths:unconfined",
    "unmasks the /proc and /sys paths Docker hides by default",
  ],
]);

// Docker reads `seccomp=unconfined` and `seccomp:unconfined` alike.
const normalizeSecurityOpt = (entry: string): string =>
  (resolvedComposeString(entry) ?? "").trim().toLowerCase().replace("=", ":");

const CONFINEMENT_SETTINGS = [
  {
    field: "cap_add",
    normalize: normalizeCapability,
    risks: CAPABILITY_RISKS,
  },
  {
    field: "security_opt",
    normalize: normalizeSecurityOpt,
    risks: SECURITY_OPT_RISKS,
  },
] as const;

export const noWeakenedConfinement: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    const diagnostics: Diagnostic[] = [];

    for (const { config, path, subject } of startedContainers(composeContent)) {
      for (const { field, normalize, risks } of CONFINEMENT_SETTINGS) {
        const entries = config[field];

        if (!isComposeSequence(entries)) {
          continue;
        }

        for (const [index, entry] of entries.entries()) {
          if (!isComposeString(entry)) {
            continue;
          }

          // An entry with a risk is one of a few settings, so it holds no secret.
          const risk = risks.get(normalize(entry));

          if (risk !== undefined) {
            diagnostics.push(
              createDiagnostic(
                file,
                this.key,
                this.defaultSeverity,
                `${subject} sets ${field} '${entry.trim()}', which ${risk}.`,
                this.help,
                context?.locate?.([...path, field, index])
              )
            );
          }
        }
      }

      for (const { entry, field, index, risk } of deviceRisks(config)) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `${subject} sets ${field} ${quoteText(entry)}, which ${risk}.`,
            this.help,
            context?.locate?.([...path, field, index])
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "Remove the capability, the `security_opt` entry or the device. If the service needs one specific thing, grant that instead, such as a single device in `devices`.",
  key: "docker-doctor/no-weakened-confinement",
  message: "Do not weaken container confinement",
};

const MCP_GATEWAY_SOCKET_HELP =
  "The MCP gateway starts a container for each MCP server through this socket, so a read-only socket proxy cannot serve it. Docker's static mode avoids the mount. Run each MCP server as its own Compose service and start the gateway with `--static=true`, as in Docker's compose-static example (https://github.com/docker/mcp-gateway/tree/main/examples/compose-static). Docker marks static mode as experimental.";

// A service can mount one host path twice on a line, or through one merge key.
// The path in the container tells those mounts apart.
const mountPlace = ({ source = "", target }: VolumeMount): string =>
  hasText(target) ? ` at ${quoteBehind(source, target)}` : "";

const socketMountMessage = (
  subject: string,
  mount: VolumeMount,
  proxyRisk: string | undefined
): string => {
  const place = mountPlace(mount);
  const kind = dockerSocketMount(mount);

  if (kind === "engine") {
    return `${subject} bind-mounts ${quoteText(mount.source ?? "")}${place}, the socket of a container engine. Anything running in this container can start containers through it, with every file that the engine can reach.`;
  }

  if (kind === "directory") {
    return `${subject} bind-mounts ${quoteText(mount.source ?? "")}${place}, which contains the Docker socket. A read-only mount still lets the container connect to it, so anything running there can control the Docker daemon: start privileged containers, read every volume, and escape to the host.`;
  }

  return proxyRisk === undefined
    ? `${subject} bind-mounts the Docker socket${place}. Anything running in this container can control the Docker daemon: start privileged containers, read every volume, and escape to the host.`
    : `${subject} bind-mounts the Docker socket${place}, and its socket proxy ${proxyRisk}. The exemption for read-only socket proxies does not apply.`;
};

interface SocketFinding {
  help?: string;
  message: string;
  path: readonly (string | number)[];
}

const ownSocketFindings = ({
  config,
  path,
  subject,
}: ComposeUnit): SocketFinding[] => {
  const help = isMcpGateway(config) ? MCP_GATEWAY_SOCKET_HELP : undefined;
  const findings: SocketFinding[] = [];

  if (isComposeTrue(config.use_api_socket)) {
    findings.push({
      help,
      message: `${subject} sets use_api_socket. Compose mounts the Docker socket into this container and copies your registry credentials into it, so anything running there can control the Docker daemon and push or pull as you.`,
      path: [...path, "use_api_socket"],
    });
  }

  const { volumes } = config;

  if (!isComposeSequence(volumes)) {
    return findings;
  }

  const proxyRisk = socketProxyRisk(config);
  const proxyExempt = isReadOnlyProxy(config);

  for (const [index, volume] of volumes.entries()) {
    const mount = volumeMount(volume);
    const kind = mount && dockerSocketMount(mount);

    if (kind && !(kind !== "directory" && proxyExempt)) {
      findings.push({
        help,
        message: socketMountMessage(subject, mount, proxyRisk),
        path: [...path, "volumes", index],
      });
    }
  }

  return findings;
};

const inheritedSocketFindings = (
  composeContent: ComposeValue
): SocketFinding[] =>
  inheritedSockets(composeContent).map(({ path, source, subject }) => {
    const origin =
      source === undefined
        ? "gets every mount of its service"
        : `takes the mounts of service ${quoteText(source)} with volumes_from`;

    return {
      message: `${subject} ${origin}, so it holds the raw Docker socket that only the socket proxy may have. Anything running there can control the Docker daemon: start privileged containers, read every volume, and escape to the host.`,
      path,
    };
  });

const SOCKET_NAMES = {
  directory: "the directory of the Docker socket",
  engine: "the socket of a container engine",
  socket: "the Docker socket",
} as const;

// The configs and secrets that hand a container the Docker socket, each once,
// however many containers use them.
const fileSocketFindings = (composeContent: ComposeValue): SocketFinding[] => {
  const findings = new Map<string, SocketFinding>();

  for (const { mount, owner, path, unit } of composeFileMounts(
    composeContent
  )) {
    const key = path.join("\n");
    const kind = dockerSocketMount(mount);

    if (
      kind === undefined ||
      findings.has(key) ||
      (kind !== "directory" && isReadOnlyProxy(unit.config))
    ) {
      continue;
    }

    findings.set(key, {
      message: `${owner} bind-mounts ${SOCKET_NAMES[kind]} into each container that uses it. The mount is read-only, but a container can still connect to the socket and control the engine: start privileged containers, read every volume, and escape to the host.`,
      path,
    });
  }

  return [...findings.values()];
};

export const noDockerSocketMount: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    return [
      ...startedContainers(composeContent).flatMap(ownSocketFindings),
      ...inheritedSocketFindings(composeContent),
      ...fileSocketFindings(composeContent),
    ].map(({ help, message, path }) =>
      createDiagnostic(
        file,
        this.key,
        this.defaultSeverity,
        message,
        help ?? this.help,
        context?.locate?.(path)
      )
    );
  },
  defaultSeverity: "error",
  help: "Prefer a read-only filtering socket proxy and reach it over an internal network. The rule treats a proxy as read-only until it finds a common write path, such as POST together with CONTAINERS, EXEC, BUILD, SERVICES, PLUGINS, SWARM, AUTH or SECRETS, a wollomatic -allowPOST, -allowPUT or -allowDELETE, a port published on every interface, or host networking. That list is not complete, so turn on only the API sections the service needs. use_api_socket is the same socket plus your registry credentials, so it is not a safer option.",
  key: "docker-doctor/no-docker-socket-mount",
  message: "Do not bind-mount the Docker socket into services",
};

interface GatewayProtection {
  effect: string;
  flag: string;
}

// Both default to true in `docker mcp gateway run`.
const GATEWAY_PROTECTIONS: readonly GatewayProtection[] = [
  {
    effect:
      "pulls and runs Docker MCP images from the `mcp/` namespace without verifying their signatures",
    flag: "--verify-signatures",
  },
  {
    effect: "no longer scans tool-call arguments and responses for secrets",
    flag: "--block-secrets",
  },
];

const INSECURE_REMOTE_URLS = "DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS";

// The gateway turns the opt-out on for exactly "1" or any case of "true".
// Compose passes a YAML boolean `true` in the map form as "true".
const allowsInsecureRemoteUrls = (config: ComposeMapping): boolean => {
  const { environment } = config;

  if (
    isComposeMapping(environment) &&
    environment[INSECURE_REMOTE_URLS] === true
  ) {
    return true;
  }

  const value = resolvedComposeString(
    environmentVariables(config).get(INSECURE_REMOTE_URLS)
  );

  return value === "1" || value?.toLowerCase() === "true";
};

export const noWeakenedMcpGateway: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    const diagnostics: Diagnostic[] = [];

    for (const [name, config] of composeServices(composeContent)) {
      if (!isMcpGateway(config)) {
        continue;
      }

      const tokens = gatewayArgs(config);

      for (const { effect, flag } of GATEWAY_PROTECTIONS) {
        if (pflagBool(tokens, flag) === false) {
          const { command, entrypoint } = config;

          // `entrypoint: [sh, -c]` takes the flag from `command` too.
          const inEntrypoint =
            pflagBool(gatewayArgs({ command }), flag) === undefined &&
            pflagBool(gatewayArgs({ entrypoint }), flag) !== undefined;

          const key = inEntrypoint ? "entrypoint" : "command";

          diagnostics.push(
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              `Service ${quoteText(name)} starts the MCP gateway with ${flag} turned off, so the gateway ${effect}.`,
              this.help,
              context?.locate?.(["services", name, key])
            )
          );
        }
      }

      if (allowsInsecureRemoteUrls(config)) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `Service ${quoteText(name)} starts the MCP gateway with ${INSECURE_REMOTE_URLS} turned on, so the gateway lets remote MCP URLs use plain HTTP and reach loopback, private and cloud metadata addresses.`,
            this.help,
            context?.locate?.([
              "services",
              name,
              "environment",
              INSECURE_REMOTE_URLS,
            ])
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "Remove `--verify-signatures=false` and `--block-secrets=false` from `command` and `entrypoint`, and `DOCKER_MCP_ALLOW_INSECURE_REMOTE_URLS` from `environment`. Each protection is on by default. `--verify-signatures` verifies Docker MCP images from the `mcp/` namespace before the gateway pulls or runs them, `--block-secrets` scans tool-call arguments and responses for secrets, and without the variable remote MCP URLs must be public HTTPS. See https://docs.docker.com/reference/cli/docker/mcp/gateway/gateway_run/ and https://github.com/docker/mcp-gateway/blob/main/docs/security.md.",
  key: "docker-doctor/no-weakened-mcp-gateway",
  message: "Do not turn off the MCP gateway's protections",
};

const BROAD_SCOPE_REASONS: Partial<Record<HostPathScope, string>> = {
  home: "the whole home directory",
  "home-dotfile":
    "a hidden directory under the home directory, where credentials and tool configuration live",
  parent: "a directory above the Compose project",
  root: "the host's root filesystem",
  system: "a host system directory",
};

interface BroadMount {
  reason: string;
  source: string;
}

// The host path a bind mount exposes and why that is too broad, or null for
// a narrow mount, the Docker socket or anything that is not a bind mount.
const broadBindMount = (mount: VolumeMount): BroadMount | null => {
  if (dockerSocketMount(mount) === "socket") {
    return null;
  }

  const source = bindMountSource(mount);

  if (source === undefined || isReadOnlyExemptHostPath(mount, source)) {
    return null;
  }

  const reason = BROAD_SCOPE_REASONS[classifyHostPath(source)];

  return reason === undefined ? null : { reason, source };
};

const containerMounts = ({ volumes }: ComposeMapping): VolumeMount[] =>
  isComposeSequence(volumes)
    ? volumes.flatMap((volume) => volumeMount(volume) ?? [])
    : [];

// The top-level volumes that some container mounts and that bind a broad
// host path, by name.
const broadVolumes = (
  composeContent: ComposeValue
): Map<string, BroadMount> => {
  const volumes = composeField(composeContent, "volumes");
  const broad = new Map<string, BroadMount>();

  const mounts = startedContainers(composeContent).flatMap(({ config }) =>
    containerMounts(config)
  );

  for (const mount of mounts) {
    const name = mountedVolumeName(mount);

    if (name === undefined) {
      continue;
    }

    const bind = volumeBindMount(composeField(volumes, name));

    const found =
      bind &&
      broadBindMount({ ...bind, readOnly: bind.readOnly || mount.readOnly });

    if (found) {
      broad.set(name, found);
    }
  }

  return broad;
};

interface BroadFile {
  broad: BroadMount;
  owner: string;
  path: readonly string[];
}

// The configs and secrets whose file is a broad host directory, each once.
// no-docker-socket-mount reports the directory of the Docker socket.
const broadFiles = (composeContent: ComposeValue): BroadFile[] => {
  const files = new Map<string, BroadFile>();

  for (const { mount, owner, path } of composeFileMounts(composeContent)) {
    const key = path.join("\n");

    const broad =
      files.has(key) || dockerSocketMount(mount) !== undefined
        ? null
        : broadBindMount(mount);

    if (broad && isBroadDirectoryOrSocket(broad.source)) {
      files.set(key, { broad, owner, path });
    }
  }

  return [...files.values()];
};

// The host path of a writable bind mount outside the project, or null.
const writableHostPath = (mount: VolumeMount): string | null => {
  if (mount.readOnly || dockerSocketMount(mount) !== undefined) {
    return null;
  }

  const source = bindMountSource(mount);

  return source === undefined || classifyHostPath(source) === "project"
    ? null
    : source;
};

export const noBroadBindMount: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    const diagnostics: Diagnostic[] = [];

    for (const { config, path, subject } of startedContainers(composeContent)) {
      const { volumes } = config;

      if (!isComposeSequence(volumes)) {
        continue;
      }

      for (const [index, volume] of volumes.entries()) {
        const mount = volumeMount(volume);

        // no-docker-socket-mount reports a service's mount of the socket
        // directory, but not a top-level volume that binds it.
        if (!mount || dockerSocketMount(mount) === "directory") {
          continue;
        }

        const broad = broadBindMount(mount);

        if (broad) {
          diagnostics.push(
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              `${subject} bind-mounts ${quoteText(broad.source)}, ${broad.reason}. Everything under it is readable by the container${mountPlace(mount)}, and a writable mount is the foothold for VM-escape bugs.`,
              this.help,
              context?.locate?.([...path, "volumes", index])
            )
          );
        }
      }
    }

    for (const [name, { reason, source }] of broadVolumes(composeContent)) {
      diagnostics.push(
        createDiagnostic(
          file,
          this.key,
          this.defaultSeverity,
          `Volume ${quoteText(name)} bind-mounts ${quoteText(source)}, ${reason}. Everything under it is readable by each container that mounts the volume, and a writable mount is the foothold for VM-escape bugs.`,
          this.help,
          context?.locate?.(["volumes", name, "driver_opts", "device"])
        )
      );
    }

    for (const { broad, owner, path } of broadFiles(composeContent)) {
      diagnostics.push(
        createDiagnostic(
          file,
          this.key,
          this.defaultSeverity,
          `${owner} bind-mounts ${quoteText(broad.source)}, ${broad.reason}. Each container that uses it can read everything under it.`,
          this.help,
          context?.locate?.(path)
        )
      );
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "Mount the narrowest directory the service actually reads (`./data`, not `~` or `/`), and add `:ro` unless the service must write to it. For a named volume, narrow its `driver_opts.device`. For a config or a secret, set `file` to the one file it stands for. Host paths the service only needs at build time belong in the image instead.",
  key: "docker-doctor/no-broad-bind-mount",
  message: "Do not bind-mount broad host directories into services",
};

export const preferReadOnlyBindMount: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    const diagnostics: Diagnostic[] = [];

    for (const { config, path, subject } of startedContainers(composeContent)) {
      const { volumes } = config;

      if (!isComposeSequence(volumes)) {
        continue;
      }

      for (const [index, volume] of volumes.entries()) {
        const mount = volumeMount(volume);

        if (!mount) {
          continue;
        }

        const source = writableHostPath(mount);

        if (source !== null) {
          diagnostics.push(
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              `${subject} bind-mounts host path ${quoteResolved(mount.source ?? "", source)} read-write${mountPlace(mount)}. A writable host mount lets the container change files outside the project, and is the foothold for VM-escape bugs.`,
              this.help,
              context?.locate?.([...path, "volumes", index])
            )
          );
        }
      }
    }

    return diagnostics;
  },
  defaultSeverity: "info",
  help: "Append `:ro` to the short syntax, or set `read_only: true` in the long syntax, unless the service must write to the host path.",
  key: "docker-doctor/prefer-read-only-bind-mount",
  message: "Bind mounts outside the project should be read-only",
};

// YAML reads an unquoted `123456` as a number, and it is still a literal
// value in the file. Booleans are left out: `AUTH_ENABLED: true` matches the
// `auth` key pattern but holds no secret.
const literalValue = (value: ComposeValue | undefined): string | undefined => {
  if (isComposeString(value)) {
    return value;
  }

  if (isComposeNumber(value)) {
    return String(value);
  }

  return undefined;
};

const isSecretAssignment = (key: string, value: string): boolean =>
  findSecretsInValue(key, readComposeValue(value)).length > 0;

// The key of a "KEY=value" list entry whose value is a literal secret, or
// null. A bare "KEY" passes the host value through and holds no literal.
const listEntrySecretKey = (entry: ComposeValue): string | null => {
  if (!isComposeString(entry)) {
    return null;
  }

  const eqIndex = entry.indexOf("=");

  if (eqIndex <= 0) {
    return null;
  }

  const key = entry.slice(0, eqIndex);
  const value = entry.slice(eqIndex + 1);

  return isSecretAssignment(key, value) ? key : null;
};

const isMappingSecret = (
  key: string,
  value: ComposeValue | undefined
): boolean => {
  const literal = literalValue(value);

  return literal !== undefined && isSecretAssignment(key, literal);
};

interface SecretEntry {
  key: string;
  position: string | number;
}

// The entries of an `environment` or `build.args` block that hold a literal
// secret, in list or mapping form.
const secretEntries = (block: ComposeValue | undefined): SecretEntry[] => {
  const entries: SecretEntry[] = [];

  if (isComposeSequence(block)) {
    for (const [index, entry] of block.entries()) {
      const key = listEntrySecretKey(entry);

      if (key !== null) {
        entries.push({ key, position: index });
      }
    }
  } else if (isComposeMapping(block)) {
    for (const [key, value] of Object.entries(block)) {
      if (isMappingSecret(key, value)) {
        entries.push({ key, position: key });
      }
    }
  }

  return entries;
};

const BUILD_ARG_SECRET_HELP =
  "Pass the value as a Compose `secrets:` entry and read it in the Dockerfile with `RUN --mount=type=secret`.";

export const noPlaintextSecrets: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    const diagnostics: Diagnostic[] = [];

    for (const { config, label, path } of [
      ...composeContainers(composeContent),
      ...composeHooks(composeContent),
    ]) {
      const { build, environment } = config;
      const buildArgs = isComposeMapping(build) ? build.args : undefined;

      for (const { key, position } of secretEntries(environment)) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `Potential secret in service ${label} environment: ${quoteText(key)}. A literal value here lives in version control in plain text.`,
            this.help,
            context?.locate?.([...path, "environment", position])
          )
        );
      }

      for (const { key, position } of secretEntries(buildArgs)) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `Potential secret in service ${label} build args: ${quoteText(key)}. A build arg stays in the image history, so anyone who can pull the image can read it.`,
            BUILD_ARG_SECRET_HELP,
            context?.locate?.([...path, "build", "args", position])
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  // oxlint-disable-next-line no-template-curly-in-string -- Compose interpolation syntax, shown literally
  help: "Move the value to an `env_file` kept out of version control, interpolate it from the host environment (`${VAR}`), or use Compose `secrets:`.",
  key: "docker-doctor/no-plaintext-secrets",
  message: "Avoid literal secret values in Compose environment",
};

export const composeSecurityRules = [
  noPrivilegedService,
  noHostNamespaces,
  noWeakenedConfinement,
  noDockerSocketMount,
  noWeakenedMcpGateway,
  noBroadBindMount,
  preferReadOnlyBindMount,
  noPlaintextSecrets,
];
