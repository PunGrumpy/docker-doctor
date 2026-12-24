import {
  FRONTEND_ARGUMENT,
  frontendArgument,
  settledText,
} from "../parsers/compose-build";
import { composeField } from "../parsers/compose-value";
import { hasText } from "../text";
import type { ComposeRule, Diagnostic } from "../types/index";
import type { ComposeUnit } from "./compose-services";
import { startedContainers } from "./compose-services";
import { createDiagnostic } from "./create-diagnostic";
import { isTrustedFrontend, noUnsafeBuildFeatures } from "./security";

interface UnsafeSetting {
  message: string;
  path: string[];
}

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
      message: `${subject} selects BuildKit frontend '${frontend}' with ${FRONTEND_ARGUMENT}. A frontend runs with access to the build, so an untrusted one can read or change what it builds.`,
      path: ["build", "args", FRONTEND_ARGUMENT],
    });
  }

  return settings;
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
        const place = `${path.at(-1)} ${line}`;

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
