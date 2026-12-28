import { fillSplitDefaults } from "../parsers/compose-host-variables";
import {
  composeField,
  isComposeMapping,
  isComposeNumber,
  isComposeSequence,
  isComposeString,
} from "../parsers/compose-value";
import {
  scanWords,
  splitShellCommands,
  splitShellWords,
} from "../parsers/shell-words";
import type {
  ComposeMapping,
  ComposeRule,
  ComposeValue,
  Diagnostic,
} from "../types/index";
import { fileGrants } from "./compose-file-mounts";
import type { ComposeImage } from "./compose-images";
import { parseComposeImage } from "./compose-images";
import {
  applyFoldsAndDefaults,
  applyNestedDefaults,
  resolvedComposeString,
  volumeMount,
} from "./compose-mounts";
import {
  composeServices,
  isProviderService,
  servicesByContainerName,
} from "./compose-services";
import { createDiagnostic } from "./create-diagnostic";
import { quoteText } from "./quote-text";

// Every spelling of the unspecified address: nothing, `0.0.0.0`, `::`, `::0`
// and the IPv4-mapped `::ffff:0.0.0.0`.
const WILDCARD_ADDRESS = /^(?:::ffff:)?[0.:]*$/iu;

// Qdrant asks every client for a key once it has either one.
const QDRANT_API_KEYS = [
  "QDRANT__SERVICE__API_KEY",
  "QDRANT__SERVICE__READ_ONLY_API_KEY",
];

const QDRANT_CONFIG_DIR = "/qdrant/config";
const MCP_GATEWAY_NO_AUTH_FLAG = "--allow-unauthenticated";
const MCP_GATEWAY_REPOSITORY = "docker/mcp-gateway";
const OPEN_WEBUI_AUTH = "WEBUI_AUTH";
const BRACKETED_ADDRESS = /^\[(?<inner>.*)\]$/u;

// Colons inside `${VAR:-default}` and `[::1]` belong to the part they sit in.
const splitOnTopLevelColons = (spec: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let current = "";

  for (const char of spec) {
    if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth = Math.max(0, depth - 1);
    }

    if (char === ":" && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }

  parts.push(current);

  return parts;
};

// An address that still depends on a variable is unknown, and an unknown
// address is not reported.
const bindsAllInterfaces = (address: string): boolean => {
  const resolved = applyFoldsAndDefaults(address.trim());

  if (resolved.includes("$")) {
    return false;
  }

  return WILDCARD_ADDRESS.test(resolved.replace(BRACKETED_ADDRESS, "$1"));
};

// The host and container ports are the last two parts. Docker reads every
// part before them as the host IP, so an unbracketed `::1` is still loopback.
const PORT_PART_COUNT = 2;

// The host address an entry of `ports` names, "" when it names none.
const portAddress = (entry: ComposeValue): string | undefined => {
  if (isComposeNumber(entry)) {
    return "";
  }

  if (isComposeString(entry)) {
    return splitOnTopLevelColons(fillSplitDefaults(entry))
      .slice(0, -PORT_PART_COUNT)
      .join(":");
  }

  if (isComposeMapping(entry)) {
    const hostIp = entry.host_ip ?? "";

    return isComposeString(hostIp) ? hostIp : undefined;
  }

  return undefined;
};

export const publishedOnAllInterfaces = (
  entry: ComposeValue,
  defaultAddress = ""
): boolean => {
  const address = portAddress(entry);

  return (
    address !== undefined &&
    bindsAllInterfaces(address === "" ? defaultAddress : address)
  );
};

const HOST_BINDING = "com.docker.network.bridge.host_binding_ipv4";

const networkNames = ({ networks }: ComposeMapping): string[] => {
  if (isComposeMapping(networks)) {
    return Object.keys(networks);
  }

  return isComposeSequence(networks)
    ? networks.filter((name) => isComposeString(name))
    : [];
};

// The address a port without one binds to, "" for every interface. A bridge
// network can set its own, and Docker uses that of one of the networks a
// service is on, so all of them have to name one.
const defaultAddress = (
  config: ComposeMapping,
  project: ComposeValue
): string => {
  const names = networkNames(config);
  const networks = composeField(project, "networks");

  const addresses = (names.length === 0 ? ["default"] : names).map((name) => {
    const options = composeField(composeField(networks, name), "driver_opts");
    const address = composeField(options, HOST_BINDING);

    return isComposeString(address) ? address : "";
  });

  return addresses.find(bindsAllInterfaces) ?? addresses[0] ?? "";
};

/**
 * The literal values a service gives its environment variables, in map or
 * list form. A bare `KEY` or a null value passes the host value through, so
 * it has no literal here. A later list entry replaces an earlier one, as in
 * Compose.
 */
