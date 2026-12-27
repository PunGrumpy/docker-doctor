// `yarn --version` and friends print something instead of installing.
const INFO_FLAGS = new Set(["--version", "-v", "--help", "-h"]);

/** Yarn 1's global options that take a value as their own next word. */
export const YARN_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--cache-folder",
  "--cwd",
  "--global-folder",
  "--https-proxy",
  "--link-folder",
  "--modules-folder",
  "--mutex",
  "--network-concurrency",
  "--network-timeout",
  "--otp",
  "--preferred-cache-folder",
  "--proxy",
  "--registry",
  "--use-yarnrc",
]);

const REDIRECT_RE = /^(?:\d*|&)[<>]/u;

/** Whether `yarn` with these arguments runs its default `yarn install`. */
export const isDefaultYarnInstall = (args: string[]): boolean => {
  const redirect = args.findIndex((arg) => REDIRECT_RE.test(arg));
  const options = redirect === -1 ? args : args.slice(0, redirect);

  return options.every(
    (option, index) =>
      (option.startsWith("-") && !INFO_FLAGS.has(option)) ||
      YARN_VALUE_FLAGS.has(options[index - 1])
  );
};
