import { identityOf } from "../rules/finding-identity";
import type { FingerprintedDiagnostic } from "../types/index";

/**
 * Leaves out a finding that says the same about the same line as another one.
 * `cap_add: [ALL, ALL]` writes a risky value twice, and that is one problem to
 * fix. Two texts that the message hides are two findings when they differ.
 *
 * The fingerprints of equal findings differ in their number. The last one is
 * kept, so a finding that joins them on the line raises the number that is
 * left, and a baseline saved before does not hold it.
 */
export const dropRepeats = (
  diagnostics: readonly FingerprintedDiagnostic[]
): FingerprintedDiagnostic[] => {
  const kept = new Map<string, FingerprintedDiagnostic>();

  for (const diagnostic of diagnostics) {
    const { file, fingerprint, line, rule } = diagnostic;
    // Nothing says that two findings without a line stand at one place.
    const place = line ?? fingerprint;

    kept.set(
      JSON.stringify([rule, file, place, identityOf(diagnostic)]),
      diagnostic
    );
  }

  return [...kept.values()];
};