export const environmentVariables = (
  config: ComposeMapping
): Map<string, string> => {
  const variables = new Map<string, string>();
  const { environment } = config;

  if (isComposeMapping(environment)) {
    for (const [key, value] of Object.entries(environment)) {
      if (isComposeString(value) || isComposeNumber(value)) {
        variables.set(key, String(value));
      }
    }
  } else if (isComposeSequence(environment)) {
    for (const entry of environment) {
      const eqIndex = isComposeString(entry) ? entry.indexOf("=") : -1;

      if (isComposeString(entry) && eqIndex > 0) {
        variables.set(entry.slice(0, eqIndex), entry.slice(eqIndex + 1));
      }
    }
  }

  return variables;
};

// Qdrant leaves an empty key out, and `${KEY:-}` is one unless the host sets it.
const isBlank = (value: ComposeValue | undefined): boolean =>
  isComposeString(value) && applyFoldsAndDefaults(value).trim() === "";

// A bare `KEY` or a null value passes the host value through, so it counts as set.
const hasEnvironmentKey = (config: ComposeMapping, key: string): boolean => {
  const { environment } = config;

  if (isComposeMapping(environment)) {
    return environment[key] !== undefined && !isBlank(environment[key]);
  }

  if (!isComposeSequence(environment)) {
    return false;
  }

  return environment.some((entry) => {
    if (!isComposeString(entry)) {
      return false;
    }

    const [name, ...value] = entry.split("=");

    return name === key && (value.length === 0 || !isBlank(value.join("=")));
  });
};

// An `env_file` can set the key, and Compose reads it
// after the file list is resolved, so the rule cannot see what it holds.
const hasEnvFile = (config: ComposeMapping): boolean => {
  const { env_file: envFile } = config;

  if (isComposeString(envFile)) {
    return envFile.trim() !== "";
  }

  return isComposeSequence(envFile) && envFile.length > 0;
};

// Qdrant reads `service.api_key` from the YAML files in its `config`
// directory, which the official image keeps at `/qdrant/config`. A mount, a
// config or a secret there can carry the key.
const mountsQdrantConfig = (config: ComposeMapping): boolean => {
  const { volumes } = config;

  return [
    ...(isComposeSequence(volumes)
      ? volumes.map((volume) => volumeMount(volume)?.target)
      : []),
    ...fileGrants(config).map(({ target }) => target),
  ].some(
    (target) =>
      target === QDRANT_CONFIG_DIR ||
      target?.startsWith(`${QDRANT_CONFIG_DIR}/`) === true
  );
};

/**
 * The arguments of an `entrypoint` or `command`. Compose fills in the
 * variables first, and then splits a string into words and takes the quotes
 * and backslashes away (compose-go `types/command.go`).
 */
export const commandTokens = (command: ComposeValue | undefined): string[] => {
  if (isComposeString(command)) {
    return scanWords(applyNestedDefaults(command), "dockerfile").words;
  }

  return isComposeSequence(command)
    ? command.flatMap((token) =>
        isComposeString(token) ? [applyNestedDefaults(token)] : []
      )
    : [];
};

const SHELL = /^(?:.*\/)?(?:ash|bash|dash|sh|zsh)$/u;
const SHELL_COMMAND_FLAG = /^-[a-z]*c$/u;

/**
 * The words a service passes to the gateway: `entrypoint` followed by
 * `command`. A shell that runs the next argument (`sh -c`) splits that one
 * into words of its own.
 */
export const gatewayArgs = ({
  command,
  entrypoint,
}: {
  command?: ComposeValue;
  entrypoint?: ComposeValue;
}): string[] => {
  const args = [...commandTokens(entrypoint), ...commandTokens(command)];
  const [program = "", ...rest] = args;

  const script = SHELL.test(program)
    ? rest[rest.findIndex((arg) => SHELL_COMMAND_FLAG.test(arg)) + 1]
    : undefined;

  return script === undefined
    ? args
    : splitShellCommands(script).flatMap(splitShellWords);
};

// The values Go's strconv.ParseBool accepts.
const PFLAG_TRUE = new Set(["1", "t", "T", "true", "TRUE", "True"]);
const PFLAG_FALSE = new Set(["0", "f", "F", "false", "FALSE", "False"]);

