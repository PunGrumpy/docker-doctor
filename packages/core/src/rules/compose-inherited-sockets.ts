import { isComposeSequence, isComposeString } from "../parsers/compose-value";
import type { ComposeMapping, ComposeValue } from "../types/index";
import { composeFileMounts } from "./compose-file-mounts";
import type { VolumeMount } from "./compose-mounts";
import {
  dockerSocketMount,
  resolvedComposeString,
  volumeMount,
} from "./compose-mounts";
import type { ComposeUnit } from "./compose-services";
import { composeContainers, composeServices } from "./compose-services";
import { isSocketProxy, socketProxyRisk } from "./compose-socket-proxy";

/** A proxy that may hold the raw socket, as it only passes reads on. */
export const isReadOnlyProxy = (config: ComposeMapping): boolean =>
  isSocketProxy(config) && socketProxyRisk(config) === undefined;

/** A container that gets the raw socket which only a proxy may hold. */
export interface InheritedSocket {
  path: readonly (string | number)[];
  /** The service whose mounts it takes, for `volumes_from`. */
  source?: string;
  /** How a message that starts with the container names it. */
  subject: string;
}

const isSocketMount = (mount: VolumeMount): boolean => {
  const kind = dockerSocketMount(mount);

  return kind === "socket" || kind === "engine";
};

const mountsSocket = ({ volumes }: ComposeMapping): boolean =>
  isComposeSequence(volumes) &&
  volumes.some((volume) => {
    const mount = volumeMount(volume);

    return mount !== undefined && isSocketMount(mount);
  });

const isStep = ({ path }: ComposeUnit): boolean => path.length > 2;

const isService = (unit: ComposeUnit): boolean =>
  unit.path[0] === "services" && !isStep(unit);

const serviceName = ({ path }: ComposeUnit): string => String(path[1]);

// The read-only proxies that hold the socket. The socket rule reports every
// other container that mounts it.
const socketProxies = (composeContent: ComposeValue): Set<string> => {
  const withFile = new Set(
    composeFileMounts(composeContent).flatMap(({ mount, unit }) =>
      isService(unit) && isSocketMount(mount) ? [serviceName(unit)] : []
    )
  );

  return new Set(
    composeServices(composeContent).flatMap(([name, config]) =>
      isReadOnlyProxy(config) && (mountsSocket(config) || withFile.has(name))
        ? [name]
        : []
    )
  );
};

const CONTAINER_PREFIX = "container:";

// The service that each `volumes_from` entry names: `service[:mode]`, or
// `container:name[:mode]` with the `container_name` of a service.
const volumeSources = (
  { volumes_from: entries }: ComposeMapping,
  byContainerName: ReadonlyMap<string, string>
): (string | undefined)[] =>
  isComposeSequence(entries)
    ? entries.map((entry) => {
        const text = resolvedComposeString(entry);

        if (text?.startsWith(CONTAINER_PREFIX) === true) {
          const [, container = ""] = text.split(":", 2);

          return byContainerName.get(container);
        }

        return text?.split(":", 1)[0];
      })
    : [];

/** The services by the `container_name` they set. */
export const servicesByContainerName = (
  services: readonly [string, ComposeMapping][]
): Map<string, string> =>
  new Map(
    services.flatMap(([name, { container_name: container }]) => {
      const text = resolvedComposeString(container);

      return text === undefined ? [] : [[text, name] as const];
    })
  );

// `holders` and every service that takes their mounts, directly or through
// another service. Each service is visited once.
const withTakers = (
  holders: ReadonlySet<string>,
  sourcesOf: ReadonlyMap<string, readonly (string | undefined)[]>
): Set<string> => {
  const takers = new Map<string, string[]>();

  for (const [name, sources] of sourcesOf) {
    for (const source of sources) {
      if (source !== undefined) {
        const known = takers.get(source) ?? [];
        known.push(name);
        takers.set(source, known);
      }
    }
  }

  const reached = new Set(holders);

  // A set hands out the names that the loop adds to it.
  for (const name of reached) {
    for (const taker of takers.get(name) ?? []) {
      reached.add(taker);
    }
  }

  return reached;
};

/**
 * The containers that take the raw Docker socket from a read-only socket
 * proxy: a service with `volumes_from` gets every mount of the other
 * (docker/compose `pkg/compose/create.go`), and so does each `pre_start` step
 * of the proxy itself (`pkg/compose/pre_start.go`).
 */
export const inheritedSockets = (
  composeContent: ComposeValue
): InheritedSocket[] => {
  const proxies = socketProxies(composeContent);

  if (proxies.size === 0) {
    return [];
  }

  const services = composeServices(composeContent);
  const byContainerName = servicesByContainerName(services);

  const holders = withTakers(
    proxies,
    new Map(
      services.map(([name, config]) => [
        name,
        volumeSources(config, byContainerName),
      ])
    )
  );

  return composeContainers(composeContent).flatMap(
    (unit): InheritedSocket[] => {
      const { config, path, subject } = unit;

      if (isReadOnlyProxy(config)) {
        return [];
      }

      const sources = volumeSources(config, byContainerName);

      const index = sources.findIndex(
        (source) => source !== undefined && holders.has(source)
      );

      if (index !== -1) {
        return [
          {
            path: [...path, "volumes_from", index],
            source: sources[index],
            subject,
          },
        ];
      }

      // A step with no image runs the image of the proxy.
      return isStep(unit) &&
        proxies.has(serviceName(unit)) &&
        isComposeString(config.image)
        ? [{ path, subject }]
        : [];
    }
  );
};
