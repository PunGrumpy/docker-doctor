import {
  fillSplitDefaults,
  resolveHostVariables,
} from "../parsers/compose-host-variables";
import {
  composeField,
  isComposeMapping,
  isComposeString,
} from "../parsers/compose-value";
import { normalizePath } from "../parsers/posix-path";
import { splitVolumeSpec } from "../parsers/volume-spec";
import { hasText } from "../text";
import type { ComposeValue } from "../types/index";

// `${VAR:-default}` resolves to its default; `${VAR}`, `$VAR` and the
// `?error` forms resolve to nothing. The body of a `${...}` never holds
// another `${`: `(?:[^}$]|\$(?!\{))*` stops at the nearest `}`, and a start
// with no `}` before the next `${` fails after scanning only that far. A body
// that could run across `${` would rescan to the end of the value from every
// start.
const INTERPOLATION_WITH_DEFAULT =
  /\$\{[A-Za-z_]\w*:?-(?<fallback>(?:[^}$]|\$(?!\{))*)\}/gu;

const INTERPOLATION_WITHOUT_DEFAULT =
  /\$\{(?:[^}$]|\$(?!\{))*\}|\$[A-Za-z_]\w*/gu;

// `$HOME` and `${HOME}` name the same directory `~` does; fold them before
// the generic interpolation pass would erase them.
const HOME_INTERPOLATION = /\$\{HOME\}|\$HOME(?!\w)/gu;

// `$PWD` is the directory Compose was started from, usually the project
// directory, so `$PWD` and `${PWD}` are read as `.`.
const PWD_INTERPOLATION = /\$\{PWD\}|\$PWD(?!\w)/gu;

// Each pass resolves the innermost `${...}` of a nested default such as
// `${A:-${B:-x}}`. The cap keeps a value nested thousands deep linear.
const MAX_NESTING_PASSES = 10;

const repeatUntilStable = (
  value: string,
  pass: (value: string) => string
): string => {
  let current = value;

  for (let index = 0; index < MAX_NESTING_PASSES; index += 1) {
    const next = pass(current);

    if (next === current) {
      break;
    }

    current = next;
  }

  return current;
};

const applyDefaults = (value: string): string =>
  value.replace(
    INTERPOLATION_WITH_DEFAULT,
    (_match, fallback: string) => fallback
  );

const foldHomeAndPwd = (value: string): string =>
  value.replace(HOME_INTERPOLATION, "~").replace(PWD_INTERPOLATION, ".");

export const applyNestedDefaults = (value: string): string =>
  repeatUntilStable(value, applyDefaults);

export const applyFoldsAndDefaults = (value: string): string =>
  applyNestedDefaults(foldHomeAndPwd(value));

/**
 * A string setting as Compose reads it with each `${VAR:-default}` at its
 * default. `undefined` means it is not a string or still depends on a
 * variable, so it is unknown.
 */
export const resolvedComposeString = (
  value: ComposeValue | undefined
): string | undefined => {
  if (!isComposeString(value)) {
    return undefined;
  }

  const resolved = applyNestedDefaults(value);

  return resolved.includes("$") ? undefined : resolved;
};

// Compose casts these spellings to `true` (compose-go's `toBoolean`), so
// `privileged: "true"` and `privileged: yes` run the service privileged
// like `privileged: true` does. The YAML parser types only a bare `true`
// as a boolean.
const TRUE_SPELLINGS = new Set(["true", "y", "yes", "on"]);

export const isComposeTrue = (value: ComposeValue | undefined): boolean =>
  value === true ||
  TRUE_SPELLINGS.has(resolvedComposeString(value)?.trim().toLowerCase() ?? "");

// A `${...}` with no default is dropped only once no default is left to
// apply, since the generic pattern would also erase `${A:-x}` whole.
export const resolveInterpolationDefaults = (value: string): string =>
  repeatUntilStable(foldHomeAndPwd(value), (current) => {
    const defaulted = applyDefaults(current);

    return defaulted === current
      ? current.replace(INTERPOLATION_WITHOUT_DEFAULT, "")
      : defaulted;
  });

// Named volumes cannot start with a path prefix, so only path-shaped
// sources are bind mounts.
const PATH_LIKE = /^(?:[/.~]|[A-Za-z]:)/u;

export interface VolumeMount {
  source: string | undefined;
  target?: string;
  /** `:ro` in the short syntax, `read_only: true` in the long syntax. */
  readOnly: boolean;
  /**
   * Long-syntax `type`. The short syntax leaves it out, and one that depends
   * on a variable is unknown. The source then tells a path from a name.
   */
  type?: string;
}

