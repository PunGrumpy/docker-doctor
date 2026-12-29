import {
  additionalContexts,
  contextImage,
  settledText,
} from "../parsers/compose-build";
import {
  composeField,
  isComposeMapping,
  isComposeNumber,
  isComposeSequence,
  isComposeString,
} from "../parsers/compose-value";
import {
  isScratch,
  mutableRefIssue,
  parseImageRef,
  resolvesToNoReference,
} from "../parsers/image-ref";
import type {
  ComposeMapping,
  ComposeRule,
  ComposeValue,
  Diagnostic,
} from "../types/index";
import {
  applyFoldsAndDefaults,
  isComposeTrue,
  volumeMount,
} from "./compose-mounts";
import type { ComposeUnit } from "./compose-services";
import {
  composeContainers,
  composeServices,
  isProviderService,
  startedContainers,
} from "./compose-services";
import { createDiagnostic } from "./create-diagnostic";
import { quoteResolved, quoteText, showText } from "./quote-text";

export const noVersionKey: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    if (isComposeMapping(composeContent) && "version" in composeContent) {
      return [
        createDiagnostic(
          file,
          this.key,
          this.defaultSeverity,
          "The 'version' property is deprecated. Remove it to use standard Compose spec behavior.",
          this.help,
          context?.locate?.(["version"])
        ),
      ];
    }

    return [];
  },
  defaultSeverity: "warning",
  help: "The `version` key is obsolete in the Compose specification. Omitting it defaults to the latest specification.",
  key: "docker-doctor/no-version-key",
  message: "Remove the `version` key from the Compose file",
};

// The number in front of a unit, as in `512m`.
const AMOUNT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)/u;

// Compose drops a limit of zero from the project, and the Engine applies one
// only above zero (moby `daemon/daemon_unix.go`, `getMemoryResources` and
// `getCPUResources`), so `mem_limit: "0"` and `cpu_quota: -1` limit nothing. A
// variable with no default is set where the project runs, so it counts.
const setsLimit = (value: ComposeValue | undefined): boolean => {
  if (isComposeNumber(value)) {
    return value > 0;
  }

  if (!isComposeString(value)) {
    return Boolean(value);
  }

  const resolved = applyFoldsAndDefaults(value).trim();
  const amount = AMOUNT.exec(resolved)?.[0];

  return amount === undefined ? value.trim() !== "" : Number(amount) > 0;
};

export const requireResourceLimits: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    const diagnostics: Diagnostic[] = [];

    for (const [name, config] of composeServices(composeContent)) {
      if (isProviderService(config)) {
        continue;
      }

      const limits = composeField(
        composeField(config.deploy, "resources"),
        "limits"
      );

      const hasDeployLimits = [
        composeField(limits, "cpus"),
        composeField(limits, "memory"),
      ].some(setsLimit);

      // Pre-`deploy` spelling of the same limits, still in the spec.
      const hasServiceLevelLimits = [
        config.mem_limit,
        config.cpus,
        config.cpu_quota,
      ].some(setsLimit);

      if (!(hasDeployLimits || hasServiceLevelLimits)) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `Service ${quoteText(name)} does not have CPU or memory limits defined. A resource leak in this service could crash the host.`,
            this.help,
            context?.locate?.(["services", name])
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "Add resource limits (e.g. `deploy.resources.limits`) to prevent a single service from starving host resources in production.",
  key: "docker-doctor/require-resource-limits",
  message: "Define resource limits for services",
};

// Every container of a project by the path of its service, job or step.
const containersByPath = (project: ComposeValue): Map<string, ComposeMapping> =>
  new Map(
    composeContainers(project).map(({ config, path }) => [
      path.join("/"),
      config,
    ])
  );

// The services some service waits on to finish (`condition:
// service_completed_successfully`). They are one-shot jobs, and a restart
// policy such as `restart: always` would run them again forever.
const oneShotServices = (project: ComposeValue): Set<string> => {
  const oneShot = new Set<string>();

  for (const { config } of composeContainers(project)) {
    const { depends_on: dependsOn } = config;

    if (!isComposeMapping(dependsOn)) {
      continue;
    }

    for (const [dependency, spec] of Object.entries(dependsOn)) {
      if (
        composeField(spec, "condition") === "service_completed_successfully"
      ) {
        oneShot.add(dependency);
      }
    }
  }

  return oneShot;
};

