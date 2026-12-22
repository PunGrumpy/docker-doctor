import type {
  Diagnostic,
  DiagnosticSeverity,
  RuleCategory,
} from "../types/index";

interface JudgingRule {
  category: RuleCategory;
  defaultSeverity: DiagnosticSeverity;
}

/**
 * Adds what one rule found in one file to the findings of the scan, with the
 * rule's category and the severity in effect. A line can write the same risky
 * value twice, as `cap_add: [ALL, ALL]` does. That is one problem to fix, so
 * a finding with the line and the message of an earlier one is left out.
 */
export const recordFindings = (
  into: Diagnostic[],
  found: readonly Diagnostic[],
  rule: JudgingRule,
  severity: DiagnosticSeverity
): void => {
  const seen = new Set<string>();

  for (const diagnostic of found) {
    const identity = `${diagnostic.line} ${diagnostic.message}`;

    if (seen.has(identity)) {
      continue;
    }

    seen.add(identity);
    diagnostic.category = rule.category;

    if (severity !== rule.defaultSeverity) {
      diagnostic.severity = severity;
    }

    into.push(diagnostic);
  }
};
