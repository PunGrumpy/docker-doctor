import { runComposeRules } from "../packages/core/src/index";
import { allDockerfileRules } from "../packages/core/src/rules/index";
import type {
  RuleDefinition,
  RuleSeverity,
} from "../packages/core/src/types/index";

/**
 * The keys of the rules that core runs on a Compose file. The runner asks the
 * config for the severity of each rule it runs. This config writes each question
 * down and turns the rule off, so a rule that core adds is on the list too.
 */
const readComposeRuleKeys = (): ReadonlySet<string> => {
  const keys = new Set<string>();

  const config = new Proxy<Record<string, RuleSeverity>>(
    {},
    {
      get: (_target, key) => {
        keys.add(String(key));

        return "off";
      },
    }
  );

  runComposeRules(
    { services: { app: { image: "app" } } },
    "compose.yaml",
    config
  );

  return keys;
};

const COMPOSE_RULE_KEYS = readComposeRuleKeys();

const DOCKERFILE_RULE_KEYS: ReadonlySet<string> = new Set(
  allDockerfileRules.map(({ key }) => key)
);

/** The files a rule reports on, as its page says. */
export const appliesTo = ({ key }: Pick<RuleDefinition, "key">): string =>
  [
    ...(DOCKERFILE_RULE_KEYS.has(key) ? ["Dockerfiles"] : []),
    ...(COMPOSE_RULE_KEYS.has(key) ? ["Docker Compose files"] : []),
  ].join(" and ");