// Swarm runs these to completion instead of keeping their tasks up.
const JOB_MODES: ReadonlySet<ComposeValue | undefined> = new Set([
  "global-job",
  "replicated-job",
]);

/** Tells the services of a project that run once and end. */
export const oneShotTest = (
  project: ComposeValue
): ((name: string, config: ComposeMapping) => boolean) => {
  const oneShot = oneShotServices(project);

  return (name, config) =>
    oneShot.has(name) || JOB_MODES.has(composeField(config.deploy, "mode"));
};

// Compose applies no policy when `restart` is empty or defaults to nothing.
// A variable with no default is set where the project runs, so it counts.
const setsRestart = (value: ComposeValue | undefined): boolean =>
  value !== undefined &&
  value !== null &&
  (!isComposeString(value) || applyFoldsAndDefaults(value).trim() !== "");

export const requireRestartPolicy: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    const diagnostics: Diagnostic[] = [];
    const isOneShot = oneShotTest(context?.project ?? composeContent);

    for (const [name, config] of composeServices(composeContent)) {
      if (isOneShot(name, config) || isProviderService(config)) {
        continue;
      }

      const hasRestart = setsRestart(config.restart);

      const hasDeployRestart =
        composeField(config.deploy, "restart_policy") !== undefined;

      if (!hasRestart && !hasDeployRestart) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `Service ${quoteText(name)} has no restart policy configured. It will not restart if it crashes or if the host reboots.`,
            this.help,
            context?.locate?.(["services", name])
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "Define `restart: always` or `restart: unless-stopped` (or `deploy.restart_policy`) so services restart on crashes or host reboot. A one-shot job that another service waits on with `condition: service_completed_successfully`, or a Swarm job (`deploy.mode: replicated-job` or `global-job`), is exempt.",
  key: "docker-doctor/require-restart-policy",
  message: "Set restart policy for services",
};

// Compose does not wait on a provider service, so a `condition:` on it
// would change nothing. A name that is not declared counts as ordinary.
const namesOrdinaryService = (
  dependsOn: readonly ComposeValue[],
  services: ReadonlyMap<string, ComposeMapping>
): boolean =>
  dependsOn.some((dependency) => {
    const config = isComposeString(dependency)
      ? services.get(dependency)
      : undefined;

    return config === undefined || !isProviderService(config);
  });

/**
 * What the healthcheck of a service does. `runs` is a command, `blank` a test with
 * no command in it, and `none` leaves the service to the HEALTHCHECK of its image
 * or turns that off. With `inherited`, the service extends one of a file that is
 * not read, and only that one can set a test.
 */
type HealthcheckState = "blank" | "inherited" | "none" | "runs";

const isBlank = (word: ComposeValue | undefined): boolean =>
  settledText(word)?.trim() === "";

const readTest = (test: readonly ComposeValue[]): HealthcheckState => {
  const [kind, ...command] = test;

  // Compose leaves an empty list out.
  if (kind === undefined || settledText(kind) === "NONE") {
    return "none";
  }

  return command.every(isBlank) ? "blank" : "runs";
};

/**
 * Reads the healthcheck of a service whose `extends` and overrides are merged,
 * with each variable at its default. A variable with no default is set where the
 * project runs, so it counts as a command.
 */
export const readHealthcheck = (config: ComposeValue): HealthcheckState => {
  const healthcheck = composeField(config, "healthcheck");
  const test = composeField(healthcheck, "test") ?? null;

  if (isComposeTrue(composeField(healthcheck, "disable"))) {
    return "none";
  }

  if (test === null) {
    return composeField(config, "extends") === undefined ? "none" : "inherited";
  }

  // A string is one shell command.
  return readTest(isComposeSequence(test) ? test : ["CMD-SHELL", test]);
};

// `docker compose up` stops with "container <name> has no healthcheck
// configured" when `service_healthy` waits on such a dependency.
const dependenciesWithoutHealthcheck = (
  dependsOn: readonly ComposeValue[],
  services: ReadonlyMap<string, ComposeMapping>
): string[] =>
  dependsOn.filter((dependency): dependency is string => {
    const config = isComposeString(dependency)
      ? services.get(dependency)
      : undefined;

    return (
      config !== undefined &&
      !isProviderService(config) &&
      readHealthcheck(config) === "none"
    );
  });

