import { stringify } from "yaml";
import type { CreateNodeOptions, DocumentOptions, ToStringOptions } from "yaml";

import type { ComposeMapping, ComposeValue } from "../../src/index";
import {
  isComposeMapping,
  isComposeSequence,
  isComposeString,
} from "../../src/parsers/compose-value";

export const PLAIN: CreateNodeOptions & DocumentOptions & ToStringOptions = {
  aliasDuplicateObjects: false,
  lineWidth: 0,
};

export interface ComposeRewrite {
  name: string;
  /** Null when the file has nothing to write in another way. */
  write: (project: ComposeMapping) => string | string[] | null;
  dotenv?: ReadonlyMap<string, string>;
  except?: readonly string[];
  keeps: "message" | "rule" | "rules";
}

const mapValues = (
  mapping: ComposeMapping,
  change: (value: ComposeValue, key: string) => ComposeValue
): ComposeMapping =>
  Object.fromEntries(
    Object.entries(mapping).map(([key, value]) => [
      key,
      change(value ?? null, key),
    ])
  );

type Change = (value: ComposeValue) => ComposeValue;

const withServices =
  (change: (service: ComposeMapping, name: string) => ComposeMapping) =>
  (project: ComposeMapping): ComposeMapping => ({
    ...project,
    services: isComposeMapping(project.services)
      ? mapValues(project.services, (service, name) =>
          isComposeMapping(service) ? change(service, name) : service
        )
      : project.services,
  });

const withSetting = (key: string, change: Change) =>
  withServices((service) =>
    mapValues(service, (value, name) => (name === key ? change(value) : value))
  );

const text =
  (change: (project: ComposeMapping) => ComposeMapping) =>
  (project: ComposeMapping): string =>
    stringify(change(project), PLAIN);

const reversed = (mapping: ComposeMapping): ComposeMapping =>
  Object.fromEntries(Object.entries(mapping).toReversed());

const reverseKeys = (value: ComposeValue): ComposeValue => {
  if (isComposeSequence(value)) {
    return value.map(reverseKeys);
  }

  return isComposeMapping(value)
    ? mapValues(reversed(value), reverseKeys)
    : value;
};

const eachItem =
  (change: Change): Change =>
  (value) =>
    isComposeSequence(value) ? value.map(change) : value;

const textOf = (value: ComposeValue): string =>
  isComposeString(value) ? value : JSON.stringify(value);

const longPort: Change = (port) => {
  const {
    host,
    ip,
    protocol = "tcp",
    target,
  } = /^(?:(?:(?<ip>[\d.]+):)?(?<host>[\d-]+):)?(?<target>\d+)(?:\/(?<protocol>udp))?$/u.exec(
    textOf(port)
  )?.groups ?? {};

  if (target === undefined) {
    return port;
  }

  const long = { protocol, target: Number(target) };

  if (host === undefined) {
    return long;
  }

  return ip === undefined
    ? { ...long, published: host }
    : { ...long, host_ip: ip, published: host };
};

const longVolume: Change = (volume) => {
  const [source, target, mode, rest] = textOf(volume).split(":");

  if (rest !== undefined || (mode !== undefined && mode !== "ro")) {
    return volume;
  }

  if (target === undefined) {
    return { target: source, type: "volume" };
  }

  const type = /^[./~]/u.test(source) ? "bind" : "volume";

  return mode === "ro"
    ? { read_only: true, source, target, type }
    : { source, target, type };
};

const pairsAsMapping: Change = (list) =>
  isComposeSequence(list)
    ? Object.fromEntries(
        list.map((entry) => {
          const [key, ...value] = textOf(entry).split("=");

          return [key, value.length === 0 ? null : value.join("=")];
        })
      )
    : list;

const listAsMapping: Change = (list) =>
  isComposeSequence(list)
    ? Object.fromEntries(list.map((name) => [textOf(name), null]))
    : list;

const startedMapping: Change = (list) =>
  isComposeSequence(list)
    ? Object.fromEntries(
        list.map((name) => [textOf(name), { condition: "service_started" }])
      )
    : list;

const wordsAsList: Change = (command) =>
  isComposeString(command) ? command.split(" ") : command;

