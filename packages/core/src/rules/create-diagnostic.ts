import type { Diagnostic, DiagnosticSeverity } from "../types/index";
import { withIdentity, withoutMarks } from "./finding-identity";
import { quoteCommand } from "./quote-text";
import { redactSecrets } from "./redact-secrets";

// Messages quote Dockerfile and Compose text. They reach --json output,
// .docker-doctor/, agent prompts, CI logs and PR comments. A rule puts each
// text of a file through `quoteText`, which keeps credentials out of them. The
// whole message is read once more here, for the text that a rule forgets.
export const createDiagnostic = (
  file: string,
  ruleKey: string,
  severity: DiagnosticSeverity,
  message: string,
  help: string,
  line?: number
): Diagnostic =>
  withIdentity(
    {
      file,
      help: redactSecrets(withoutMarks(help)),
      line,
      message: redactSecrets(withoutMarks(message)),
      rule: ruleKey,
      severity,
    },
    message
  );

interface QuotedCommand {
  after: string;
  before: string;
  command: string;
}

/**
 * A finding whose message quotes a command. The command is not read once more
 * with the message, because the quotes around it would pair with those that it
 * holds.
 */
export const createCommandDiagnostic = (
  file: string,
  ruleKey: string,
  severity: DiagnosticSeverity,
  { after, before, command }: QuotedCommand,
  help: string,
  line?: number
): Diagnostic => {
  const message = `${before} ${quoteCommand(command)}${redactSecrets(after)}`;

  return withIdentity(
    {
      ...createDiagnostic(file, ruleKey, severity, before, help, line),
      message: withoutMarks(message),
    },
    message
  );
};