// The gateway parses its flags with Go's pflag, where the last occurrence
// wins and only `--flag=value` sets a value. `--flag false` leaves the flag
// on and passes `false` as an argument, which `gateway run` rejects. A value
// ParseBool rejects stops the gateway, so it reads as unset.
export const pflagBool = (
  tokens: readonly string[],
  flag: string
): boolean | undefined => {
  const last = tokens.findLast(
    (token) => token === flag || token.startsWith(`${flag}=`)
  );

  if (last === undefined) {
    return undefined;
  }

  if (last === flag) {
    return true;
  }

  const value = last.slice(flag.length + 1);

  if (PFLAG_TRUE.has(value)) {
    return true;
  }

  return PFLAG_FALSE.has(value) ? false : undefined;
};

const allowsUnauthenticated = (config: ComposeMapping): boolean =>
  pflagBool(gatewayArgs(config), MCP_GATEWAY_NO_AUTH_FLAG) === true;

// Open WebUI turns authentication on only when `WEBUI_AUTH` lowercases to
// `true` (backend/open_webui/env.py). A value that still holds a variable is
// unknown.
const openWebuiAuthOff = (config: ComposeMapping): boolean => {
  const { environment } = config;

  if (isComposeMapping(environment) && environment[OPEN_WEBUI_AUTH] === false) {
    return true;
  }

  const value = environmentVariables(config).get(OPEN_WEBUI_AUTH);

  if (value === undefined) {
    return false;
  }

  const resolved = applyFoldsAndDefaults(value);

  return !resolved.includes("$") && resolved.toLowerCase() !== "true";
};