const WITH_VARIABLES = new Set([
  "cap_add",
  "command",
  "devices",
  "image",
  "ipc",
  "network_mode",
  "pid",
  "ports",
  "pull_policy",
  "restart",
  "security_opt",
  "user",
  "volumes",
]);

const replaceStrings = (
  value: ComposeValue,
  replace: (value: string) => string
): ComposeValue => {
  if (isComposeString(value)) {
    return value === "" || /[$}{]/u.test(value) ? value : replace(value);
  }

  if (isComposeSequence(value)) {
    return value.map((item) => replaceStrings(item, replace));
  }

  return isComposeMapping(value)
    ? mapValues(value, (item) => replaceStrings(item, replace))
    : value;
};

const withVariables = (replace: (value: string, key: string) => string) =>
  withServices((service) =>
    mapValues(service, (value, key) =>
      WITH_VARIABLES.has(key)
        ? replaceStrings(value, (item) => replace(item, key))
        : value
    )
  );

const trueAsText = withServices((service) =>
  mapValues(service, (value) =>
    value === true || value === false ? JSON.stringify(value) : value
  )
);

const withNotes = withServices((service) => ({
  "x-note": ["root"],
  ...service,
}));

const NOTE = { privileged: true, services: { a: { image: "nginx" } } };

// Each service keeps every other setting, and the second file sets the rest.
const splitInTwo = (project: ComposeMapping): string[] => {
  const { services = null, ...rest } = project;

  const half = (kept: number): ComposeMapping =>
    isComposeMapping(services)
      ? mapValues(services, (service) =>
          isComposeMapping(service)
            ? Object.fromEntries(
                Object.entries(service).filter(
                  (_entry, index) => index % 2 === kept
                )
              )
            : service
        )
      : {};

  return [
    stringify({ ...rest, services: half(0) }, PLAIN),
    stringify({ services: half(1) }, PLAIN),
  ];
};

// Compose resolves an `extends` in each file, before it merges the two.
const extendsService = ({ services = null }: ComposeMapping): boolean =>
  isComposeMapping(services) &&
  Object.values(services).some(
    (service) => isComposeMapping(service) && service.extends !== undefined
  );

const throughMergeKey = (project: ComposeMapping): string | null => {
  if (!isComposeMapping(project.services)) {
    return null;
  }

  const { services, ...rest } = project;

  const indented = (value: ComposeValue | undefined, width: number): string =>
    stringify(value, PLAIN)
      .trimEnd()
      .split("\n")
      .map((line) => " ".repeat(width) + line)
      .join("\n");

  const bodies = Object.entries(services).filter(
    ([, service]) =>
      isComposeMapping(service) && Object.keys(service).length > 0
  );

  return bodies.length < Object.keys(services).length
    ? null
    : [
        ...bodies.map(
          ([name, service]) => `x-${name}: &${name}\n${indented(service, 2)}`
        ),
        stringify(rest, PLAIN).trimEnd(),
        "services:",
        ...bodies.map(([name]) => `  ${name}:\n    <<: *${name}`),
        "",
      ].join("\n");
};

const DOTENV = new Map<string, string>();

// Volumes merge by the text of their target. With the target in a default, one
// that a service inherits stays beside the one that replaces it.
const withDefaults =
  (replace: (value: string) => string) =>
  (project: ComposeMapping): ComposeMapping =>
    withVariables((value, key) =>
      key === "volumes" && extendsService(project) ? value : replace(value)
    )(project);

const inDotEnv = (value: string): string => {
  const known = [...DOTENV].find(([, kept]) => kept === value)?.[0];
  const name = known ?? `ZZ_VALUE_${DOTENV.size}`;

  DOTENV.set(name, value);

  return `\${${name}}`;
};

// One line holds one finding of a rule, so two services that build in the same
// unsafe way are one finding when they stand on one line or share their lines.
const ONE_A_LINE = ["no-unsafe-build-features"];

// Alone, a file with `pull_policy: always` pulls its image. The `build` that makes
// it a local one stands in the other file.
const JUDGED_ALONE = ["pin-service-image"];

