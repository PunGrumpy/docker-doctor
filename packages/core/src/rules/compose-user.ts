import { fillDefaults } from "../parsers/compose-build";
import { isComposeMapping, isComposeSequence } from "../parsers/compose-value";
import type { ComposeMapping, ComposeRule } from "../types/index";
import { oneShotTest } from "./compose";
import { startedContainers } from "./compose-services";
import { createDiagnostic } from "./create-diagnostic";
import { quoteResolved, showText } from "./quote-text";
import { isRootUserName, noRootUser } from "./security";

// No user name holds this character.
const UNKNOWN = "\0";

interface ServiceUser {
  /** What its variables default to, when it has some and the file settles all. */
  byDefault?: string;
  /** False when only the environment knows the user. The group does not count. */
  isRoot: boolean;
  written: string;
}

/** The `user` of a service. Undefined when it leaves the choice to the image. */
export const readServiceUser = ({
  user,
}: ComposeMapping): ServiceUser | undefined => {
  if (
    user === undefined ||
    user === null ||
    isComposeMapping(user) ||
    isComposeSequence(user)
  ) {
    return undefined;
  }

  const written = String(user);
  const resolved = fillDefaults(written, () => UNKNOWN);
  const [name = ""] = resolved.split(":", 1);
  const isSettled = !resolved.includes(UNKNOWN);

  return resolved === ""
    ? undefined
    : {
        byDefault: isSettled && resolved !== written ? resolved : undefined,
        isRoot: isRootUserName(name),
        written,
      };
};

/**
 * `no-root-user` for the `user` of a service, which replaces the one of the image.
 * It is the same rule to a user, as `noUnsafeComposeBuild` is.
 */
export const noRootServiceUser: ComposeRule = {
  ...noRootUser,
  check(composeContent, file, context) {
    const isOneShot = oneShotTest(context?.project ?? composeContent);

    return startedContainers(composeContent).flatMap(
      ({ config, path, subject }) => {
        const [root, name] = path;
        const user = readServiceUser(config);

        // A step before the start, or a job that ends, often runs as root to
        // hand a volume to the user of the service.
        if (
          user?.isRoot !== true ||
          root !== "services" ||
          path.length > 2 ||
          isOneShot(String(name), config)
        ) {
          return [];
        }

        const { byDefault, written } = user;

        const reason =
          byDefault === undefined
            ? `with 'user: ${showText(written)}'`
            : `since 'user: ${showText(written)}' resolves to ${quoteResolved(written, byDefault)} by default`;

        return [
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `${subject} runs as root, ${reason}. That replaces the user of the image, and running as root allows potential container breakout vulnerabilities.`,
            this.help,
            context?.locate?.([...path, "user"])
          ),
        ];
      }
    );
  },
  help: 'Remove `user`, or name one without privileges, such as `user: "1000:1000"`. A job that another service waits on with `condition: service_completed_successfully` may run as root, for example to change the owner of a volume.',
};
