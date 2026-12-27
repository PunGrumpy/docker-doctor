import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { parse as parseYaml } from "yaml";

import { ConfigError } from "../errors";
import type { ConfigInput, DockerDoctorConfig } from "../schemas/config";
import {
  isConfigObject,
  RULE_CATEGORY_NAMES,
  validateConfig,
} from "../schemas/config";
import { hasText } from "../text";
import type { UnknownConfigKey } from "./unknown-keys";
import { collectUnknownConfigKeys } from "./unknown-keys";

const isDirectory = async (filePath: string): Promise<boolean> => {
  try {
    const stats = await fs.stat(filePath);

    return stats.isDirectory();
  } catch {
    return false;
  }
};

const fileExists = async (filePath: string): Promise<boolean> => {
  try {
    await fs.access(filePath);

    return true;
  } catch {
    return false;
  }
};

const PACKAGE_JSON = "package.json";

const CONFIG_FILE_NAMES = [
  "docker-doctor.config.ts",
  "docker-doctor.config.mts",
  "docker-doctor.config.cts",
  "docker-doctor.config.js",
  "docker-doctor.config.mjs",
  "docker-doctor.config.cjs",
  "docker-doctor.config.json",
  "docker-doctor.config.yaml",
  "docker-doctor.config.yml",
];

const findFirstConfigFile = async (
  rootDir: string
): Promise<string | undefined> => {
  const candidates = CONFIG_FILE_NAMES.map((name) => path.join(rootDir, name));

  const exists = await Promise.all(
    candidates.map(async (candidate) => await fileExists(candidate))
  );

  const first = exists.indexOf(true);

  return first === -1 ? undefined : candidates[first];
};

const describeError = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const invalidConfig = (source: string, cause: unknown): ConfigError =>
  new ConfigError({
    message: `Invalid configuration in ${source}: ${describeError(cause)}`,
  });

// A config source holds nothing (a falsy value) or an object to validate.
// Anything else fails with the message validation has always given it.
const isConfigExport = (
  exported: unknown,
  source: string
): exported is ConfigInput => {
  const present = Boolean(exported);

  if (!present) {
    return false;
  }

  try {
    return isConfigObject(exported);
  } catch (error: unknown) {
    throw invalidConfig(source, error);
  }
};

const parseConfigFile = async (
  filePath: string,
  format: "JSON" | "YAML"
): Promise<ConfigInput | null> => {
  let parsed: unknown;

  try {
    const content = await fs.readFile(filePath, "utf-8");
    parsed = format === "JSON" ? JSON.parse(content) : parseYaml(content);
  } catch (error: unknown) {
    throw new ConfigError({
      message: `Failed to parse config ${format} in ${filePath}: ${describeError(error)}`,
    });
  }

  return isConfigExport(parsed, filePath) ? parsed : null;
};

const TYPESCRIPT_CONFIG_PATTERN = /\.[cm]?ts$/u;

const TYPE_STRIPPING_FAILURES = new Map([
  [
    "ERR_UNKNOWN_FILE_EXTENSION",
    "this Node.js is not stripping TypeScript types, which needs 22.18 or newer with stripping left on (--no-experimental-strip-types turns it off)",
  ],
  [
    "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING",
    "Node.js never strips TypeScript types for files under node_modules, on any version, so the config has to live outside it",
  ],
]);

const hasErrorCode = (cause: unknown): cause is { readonly code: string } =>
  typeof cause === "object" &&
  cause !== null &&
  "code" in cause &&
  typeof cause.code === "string";

const isKeyedObject = (
  value: unknown
): value is {
  readonly default?: unknown;
  readonly dockerDoctor?: unknown;
  readonly type?: unknown;
} => typeof value === "object" && value !== null;

// Returns the reason Node could not read a TypeScript config, or undefined
// when the failure is something else. Exported for tests: under Bun the
// import always succeeds, so this is the only part of the branch that can be
// covered directly.
export const typeStrippingFailure = (
  filePath: string,
  cause: unknown
): string | undefined =>
  TYPESCRIPT_CONFIG_PATTERN.test(filePath) && hasErrorCode(cause)
    ? TYPE_STRIPPING_FAILURES.get(cause.code)
    : undefined;

// V8's messages for ES module syntax in a file it parsed as CommonJS. An ES
// module with a stray `export` gives the first one too, hence the scope check.
const ES_SYNTAX_IN_COMMONJS = new Set([
  "Unexpected token 'export'",
  "Cannot use import statement outside a module",
]);

const ES_MODULE_EXTENSION = /\.(?<extension>[jt]s)$/u;

// Node reads a .js or .ts file as CommonJS when the nearest package.json sets
// "type": "commonjs". With no type it detects ES module syntax itself.
const isInCommonJsPackage = async (filePath: string): Promise<boolean> => {
  const dir = path.dirname(filePath);

  try {
    const pkg: unknown = JSON.parse(
      await fs.readFile(path.join(dir, PACKAGE_JSON), "utf-8")
    );

    return isKeyedObject(pkg) && pkg.type === "commonjs";
  } catch {
    return path.dirname(dir) !== dir && (await isInCommonJsPackage(dir));
  }
};

// Returns the name the config needs to load as an ES module, or undefined
// when the failure is something else.
const esModuleRename = async (
  filePath: string,
  cause: unknown
): Promise<string | undefined> => {
  const extension = ES_MODULE_EXTENSION.exec(filePath)?.groups?.extension;

  const esSyntax =
    cause instanceof SyntaxError && ES_SYNTAX_IN_COMMONJS.has(cause.message);

  return extension !== undefined &&
    esSyntax &&
    (await isInCommonJsPackage(filePath))
    ? path.basename(filePath).replace(ES_MODULE_EXTENSION, `.m${extension}`)
    : undefined;
};