export const COMPOSE_REWRITES: readonly ComposeRewrite[] = [
  {
    except: ONE_A_LINE,
    keeps: "message",
    name: "key-order",
    write: text((project) => mapValues(reversed(project), reverseKeys)),
  },
  {
    keeps: "message",
    name: "extension",
    write: text((project) => ({ "x-first": NOTE, ...withNotes(project) })),
  },
  {
    keeps: "message",
    name: "double-quotes",
    write: (project) =>
      stringify(project, {
        ...PLAIN,
        defaultKeyType: "QUOTE_DOUBLE",
        defaultStringType: "QUOTE_DOUBLE",
      }),
  },
  {
    keeps: "message",
    name: "single-quotes",
    write: (project) =>
      stringify(project, { ...PLAIN, defaultStringType: "QUOTE_SINGLE" }),
  },
  {
    except: ONE_A_LINE,
    keeps: "rules",
    name: "flow",
    write: (project) => `${JSON.stringify(project)}\n`,
  },
  {
    except: ONE_A_LINE,
    keeps: "rules",
    name: "aliases",
    write: (project) => {
      const seen = new Map<string, ComposeValue>();

      const share = (value: ComposeValue): ComposeValue => {
        const key = JSON.stringify(value);
        const known = seen.get(key);

        if (known !== undefined) {
          return known;
        }

        let shared = value;

        if (isComposeSequence(value)) {
          shared = value.map(share);
        } else if (isComposeMapping(value)) {
          shared = mapValues(value, share);
        }

        seen.set(key, shared);

        return shared;
      };

      const written = stringify(share(project), {
        lineWidth: 0,
      });

      return written.includes("*a") ? written : null;
    },
  },
  {
    except: ONE_A_LINE,
    keeps: "rules",
    name: "merge-key",
    write: throughMergeKey,
  },
  {
    keeps: "message",
    name: "long-ports",
    write: text(withSetting("ports", eachItem(longPort))),
  },
  {
    keeps: "message",
    name: "long-volumes",
    write: text(withSetting("volumes", eachItem(longVolume))),
  },
  {
    keeps: "message",
    name: "environment-mapping",
    write: text(withSetting("environment", pairsAsMapping)),
  },
  {
    keeps: "message",
    name: "network-mapping",
    write: text(withSetting("networks", listAsMapping)),
  },
  {
    except: ["use-depends-on-condition"],
    keeps: "message",
    name: "depends-on-mapping",
    write: text(withSetting("depends_on", startedMapping)),
  },
  {
    keeps: "message",
    name: "command-list",
    write: text(withSetting("command", wordsAsList)),
  },
  {
    keeps: "message",
    name: "build-mapping",
    write: text(
      withSetting("build", (build) =>
        isComposeString(build) ? { context: build } : build
      )
    ),
  },
  {
    keeps: "message",
    name: "extends-text",
    write: text(
      withSetting("extends", (parent) =>
        isComposeMapping(parent) ? (parent.service ?? null) : parent
      )
    ),
  },
  {
    keeps: "message",
    name: "config-mapping",
    write: text(
      withSetting(
        "configs",
        eachItem((source) =>
          isComposeString(source) ? { source, target: `/${source}` } : source
        )
      )
    ),
  },
  {
    keeps: "message",
    name: "env-file-list",
    write: text(withSetting("env_file", (file) => [file])),
  },
  { keeps: "message", name: "boolean-text", write: text(trueAsText) },
  {
    keeps: "rule",
    name: "variable-default",
    write: text(withDefaults((value) => `\${ZZ_VALUE:-${value}}`)),
  },
  {
    keeps: "rule",
    name: "nested-default",
    write: text(
      withDefaults((value) => `\${ZZ_VALUE:-\${ZZ_OTHER:-${value}}}`)
    ),
  },
  {
    dotenv: DOTENV,
    keeps: "rule",
    name: "dotenv",
    write: text(withVariables(inDotEnv)),
  },
  {
    except: JUDGED_ALONE,
    keeps: "message",
    name: "override",
    write: (project) => (extendsService(project) ? null : splitInTwo(project)),
  },
  {
    except: JUDGED_ALONE,
    keeps: "message",
    name: "documents",
    write: (project) =>
      extendsService(project) ? null : splitInTwo(project).join("---\n"),
  },
];
