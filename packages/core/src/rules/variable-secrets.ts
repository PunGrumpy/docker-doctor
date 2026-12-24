import type { VariableValue } from "../parsers/variable-value";
import { findConnectionSecrets } from "./connection-secrets";
import type { SecretPlace } from "./secret-keywords";
import {
  findPrivateKeys,
  findProviderTokens,
  findUrlPasswords,
  isLiteralSecret,
  isSecretKey,
} from "./secret-keywords";

/**
 * The secrets in the value of a variable that its key or their own shape gives away, by
 * their places in the file's text.
 */
export const findDirectSecrets = (
  key: string,
  value: VariableValue
): SecretPlace[] => {
  const { length, text } = value;

  if (isSecretKey(key) && isLiteralSecret(text)) {
    return [{ end: length, start: 0 }];
  }

  return [
    ...findProviderTokens(text),
    ...findUrlPasswords(key, text),
    ...findPrivateKeys(text),
  ].map(value.locate);
};

/** The secrets that the value names itself, as in `Server=db;Password=...`. */
export const findNamedSecrets = (
  key: string,
  value: VariableValue
): SecretPlace[] => findConnectionSecrets(key, value.text).map(value.locate);

/**
 * Every secret in the value of a variable. The secrets rules report a variable that has
 * one, and the code frame hides each place, so a value that is reported is never
 * printed.
 */
export const findSecretsInValue = (
  key: string,
  value: VariableValue
): SecretPlace[] => [
  ...findDirectSecrets(key, value),
  ...findNamedSecrets(key, value),
];
