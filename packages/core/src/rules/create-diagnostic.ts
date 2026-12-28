import type { Diagnostic, DiagnosticSeverity } from "../types/index";
import { redactCommand, redactMessage, redactSecrets } from "./redact-secrets";

// Messages quote Dockerfile and Compose text. They reach --json output,
// .docker-doctor/, agent prompts, CI logs and PR comments. Every rule
// builds its findings with the functions below, so this is the one place
// that keeps credentials out of them.
export const createDiagnostic = (
  file: string,
  ruleKey: string,
  severity: DiagnosticSeverity,
  message: string,
  help: string,
  line?: number
): Diagnostic => ({
  file,
  help: redactSecrets(help),
  line,
  message: redactMessage(message),
  rule: ruleKey,
  severity,
});

interface QuotedCommand {
  after: string;
  before: string;
  command: string;
}

/**
 * A finding whose message quotes a command. The command is masked by itself,
 * because the quotes around it would pair with those that it holds.
 */
export const createCommandDiagnostic = (
  file: string,
  ruleKey: string,
  severity: DiagnosticSeverity,
  { after, before, command }: QuotedCommand,
  help: string,
  line?: number
): Diagnostic => ({
  ...createDiagnostic(file, ruleKey, severity, before, help, line),
  message: `${redactSecrets(before)} '${redactCommand(command)}'${redactSecrets(after)}`,
});