const withoutHealthcheckHelp = (dependencies: readonly string[]): string =>
  `No \`healthcheck\` is set on \`${dependencies.map(showText).join("`, `")}\`. Unless the image sets a \`HEALTHCHECK\`, \`condition: service_healthy\` stops \`docker compose up\` with an error. Add a \`healthcheck\` first, then use \`condition: service_healthy\`. A one-shot job that exits fits \`condition: service_completed_successfully\`, and \`condition: service_started\` waits only for the container to start, as the list does now.`;

// The entries that wait for a start only. Compose turns the list into a mapping
// to merge it with the one of the other file, which can give an entry a
// condition.
const withoutCondition = (
  dependsOn: readonly ComposeValue[],
  merged: ComposeValue | undefined
): readonly ComposeValue[] =>
  isComposeMapping(merged)
    ? dependsOn.filter((dependency) => {
        const condition = isComposeString(dependency)
          ? composeField(merged[dependency], "condition")
          : undefined;

        return condition === undefined || condition === "service_started";
      })
    : dependsOn;

export const useDependsOnCondition: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    const project = context?.project ?? composeContent;
    const services = new Map(composeServices(project));
    const merged = containersByPath(project);
    const diagnostics: Diagnostic[] = [];

    for (const { config, path, subject } of composeContainers(composeContent)) {
      if (!isComposeSequence(config.depends_on)) {
        continue;
      }

      const dependsOn = withoutCondition(
        config.depends_on,
        merged.get(path.join("/"))?.depends_on
      );

      if (namesOrdinaryService(dependsOn, services)) {
        const missing = dependenciesWithoutHealthcheck(dependsOn, services);

        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `${subject} uses shorthand depends_on list. This only checks if containers are started, not if they are ready/healthy.`,
            missing.length > 0 ? withoutHealthcheckHelp(missing) : this.help,
            context?.locate?.([...path, "depends_on"]) ??
              context?.locate?.(path)
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "info",
  help: "Instead of a simple service list, use `depends_on: { dependency: { condition: service_healthy } }` to ensure dependencies are fully ready before starting. The dependency needs a `healthcheck` for that condition.",
  key: "docker-doctor/use-depends-on-condition",
  message: "Use long-form depends_on with healthcheck conditions",
};

// `myapp` and `myapp:latest` name the same image.
const imageKey = (resolved: string): string =>
  resolved.replace(/:latest$/u, "");

// The policies that go to the registry even when the image is on the host.
// The docs leave out `refresh`, which the Compose schema accepts.
const REPULLING_POLICY = /^(?:always|daily|weekly|refresh|every_)/u;

const pullPolicy = ({ pull_policy: policy }: ComposeMapping): string =>
  isComposeString(policy) ? applyFoldsAndDefaults(policy) : "";

// A service that pulls over its own image may run the registry's build of it.
const builtImages = (project: ComposeValue): Set<string> => {
  const built = new Set<string>();

  for (const { config } of composeContainers(project)) {
    if (
      config.build !== undefined &&
      config.build !== null &&
      isComposeString(config.image) &&
      !REPULLING_POLICY.test(pullPolicy(config))
    ) {
      built.add(imageKey(applyFoldsAndDefaults(config.image)));
    }
  }

  return built;
};

/** Tells the images that a service of the project builds. */
export const builtImageTest = (
  project: ComposeValue
): ((image: string) => boolean) => {
  const built = builtImages(project);

  return (image) => built.has(imageKey(image));
};

const runsLocalImage = (
  config: ComposeMapping,
  resolvedImage: string,
  built: ReadonlySet<string>
): boolean => {
  const policy = pullPolicy(config);

  return (
    policy === "never" ||
    (built.has(imageKey(resolvedImage)) && !REPULLING_POLICY.test(policy))
  );
};

// An image that a container needs, and how a message names what needs it.
interface PulledImage {
  path: (string | number)[];
  /** With each variable at its default. */
  resolved: string;
  subject: string;
  written: string;
}

// With `build:` present, `image` only names the locally built artifact, so
// there is nothing to pin.
const ownImage = ({ config, path, subject }: ComposeUnit): PulledImage[] =>
  isComposeString(config.image) && !("build" in config)
    ? [
        {
          path: [...path, "image"],
          resolved: applyFoldsAndDefaults(config.image),
          subject,
          written: config.image,
        },
      ]
    : [];

// `additional_contexts` can put an image in the place of a base image or of a
// `COPY --from`, whatever tag the Dockerfile writes.
const contextImages = ({ config, path, subject }: ComposeUnit): PulledImage[] =>
  [...additionalContexts(config.build)].flatMap(([name, value]) => {
    const written = isComposeString(value) ? value : "";
    const image = contextImage(applyFoldsAndDefaults(written));

    return image !== undefined && !isScratch(image)
      ? [
          {
            path: [...path, "build", "additional_contexts", name],
            resolved: image,
            subject: `${subject} build context ${quoteText(name)}`,
            written: contextImage(written) ?? image,
          },
        ]
      : [];
  });

// The source of a volume with `type: image` is an image, or the name of a
// service, which stands for the image of that service.
const volumeImages = (
  { config, path, subject }: ComposeUnit,
  { image }: ComposeMapping,
  services: ReadonlySet<string>
): PulledImage[] =>
  (isComposeSequence(config.volumes) ? config.volumes : []).flatMap(
    (volume, index) => {
      const mount = volumeMount(volume);
      const written = mount?.type === "image" ? mount.source : undefined;
      const resolved = applyFoldsAndDefaults(written ?? "");

      return written === undefined ||
        services.has(resolved) ||
        image === written
        ? []
        : [
            {
              path: [...path, "volumes", index, "source"],
              resolved,
              subject: `${subject} volume`,
              written,
            },
          ];
    }
  );

const describePinIssue = (
  { resolved, subject, written }: Omit<PulledImage, "path">,
  issue: NonNullable<ReturnType<typeof mutableRefIssue>>
): string => {
  const problem =
    issue === "untagged"
      ? "does not specify a tag"
      : "uses the mutable 'latest' tag";

  const detail =
    resolved === written
      ? `${subject} image ${quoteText(written)} ${problem}.`
      : `${subject} image ${quoteText(written)} resolves to ${quoteResolved(written, resolved)} by default, which ${problem}.`;

  return `${detail} Every pull may fetch a different image.`;
};

export const pinServiceImage: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    const project = context?.project ?? composeContent;
    const built = builtImages(project);
    const merged = containersByPath(project);
    const services = new Set(composeServices(project).map(([name]) => name));

    // Services can share a volume or a build through an alias or `extends`.
    const reported = new Set<string>();

    const report = (
      { path, resolved, subject, written }: PulledImage,
      policyHolder: ComposeMapping
    ): Diagnostic[] => {
      const ref = parseImageRef(resolved);

      const issue =
        resolvesToNoReference(written, resolved) ||
        ref.isVariable ||
        runsLocalImage(policyHolder, resolved, built)
          ? undefined
          : mutableRefIssue(ref);

      return issue === undefined
        ? []
        : [
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              describePinIssue({ resolved, subject, written }, issue),
              this.help,
              context?.locate?.(path)
            ),
          ];
    };

    const reportOnce = (
      image: PulledImage,
      policyHolder: ComposeMapping
    ): Diagnostic[] =>
      report(image, policyHolder).filter(({ line }) => {
        const place = `${line} ${image.written}`;
        const isFirst = line === undefined || !reported.has(place);

        reported.add(place);

        return isFirst;
      });

    return startedContainers(composeContent).flatMap((unit) => {
      const { config, path } = unit;
      const [root, name, ...step] = path;
      const service = merged.get(`${root}/${name}`) ?? config;

      // A step takes the policy of its service unless it sets one. The other
      // file of a pair can set the one of the service.
      const policyHolder =
        step.length > 0 && isComposeString(config.pull_policy)
          ? config
          : service;

      return [
        ...ownImage(unit).flatMap((image) => report(image, policyHolder)),
        ...volumeImages(unit, service, services).flatMap((image) =>
          reportOnce(image, service)
        ),
        // No policy of a service reaches the pull of its build.
        ...contextImages(unit).flatMap((image) => reportOnce(image, {})),
      ];
    });
  },
  defaultSeverity: "warning",
  help: "Pin the image to a specific tag or digest (e.g. `nginx:1.27-alpine`) so deploys are reproducible and a rollback actually rolls back.",
  key: "docker-doctor/pin-service-image",
  message: "Pin service images to a specific tag or digest",
};

export const composeRules = [
  noVersionKey,
  requireResourceLimits,
  requireRestartPolicy,
  useDependsOnCondition,
  pinServiceImage,
];
