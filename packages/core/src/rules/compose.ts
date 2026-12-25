import {
  composeField,
  isComposeMapping,
  isComposeNumber,
  isComposeSequence,
  isComposeString,
} from "../parsers/compose-value";
import {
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
import { applyFoldsAndDefaults, isComposeTrue } from "./compose-mounts";
import {
  composeContainers,
  composeServices,
  isProviderService,
  startedContainers,
} from "./compose-services";
import { createDiagnostic } from "./create-diagnostic";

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
            `Service '${name}' does not have CPU or memory limits defined. A resource leak in this service could crash the host.`,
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
    const oneShot = oneShotServices(context?.project ?? composeContent);

    for (const [name, config] of composeServices(composeContent)) {
      if (
        oneShot.has(name) ||
        isProviderService(config) ||
        JOB_MODES.has(composeField(config.deploy, "mode"))
      ) {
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
            `Service '${name}' has no restart policy configured. It will not restart if it crashes or if the host reboots.`,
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

// The service sets no healthcheck, or turns the image's HEALTHCHECK off with
// `disable: true` or `test: ["NONE"]`. A service that `extends` another may
// inherit one, so it is left out.
const definesNoHealthcheck = (config: ComposeValue): boolean => {
  if (composeField(config, "extends") !== undefined) {
    return false;
  }

  const healthcheck = composeField(config, "healthcheck");

  if (!isComposeMapping(healthcheck)) {
    return true;
  }

  const { test } = healthcheck;

  return (
    isComposeTrue(healthcheck.disable) ||
    (isComposeSequence(test) && test[0] === "NONE")
  );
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
      definesNoHealthcheck(config)
    );
  });

const withoutHealthcheckHelp = (dependencies: readonly string[]): string =>
  `No \`healthcheck\` is set on \`${dependencies.join("`, `")}\`. Unless the image sets a \`HEALTHCHECK\`, \`condition: service_healthy\` stops \`docker compose up\` with an error. Add a \`healthcheck\` first, then use \`condition: service_healthy\`. A one-shot job that exits fits \`condition: service_completed_successfully\`, and \`condition: service_started\` waits only for the container to start, as the list does now.`;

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

export const pinServiceImage: ComposeRule = {
  category: "Compose",
  check(composeContent, file, context) {
    const diagnostics: Diagnostic[] = [];
    const project = context?.project ?? composeContent;
    const built = builtImages(project);
    const merged = containersByPath(project);

    for (const { config, path, subject } of startedContainers(composeContent)) {
      const { image } = config;

      // With `build:` present, `image` only names the locally built
      // artifact — there is nothing to pin.
      if (!isComposeString(image) || "build" in config) {
        continue;
      }

      const [root, name, ...step] = path;

      // A step takes the service's policy unless it sets one. The other file
      // of a pair can set the service's.
      const policyHolder =
        step.length > 0 && isComposeString(config.pull_policy)
          ? config
          : (merged.get(`${root}/${name}`) ?? config);

      const resolved = applyFoldsAndDefaults(image);
      const ref = parseImageRef(resolved);

      const issue =
        resolvesToNoReference(image, resolved) ||
        ref.isVariable ||
        runsLocalImage(policyHolder, resolved, built)
          ? undefined
          : mutableRefIssue(ref);

      if (issue !== undefined) {
        const problem =
          issue === "untagged"
            ? "does not specify a tag"
            : "uses the mutable 'latest' tag";

        const detail =
          resolved === image
            ? `${subject} image '${image}' ${problem}.`
            : `${subject} image '${image}' resolves to '${resolved}' by default, which ${problem}.`;

        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `${detail} Every pull may fetch a different image.`,
            this.help,
            context?.locate?.([...path, "image"])
          )
        );
      }
    }

    return diagnostics;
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