// compose-go applies the short-syntax options in order and the last of `ro`
// and `rw` wins: `ro` sets ReadOnly, `rw` clears it, so `ro,rw` is writable
// and `rw,ro` is read-only (compose-spec/compose-go, format/volume.go lines
// 101-106 at 29084ee).
const shortSyntaxReadOnly = (mode: string | undefined): boolean => {
  let readOnly = false;

  for (const option of mode?.split(",") ?? []) {
    if (option === "ro") {
      readOnly = true;
    } else if (option === "rw") {
      readOnly = false;
    }
  }

  return readOnly;
};

const stringOrUndefined = (
  value: ComposeValue | undefined
): string | undefined => (isComposeString(value) ? value : undefined);

export const volumeMount = (
  volume: ComposeValue | undefined
): VolumeMount | undefined => {
  if (isComposeString(volume)) {
    const [source, target, mode] = splitVolumeSpec(fillSplitDefaults(volume));

    // A lone path is an anonymous volume at that target, not a bind mount.
    if (target === undefined) {
      return undefined;
    }

    return {
      readOnly: shortSyntaxReadOnly(mode && applyNestedDefaults(mode)),
      source,
      target,
    };
  }

  if (isComposeMapping(volume)) {
    return {
      readOnly: isComposeTrue(composeField(volume, "read_only")),
      source: stringOrUndefined(composeField(volume, "source")),
      target: stringOrUndefined(composeField(volume, "target")),
      type: resolvedComposeString(composeField(volume, "type")),
    };
  }

  return undefined;
};

/**
 * The host path a bind mount reads from, with interpolation defaults
 * applied and Windows separators folded to `/`. Undefined when the entry is
 * not a bind mount (named volume, tmpfs, anonymous volume) or when the
 * source starts with an interpolation that has no default. A source such as
 * `${DATA_DIR}/pg` names no known host location, so no rule can say whether
 * it is inside the project. Further on in the path, such a variable stays as
 * a segment of its own, so `/var/lib/${APP}` is not `/var/lib`.
 */
export const bindMountSource = (mount: VolumeMount): string | undefined => {
  if (mount.type !== undefined && mount.type !== "bind") {
    return undefined;
  }

  if (!hasText(mount.source)) {
    return undefined;
  }

  const resolved = resolveHostVariables(mount.source).replaceAll("\\", "/");

  return PATH_LIKE.test(resolved) ? resolved : undefined;
};

/** The named volume an entry mounts, with interpolation defaults applied. */
export const mountedVolumeName = (mount: VolumeMount): string | undefined =>
  mount.source !== undefined &&
  (mount.type === undefined || mount.type === "volume")
    ? applyFoldsAndDefaults(mount.source)
    : undefined;

const BIND_OPTIONS = new Set(["bind", "rbind"]);

/**
 * The bind mount a top-level volume stands for: the `local` driver passes
 * `device` and `o` to mount(2), so `o: bind` mounts a host path. Undefined
 * for any other volume.
 */
export const volumeBindMount = (
  volume: ComposeValue | undefined
): VolumeMount | undefined => {
  const driver = composeField(volume, "driver");
  const driverOpts = composeField(volume, "driver_opts");
  const options = composeField(driverOpts, "o");

  if (
    (isComposeString(driver) && applyFoldsAndDefaults(driver) !== "local") ||
    !isComposeString(options)
  ) {
    return undefined;
  }

  const mode = resolveInterpolationDefaults(options);

  return mode.split(",").some((option) => BIND_OPTIONS.has(option))
    ? {
        readOnly: shortSyntaxReadOnly(mode),
        source: stringOrUndefined(composeField(driverOpts, "device")),
        type: "bind",
      }
    : undefined;
};

// Compose joins what follows `~` to the home directory, so `~/..` is `/home`.
// `~` stands in for the name of the user, which no path in a file repeats.
const HOME_PREFIX = /^~(?=\/|$)/u;

// macOS keeps `/etc` and `/var` below `/private` and links them from the root.
const MACOS_PRIVATE = /^\/private(?=\/(?:etc|var)(?:\/|$))/u;

const normalizeHostPath = (hostPath: string): string => {
  const collapsed = normalizePath(
    hostPath.replace(HOME_PREFIX, "/home/~")
  ).replace(MACOS_PRIVATE, "");

  return collapsed.length > 1
    ? collapsed.replace(/(?<!\/)\/+$/u, "")
    : collapsed;
};