const OLLAMA_HOST = "OLLAMA_HOST";
const SURROUNDING_QUOTES = /^["']|["']$/gu;
const URL_SCHEME = /^[a-z]+:\/\//iu;

const LOOPBACK_LISTENER =
  /^(?:::1|(?:127(?:\.\d+){3}|localhost|\[::1\])(?::\d+)?)\/?$/iu;

// `OLLAMA_HOST` is the address Ollama listens on, with or without a scheme and
// a port (ollama `envconfig/config.go`). On loopback only the containers that
// share its network, or the host on `network_mode: host`, reach it.
const ollamaOnLoopback = (config: ComposeMapping): boolean => {
  const address = environmentVariables(config).get(OLLAMA_HOST) ?? "";

  return LOOPBACK_LISTENER.test(
    applyFoldsAndDefaults(address)
      .trim()
      .replaceAll(SURROUNDING_QUOTES, "")
      .replace(URL_SCHEME, "")
  );
};

interface UnauthenticatedService {
  /** Whether a client needs a login, or none can reach the server. */
  isClosed: (config: ComposeMapping) => boolean;
  product: string;
  repositories: readonly string[];
}

const UNAUTHENTICATED_SERVICES: readonly UnauthenticatedService[] = [
  {
    isClosed: ollamaOnLoopback,
    product: "Ollama",
    repositories: ["ollama/ollama"],
  },
  {
    isClosed: (config) =>
      QDRANT_API_KEYS.some((key) => hasEnvironmentKey(config, key)) ||
      hasEnvFile(config) ||
      mountsQdrantConfig(config),
    product: "Qdrant",
    repositories: ["qdrant/qdrant"],
  },
  {
    isClosed: (config) => !allowsUnauthenticated(config),
    product: "MCP gateway",
    repositories: [MCP_GATEWAY_REPOSITORY],
  },
  {
    isClosed: () => false,
    product: "Docker Model Runner",
    repositories: ["docker/model-runner"],
  },
  {
    isClosed: (config) => !openWebuiAuthOff(config),
    product: "Open WebUI",
    // The project's names on ghcr.io and on Docker Hub.
    repositories: ["open-webui/open-webui", "openwebui/open-webui"],
  },
];

// A service with `build:` uses `image:` only as a tag, and one with a `provider`
// starts no container, so neither names an image that runs.
const runImage = (config: ComposeMapping): ComposeImage | undefined => {
  const { build, image } = config;

  if (
    build !== undefined ||
    isProviderService(config) ||
    !isComposeString(image)
  ) {
    return undefined;
  }

  return parseComposeImage(image);
};

// A private registry keeps a copy under a path of its own, such as
// `registry.example.com/docker-hub/ollama/ollama`.
const isImageOf = (image: ComposeImage, repository: string): boolean =>
  image.repository === repository ||
  (image.registry !== undefined && image.repository.endsWith(`/${repository}`));

export const isMcpGateway = (config: ComposeMapping): boolean => {
  const image = runImage(config);

  return image !== undefined && isImageOf(image, MCP_GATEWAY_REPOSITORY);
};

const exposedProduct = (config: ComposeMapping): string | undefined => {
  const image = runImage(config);

  if (image === undefined) {
    return undefined;
  }

  const row = UNAUTHENTICATED_SERVICES.find(({ repositories }) =>
    repositories.some((repository) => isImageOf(image, repository))
  );

  return row && !row.isClosed(config) ? row.product : undefined;
};

export const isHostNetwork = (config: ComposeMapping): boolean =>
  resolvedComposeString(config.network_mode)?.trim().toLowerCase() === "host";

const exposingPath = (
  config: ComposeMapping,
  project: ComposeValue
): (string | number)[] | undefined => {
  if (isHostNetwork(config)) {
    return ["network_mode"];
  }

  const { ports } = config;

  if (!isComposeSequence(ports)) {
    return undefined;
  }

  const address = defaultAddress(config, project);

  const index = ports.findIndex((entry) =>
    publishedOnAllInterfaces(entry, address)
  );

  return index === -1 ? undefined : ["ports", index];
};

type ServiceLookup = (config: ComposeMapping) => string | undefined;

// The service whose network a service joins: `service:<name>`, or
// `container:<name>` with the `container_name` of a service. The name of a
// container that no service sets is not in the file.
const networkOwners = (
  services: ReadonlyMap<string, ComposeMapping>
): ServiceLookup => {
  const byContainerName = servicesByContainerName(services);

  return (config) => {
    const mode = resolvedComposeString(config.network_mode) ?? "";
    const separator = mode.indexOf(":");
    const name = mode.slice(separator + 1);

    if (mode.startsWith("service:")) {
      return name;
    }

    return mode.startsWith("container:")
      ? byContainerName.get(name)
      : undefined;
  };
};

// With `network_mode: service:<name>` or `container:<name>` it lives in the network
// stack of `<name>`, so the ports that service publishes reach it. A chain
// is followed to its end. A loop or a missing service is invalid Compose and
// has no publisher. Each service is resolved once per check and the walk is
// a loop, so a hostile chain of thousands of services stays linear and does
// not overflow the stack.
const publisherResolver = (
  services: ReadonlyMap<string, ComposeMapping>,
  project: ComposeValue,
  ownerOf: ServiceLookup
): ((name: string) => string | undefined) => {
  const memo = new Map<string, string | undefined>();

  return (name) => {
    const walked = new Set<string>();
    let current: string | undefined = name;
    let publisher: string | undefined;

    while (
      current !== undefined &&
      !memo.has(current) &&
      !walked.has(current)
    ) {
      const config = services.get(current);

      const shared = config === undefined ? undefined : ownerOf(config);

      if (config !== undefined) {
        walked.add(current);
      }

      if (config !== undefined && shared === undefined) {
        publisher =
          exposingPath(config, project) === undefined ? undefined : current;
      }

      current = shared;
    }

    if (current !== undefined && memo.has(current)) {
      publisher = memo.get(current);
    }

    for (const service of walked) {
      memo.set(service, publisher);
    }

    return publisher;
  };
};

interface Exposure {
  message: string;
  path: (string | number)[];
}

const exposure = (
  name: string,
  config: ComposeMapping,
  project: ComposeValue,
  sharedPublisher: ServiceLookup
): Exposure | undefined => {
  const product = exposedProduct(config);

  if (product === undefined) {
    return undefined;
  }

  const noAuth = `${product} has no authentication here. Anyone who can reach this host can use it.`;
  const path = exposingPath(config, project);

  if (path !== undefined) {
    return {
      message: `Service ${quoteText(name)} publishes ${product} on all interfaces, and ${noAuth}`,
      path,
    };
  }

  const publisher = sharedPublisher(config);

  return publisher === undefined
    ? undefined
    : {
        message: `Service ${quoteText(name)} shares the network of service ${quoteText(publisher)}, which publishes ${product} on all interfaces, and ${noAuth}`,
        path: ["network_mode"],
      };
};

export const noExposedUnauthenticatedService: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    const diagnostics: Diagnostic[] = [];

    const project = context?.project ?? composeContent;

    const services = new Map(composeServices(project));
    const ownerOf = networkOwners(services);
    const publisherOf = publisherResolver(services, project, ownerOf);

    const sharedPublisher: ServiceLookup = (config) => {
      const owner = ownerOf(config);

      return owner === undefined ? undefined : publisherOf(owner);
    };

    for (const [name, config] of composeServices(composeContent)) {
      const found = exposure(name, config, project, sharedPublisher);

      if (found !== undefined) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            found.message,
            this.help,
            context?.locate?.(["services", name, ...found.path])
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "Bind the port to loopback (`127.0.0.1:11434:11434`), or drop `ports` and reach the service over an internal network, or put an authenticating proxy in front of it.",
  key: "docker-doctor/no-exposed-unauthenticated-service",
  message: "Do not publish unauthenticated AI services on all interfaces",
};

export const composePortsRules = [noExposedUnauthenticatedService];
