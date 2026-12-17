import { expect, test } from "bun:test";

import {
  allComposeRules,
  allDockerfileRules,
  allRules,
  findRuleByName,
  isAnalyzableCompose,
  isAnalyzableDockerfile,
  parseCompose,
  parseDockerfile,
  parseDockerfileDirectives,
  runComposeRules,
  runDockerfileRules,
} from "../packages/core/src/index";
import type {
  DiagnosticSeverity,
  RuleSeverity,
} from "../packages/core/src/index";
import { redactSecrets } from "../packages/core/src/rules/redact-secrets";
import { rulePageContent } from "./rule-page-content";

test("every rule can be addressed by its own full and short name", () => {
  expect(new Set(allRules.map(({ key }) => key)).size).toBe(allRules.length);

  for (const rule of allRules) {
    expect(rule.key).toMatch(/^docker-doctor\/[a-z0-9]+(?:-[a-z0-9]+)*$/u);
    expect(findRuleByName(rule.key)).toEqual(rule);
    expect(findRuleByName(rule.key.slice("docker-doctor/".length))).toEqual(
      rule
    );
  }
});

for (const rule of allRules) {
  test(`${rule.key} respects rule and category overrides`, () => {
    const page = rulePageContent[rule.key];
    const bad = (page.diagnosticSource ?? page.bad).code;

    const scan = (
      code: string,
      rules?: Record<string, RuleSeverity>,
      categories?: Record<string, RuleSeverity>,
      projectFiles: string[] = ["Dockerfile"]
    ) => {
      let results;

      if (allComposeRules.some(({ key }) => key === rule.key)) {
        const compose = parseCompose(code, "compose.yaml");
        expect(isAnalyzableCompose(compose)).toBe(true);
        results = runComposeRules(compose, "compose.yaml", rules, categories);
      } else {
        const instructions = parseDockerfile(code);
        expect(isAnalyzableDockerfile(instructions)).toBe(true);
        results = runDockerfileRules(
          instructions,
          "Dockerfile",
          projectFiles,
          rules,
          categories,
          parseDockerfileDirectives(code)
        );
      }

      return results.filter((item) => item.rule === rule.key);
    };

    const defaults = scan(bad);
    expect(defaults.length).toBeGreaterThan(0);

    for (const diagnostic of defaults) {
      expect(diagnostic.category).toBe(rule.category);
      expect(diagnostic.severity).toBe(rule.defaultSeverity);
      expect(redactSecrets(diagnostic.message)).toBe(diagnostic.message);
      expect(redactSecrets(diagnostic.help)).toBe(diagnostic.help);
    }

    const severity: DiagnosticSeverity =
      rule.defaultSeverity === "error" ? "info" : "error";

    const overridden = defaults.map((item) => ({ ...item, severity }));

    expect(scan(bad, undefined, { [rule.category]: severity })).toEqual(
      overridden
    );
    expect(
      scan(bad, { [rule.key]: severity }, { [rule.category]: "off" })
    ).toEqual(overridden);
    expect(
      scan(bad, { [rule.key]: "off" }, { [rule.category]: severity })
    ).toEqual([]);

    if (rule.key === "docker-doctor/use-dockerignore") {
      expect(
        scan(bad, undefined, undefined, ["Dockerfile", ".dockerignore"])
      ).toEqual([]);
    } else {
      expect(scan(page.good.code)).toEqual([]);
    }
  });
}

for (const rule of allDockerfileRules) {
  test(`the good example of ${rule.key} passes every Dockerfile rule`, () => {
    const { code } = rulePageContent[rule.key].good;

    const problems = runDockerfileRules(
      parseDockerfile(code),
      "Dockerfile",
      ["Dockerfile", ".dockerignore"],
      undefined,
      undefined,
      parseDockerfileDirectives(code)
    )
      .filter(
        (item) =>
          item.severity !== "info" &&
          // The other examples are fragments, so they may leave out USER.
          (item.rule !== "docker-doctor/no-root-user" ||
            rule.key === "docker-doctor/no-root-user")
      )
      .map((item) => `${item.rule}: ${item.message}`);

    expect(problems).toEqual([]);
  });
}

// The other examples are fragments, so they may leave these out.
const COMPOSE_FRAGMENT_RULES = new Set([
  "docker-doctor/require-resource-limits",
  "docker-doctor/require-restart-policy",
]);

for (const rule of allComposeRules) {
  test(`the good example of ${rule.key} passes every Compose rule`, () => {
    const { code } = rulePageContent[rule.key].good;

    const problems = runComposeRules(
      parseCompose(code, "compose.yaml"),
      "compose.yaml"
    )
      .filter(
        (item) =>
          item.severity !== "info" &&
          (!COMPOSE_FRAGMENT_RULES.has(item.rule) ||
            COMPOSE_FRAGMENT_RULES.has(rule.key))
      )
      .map((item) => `${item.rule}: ${item.message}`);

    expect(problems).toEqual([]);
  });
}