// Windows pipe names are case insensitive, unlike a Linux socket path, so
// only the pipe is lowercased before the comparison.
const isEnginePipePath = (pipePath: string): boolean =>
  pipePath.replaceAll("\\", "/").toLowerCase().endsWith("/pipe/docker_engine");

// Docker Desktop serves the engine on `docker.sock.raw` too.
const isDockerSocketPath = (hostPath: string): boolean =>
  hostPath.endsWith("/docker.sock") ||
  hostPath.endsWith("/docker.sock.raw") ||
  isEnginePipePath(hostPath);

const DOCKER_SOCKET_TARGET = "/var/run/docker.sock";

const isDockerSocketTarget = (target: string): boolean =>
  target === DOCKER_SOCKET_TARGET || isEnginePipePath(target);

// The directories that hold `docker.sock`. A read-only mount of one still
// lets the container connect to the socket.
const DOCKER_SOCKET_DIRECTORIES = new Set(["/run", "/var/run"]);

// The sockets of Podman and containerd by the end of their paths, for a path
// whose start is unknown, such as `${XDG_RUNTIME_DIR}/podman/podman.sock`. One
// with a known start lies in a system or hidden directory, which
// no-broad-bind-mount reports.
const ENGINE_SOCKET = /\/(?:containerd\/containerd|podman\/podman)\.sock$/u;

/**
 * A mount of the Docker socket itself, of the directory that holds it, or of
 * the socket of another container engine.
 */
type DockerSocketMount = "socket" | "directory" | "engine";

/**
 * How the entry hands the container the Docker socket: a bind mount of the
 * socket under any of its host spellings, a bind mount onto the socket
 * target, the Windows engine pipe with `type: npipe`, or a bind mount of
 * the directory that holds the socket. A source that starts with `${VAR}`
 * names no known host path, but a `/docker.sock` suffix or a socket or
 * engine pipe target still identifies it.
 */
export const dockerSocketMount = (
  mount: VolumeMount
): DockerSocketMount | undefined => {
  // A named pipe is not a host directory, so `bindMountSource` leaves it out
  // and the broad-mount rules never see it; only this check reads it.
  if (mount.type === "npipe") {
    if (!hasText(mount.source)) {
      return undefined;
    }

    const pipe = resolveInterpolationDefaults(mount.source);

    return isDockerSocketPath(pipe) ||
      (pipe === "" &&
        isEnginePipePath(resolveInterpolationDefaults(mount.target ?? "")))
      ? "socket"
      : undefined;
  }

  if (
    (mount.type !== undefined && mount.type !== "bind") ||
    !hasText(mount.source)
  ) {
    return undefined;
  }

  const target = resolveInterpolationDefaults(mount.target ?? "");
  const source = bindMountSource(mount);

  if (source !== undefined) {
    if (DOCKER_SOCKET_DIRECTORIES.has(normalizeHostPath(source))) {
      return "directory";
    }

    return isDockerSocketPath(source) || isDockerSocketTarget(target)
      ? "socket"
      : undefined;
  }

  const remainder = resolveInterpolationDefaults(mount.source);

  if (
    isDockerSocketPath(remainder) ||
    (remainder === "" && isDockerSocketTarget(target))
  ) {
    return "socket";
  }

  return ENGINE_SOCKET.test(remainder) ? "engine" : undefined;
};

const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:\/?$/u;
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/u;

export type HostPathScope =
  | "project"
  | "parent"
  | "home"
  | "home-dotfile"
  | "root"
  | "system"
  | "host";

// Absolute directories that hold host configuration, credentials, process
// state, or the kernel's own interfaces. A container that can see them can
// read more than the service it runs. `/home` and `/Users` hold every user's
// home, so only the directories themselves land here: a path below them is
// classified as the `~` of that user (see USER_HOME_DIRECTORY).
const SYSTEM_DIRECTORIES = [
  "/etc",
  "/root",
  "/home",
  "/Users",
  "/proc",
  "/sys",
  "/boot",
  "/run",
  "/var/lib/containerd",
  "/var/lib/containers",
  "/var/lib/docker",
  "/var/lib/kubelet",
  "/var/run",
  "/var/snap/docker",
] as const;

// Directories whose children are ordinary application paths. `/var/www` and
// `/dev/dri` are narrow mounts, but `/var` and `/dev` themselves are not.
const EXACT_SYSTEM_DIRECTORIES = new Set(["/dev", "/var", "/var/lib"]);

