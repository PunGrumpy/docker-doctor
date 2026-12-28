import {
  FRONTEND_ARGUMENT,
  frontendArgument,
  settledText,
} from "../parsers/compose-build";
import { composeField, isComposeSequence } from "../parsers/compose-value";
import { hasText } from "../text";
import type { ComposeRule, ComposeValue, Diagnostic } from "../types/index";
import { isComposeTrue } from "./compose-mounts";
import type { ComposeUnit } from "./compose-services";
import { startedContainers } from "./compose-services";
import { createDiagnostic } from "./create-diagnostic";
import { quoteText } from "./quote-text";
import { isTrustedFrontend, noUnsafeBuildFeatures } from "./security";

interface UnsafeSetting {
  message: string;
  path: (string | number)[];
}

const INSECURE = "security.insecure";

// Compose passes both settings to Bake as `--allow security.insecure`.
const insecureGrants = (
  build: ComposeValue | undefined,
  subject: string
): UnsafeSetting[] => {
  const entitlements = composeField(build, "entitlements");
  const effect = `a RUN step with --security=insecure runs without a sandbox.`;

  const at = isComposeSequence(entitlements)
    ? entitlements.findIndex((entry) => settledText(entry) === INSECURE)
    : -1;

  if (at !== -1) {
    return [
      {
        message: `${subject} grants its build the entitlement '${INSECURE}', so ${effect}`,
        path: ["build", "entitlements", at],
      },
    ];
  }

  return isComposeTrue(composeField(build, "privileged"))
    ? [
        {
          message: `${subject} builds with 'privileged: true', so ${effect}`,
          path: ["build", "privileged"],
        },
      ]
    : [];
};

const unsafeSettings = ({
  config: { build },
  subject,
}: ComposeUnit): UnsafeSetting[] => {
  const settings: UnsafeSetting[] = [];
  const frontend = frontendArgument(build);

  if (settledText(composeField(build, "network")) === "host") {
    settings.push({
      message: `${subject} builds with 'network: host', so its RUN steps share the network of the host.`,
      path: ["build", "network"],
    });
  }

  if (hasText(frontend) && !isTrustedFrontend(frontend)) {
    settings.push({
      message: `${subject} selects BuildKit frontend ${quoteText(frontend)} with ${FRONTEND_ARGUMENT}. A frontend runs with access to the build, so an untrusted one can read or change what it builds.`,
      path: ["build", "args", FRONTEND_ARGUMENT],
    });
  }

  return [...settings, ...insecureGrants(build, subject)];
};

/**
 * `no-unsafe-build-features` for the `build` of a Compose file. To a user it is
 * the same rule, with one key and one severity, so the list of rules does not
 * name it a second time.
 */
export const noUnsafeComposeBuild: ComposeRule = {
  ...noUnsafeBuildFeatures,
  check(composeContent, file, context) {
    // Services can share one `build` through an alias or `extends`.
    const reported = new Set<string>();

    return startedContainers(composeContent).flatMap((unit) =>
      unsafeSettings(unit).flatMap(({ message, path }): Diagnostic[] => {
        const line = context?.locate?.([...unit.path, ...path]);
        const place = `${path.join(".")} ${line}`;

        if (line !== undefined && reported.has(place)) {
          return [];
        }

        reported.add(place);

        return [
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            message,
            this.help,
            line
          ),
        ];
      })
    );
  },
};