const importConfig = async (filePath: string): Promise<ConfigInput | null> => {
  if (filePath.endsWith(".json")) {
    return await parseConfigFile(filePath, "JSON");
  }

  if (filePath.endsWith(".yaml") || filePath.endsWith(".yml")) {
    return await parseConfigFile(filePath, "YAML");
  }

  let exported: unknown;

  try {
    // import() takes a URL, not a path. On Windows, Node reads the drive
    // letter of `C:\...` as a URL scheme and rejects it. On every platform
    // it reads `#`, `?` and `%` in a path as URL syntax.
    const configModule: unknown = await import(pathToFileURL(filePath).href);

    const defaultExport = isKeyedObject(configModule)
      ? configModule.default
      : undefined;

    const hasDefaultExport = Boolean(defaultExport);

    // A config that reads its rules from elsewhere can export a promise.
    exported = await (hasDefaultExport ? defaultExport : configModule);
  } catch (error: unknown) {
    const reason = typeStrippingFailure(filePath, error);

    if (hasText(reason)) {
      throw new ConfigError({
        message: `Cannot load ${filePath} on Node.js ${process.version}: ${reason}. A docker-doctor.config.yaml or .json needs no TypeScript support at all.`,
      });
    }

    const rename = await esModuleRename(filePath, error);

    if (hasText(rename)) {
      throw new ConfigError({
        message: `Cannot load ${filePath}: the nearest package.json sets "type": "commonjs", so Node.js reads this file as CommonJS, where \`export\` and \`import\` are syntax errors. Rename it to ${rename}.`,
      });
    }

    throw new ConfigError({
      message: `Failed to load config file ${filePath}: ${describeError(error)}`,
    });
  }

  return isConfigExport(exported, filePath) ? exported : null;
};

const packageConfigSource = (pkgPath: string): string =>
  `${pkgPath} ("dockerDoctor")`;

const readPackageConfig = async (
  rootDir: string
): Promise<ConfigInput | null> => {
  const pkgPath = path.join(rootDir, PACKAGE_JSON);

  if (!(await fileExists(pkgPath))) {
    return null;
  }

  let dockerDoctor: unknown;

  try {
    const pkgContent = await fs.readFile(pkgPath, "utf-8");
    const pkgJson: unknown = JSON.parse(pkgContent);
    dockerDoctor = isKeyedObject(pkgJson) ? pkgJson.dockerDoctor : undefined;
  } catch {
    return null;
  }

  return isConfigExport(dockerDoctor, packageConfigSource(pkgPath))
    ? dockerDoctor
    : null;
};

const describeUnknownKey = (
  unknownKey: UnknownConfigKey,
  source: string
): string => {
  const { key, kind, path: keyPath, suggestion } = unknownKey;

  const hint = suggestion === undefined ? "" : ` Did you mean "${suggestion}"?`;

  if (kind === "rule") {
    return `Unknown rule "${key}" in ${source}. It matches no rule and has no effect.${hint}`;
  }

  if (kind === "category") {
    const caseOnly = suggestion?.toLowerCase() === key.toLowerCase();
    const rule = caseOnly ? " Category names are case-sensitive." : "";

    const valid =
      suggestion === undefined
        ? ` Use ${RULE_CATEGORY_NAMES.join(", ")}.`
        : hint;

    return `Unknown category "${key}" in ${source}.${rule}${valid}`;
  }

  return `Unknown config key "${keyPath}" in ${source}. docker-doctor ignores it.${hint}`;
};

// A config that is wrong in many places would bury the rest of the output.
const MAX_UNKNOWN_KEY_WARNINGS = 20;

const warnUnknownKeys = (
  raw: ConfigInput,
  source: string,
  onWarning: (message: string) => void
): void => {
  const unknownKeys = collectUnknownConfigKeys(raw);

  for (const unknownKey of unknownKeys.slice(0, MAX_UNKNOWN_KEY_WARNINGS)) {
    onWarning(describeUnknownKey(unknownKey, source));
  }

  const hidden = unknownKeys.length - MAX_UNKNOWN_KEY_WARNINGS;

  if (hidden > 0) {
    const noun = hidden === 1 ? "key" : "keys";

    onWarning(`and ${hidden} more unknown ${noun} in ${source}`);
  }
};

export const loadConfig = async (
  rootDir: string,
  customPath?: string,
  onWarning?: (message: string) => void
): Promise<DockerDoctorConfig> => {
  let configObject: ConfigInput | null = null;
  let source = "";

  if (hasText(customPath)) {
    const fullPath = path.resolve(rootDir, customPath);

    if (!(await fileExists(fullPath))) {
      throw new ConfigError({
        message: `Specified config file not found at ${fullPath}`,
      });
    }

    if (await isDirectory(fullPath)) {
      throw new ConfigError({
        message: `The config path ${fullPath} is a directory. Pass the config file itself, for example ${path.join(fullPath, "docker-doctor.config.json")}.`,
      });
    }

    source = fullPath;
    configObject = await importConfig(fullPath);
  } else {
    const configPath = await findFirstConfigFile(rootDir);

    if (configPath !== undefined) {
      source = configPath;
      configObject = await importConfig(configPath);
    }

    if (configObject === null) {
      source = packageConfigSource(path.join(rootDir, PACKAGE_JSON));
      configObject = await readPackageConfig(rootDir);
    }
  }

  if (configObject === null) {
    return {};
  }

  try {
    const config = validateConfig(configObject);

    if (onWarning) {
      warnUnknownKeys(configObject, source, onWarning);
    }

    return config;
  } catch (error: unknown) {
    throw invalidConfig(source, error);
  }
};