// `/home/alice/.ssh` is the same directory as `~/.ssh` on that host. A name
// that starts with `.` is not a user, so `/home/.ecryptfs` stays a system path.
const USER_HOME_DIRECTORY = /^\/(?:home|Users)\/[^/.][^/]*/u;

// Docker Desktop for Windows mounts `C:\Users\alice`, the Windows spelling of
// `/Users/alice`. Windows paths ignore case, so `c:/users` is the same one.
const WINDOWS_USERS_DIRECTORY = /^[a-z]:\/users(?=\/|$)/iu;

// The `C:` drive as WSL, Docker Desktop's VM and Git Bash name it. Another
// letter can be an ordinary directory of a Linux host.
const MOUNTED_WINDOWS_DRIVE =
  /^(?:\/mnt|\/host_mnt|\/run\/desktop\/mnt\/host)?\/c(?=\/|$)/iu;

const startsWithDirectory = (hostPath: string, directory: string): boolean =>
  hostPath === directory || hostPath.startsWith(`${directory}/`);

// The time zone files and the CA bundle directory that images routinely ask
// for. They sit under `/etc`, but a read-only mount of exactly one of them
// exposes nothing a container could use to reach the host. A writable
// `/etc/ssl/certs` would let the container plant a CA the host then trusts.
const READ_ONLY_EXEMPT_HOST_PATHS = new Set([
  "/etc/localtime",
  "/etc/timezone",
  "/etc/ssl/certs",
]);

export const isReadOnlyExemptHostPath = (
  mount: VolumeMount,
  hostPath: string
): boolean =>
  mount.readOnly &&
  READ_ONLY_EXEMPT_HOST_PATHS.has(normalizeHostPath(hostPath));

const foldHostPath = (hostPath: string): string =>
  normalizeHostPath(hostPath)
    .replace(MOUNTED_WINDOWS_DRIVE, "C:")
    .replace(WINDOWS_USERS_DIRECTORY, "/Users")
    .replace(USER_HOME_DIRECTORY, "~");

/**
 * Classifies where on the host a bind-mount source points. `project` is a
 * relative path that stays inside the Compose project directory; everything
 * else reaches outside it.
 */
export const classifyHostPath = (hostPath: string): HostPathScope => {
  const normalized = foldHostPath(hostPath);

  if (normalized === "~") {
    return "home";
  }

  if (normalized.startsWith("~/")) {
    return normalized.startsWith("~/.") ? "home-dotfile" : "host";
  }

  if (normalized === ".") {
    return "project";
  }

  if (normalized === ".." || normalized.startsWith("../")) {
    return "parent";
  }

  if (WINDOWS_DRIVE_ROOT.test(normalized)) {
    return "root";
  }

  if (WINDOWS_DRIVE_PREFIX.test(normalized)) {
    return "host";
  }

  if (normalized === "/") {
    return "root";
  }

  if (!normalized.startsWith("/")) {
    // `normalizePath("./src")` yields `src`.
    return "project";
  }

  if (EXACT_SYSTEM_DIRECTORIES.has(normalized)) {
    return "system";
  }

  for (const directory of SYSTEM_DIRECTORIES) {
    if (startsWithDirectory(normalized, directory)) {
      return "system";
    }
  }

  return "host";
};

// Directories of a home that hold keys, tokens and the configuration of
// other tools.
const HOME_CREDENTIAL_DIRECTORIES = [
  "~/.aws",
  "~/.azure",
  "~/.config",
  "~/.config/gcloud",
  "~/.docker",
  "~/.gnupg",
  "~/.kube",
  "~/.ssh",
];

const BROAD_DIRECTORIES: ReadonlySet<string> = new Set([
  "/",
  "~",
  ...EXACT_SYSTEM_DIRECTORIES,
  ...HOME_CREDENTIAL_DIRECTORIES,
  ...SYSTEM_DIRECTORIES,
]);

const BROAD_PATHS = [
  /\.sock$/u,
  /^\.\.(?:\/\.\.)*$/u,
  /^\/(?:proc|sys)\//u,
  WINDOWS_DRIVE_ROOT,
];

/**
 * Whether a host path outside the project names a socket or a directory known
 * to be broad. A config or a secret stands for one file, and `~/.npmrc`,
 * `../db.txt` and `/etc/ssl/private/site.key` are ordinary ones. The path does
 * not say whether another name is a file, so such a name is not judged.
 */
export const isBroadDirectoryOrSocket = (hostPath: string): boolean => {
  const folded = foldHostPath(hostPath);

  return (
    BROAD_DIRECTORIES.has(folded) ||
    BROAD_PATHS.some((pattern) => pattern.test(folded))
  );
};
