import type { VariableValue } from "../parsers/variable-value";
import type { SecretPlace } from "./secret-keywords";
import {
  findProviderTokens,
  findUrlPasswords,
  isLiteralSecret,
  isSecretKey,
} from "./secret-keywords";

/**
 * The secrets in the value of a variable, by their places in the file's text. The
 * secrets rules report a variable that has one, and the code frame hides each place, so
 * a value that is reported is never printed.
 */
export const findSecretsInValue = (
  key: string,
  value: VariableValue
): SecretPlace[] => {
  const { length, text } = value;

  if (isSecretKey(key) && isLiteralSecret(text)) {
    return [{ end: length, start: 0 }];
  }

  return [...findProviderTokens(text), ...findUrlPasswords(key, text)].map(
    value.locate
  );
};
