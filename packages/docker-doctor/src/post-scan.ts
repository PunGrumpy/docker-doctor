import path from "node:path";

import type { Diagnostic, JsonReport } from "@docker-doctor/core";
import chalk from "chalk";

import { copyToClipboard } from "./agents/clipboard";
import { writeDiagnosticsDirectory } from "./agents/diagnostics-dir";
import { buildHandoffPayload } from "./agents/handoff-payload";
import { launchAgent } from "./agents/launch-agent";
import {
  AGENT_AUTO_FLAGS,
  AGENT_BINARIES,
  detectLaunchableAgents,
} from "./agents/launchable-agents";
import { sanitizeTerminalLine } from "./agents/sanitize";
import type {
  agentDisplayName,
  installSkillForAgents,
} from "./agents/skill-install";
import { PromptClosedError } from "./prompt-closed-error";
import { askConfirm, askSelect } from "./prompts";
import type { QuestionTerminal } from "./question-terminal";
import {
  scaffoldActionWorkflow,
  WORKFLOW_RELATIVE_PATH,
} from "./workflow-scaffold";

// The GitHub Action is versioned independently of the CLI: this floating
// major tag moves whenever the action itself changes, so scaffolded
// workflows keep picking up action fixes. Bump it here when the action
// releases a breaking major.
const ACTION_REF = "PunGrumpy/docker-doctor@v1";

const printAgentPrompt = (payload: string): void => {
  console.log(`\n${chalk.dim("──── Agent prompt ────")}`);
  console.log(payload);
  console.log(chalk.dim("──────────────────────"));
};

export interface PostScanContext {
  diagnostics: Diagnostic[];
  ignoredConfig: boolean;
  report: JsonReport;
  rootDir: string;
}

// What the answers set off. The tests replace these and keep the questions.
export interface PostScanActions {
  readonly copyToClipboard: typeof copyToClipboard;
  readonly detectLaunchableAgents: typeof detectLaunchableAgents;
  readonly launchAgent: typeof launchAgent;
  // agent-install is only needed by the handoff, so a scan loads it on demand.
  readonly loadSkillInstall: () => Promise<{
    agentDisplayName: typeof agentDisplayName;
    installSkillForAgents: typeof installSkillForAgents;
  }>;
  readonly scaffoldActionWorkflow: typeof scaffoldActionWorkflow;
  readonly writeDiagnosticsDirectory: typeof writeDiagnosticsDirectory;
}

const DEFAULT_ACTIONS: PostScanActions = {
  copyToClipboard,
  detectLaunchableAgents,
  launchAgent,
  loadSkillInstall: async () => await import("./agents/skill-install"),
  scaffoldActionWorkflow,
  writeDiagnosticsDirectory,
};

// Post-scan handoff: offer to send the findings to a coding agent detected on
// this machine (launching it with the issues as its prompt), or copy the
// prompt for any other agent. Only reached when the scan found something.
const runAgentHandoff = async (
  context: PostScanContext,
  terminal: QuestionTerminal,
  actions: PostScanActions
): Promise<void> => {
  const skills = await actions.loadSkillInstall();

  const detected = actions.detectLaunchableAgents();
  // --no-config says the repository is not trusted, and a launched agent
  // would follow its instruction files with approvals off.
  const launchable = context.ignoredConfig ? [] : detected;

  if (launchable.length < detected.length) {
    console.log(
      "\n  Agents are not offered after --no-config, because they would run in this repository without asking for approval."
    );
  }

  const options = [
    ...launchable.map((agentId) => skills.agentDisplayName(agentId)),
    "Copy prompt to clipboard",
    "Skip",
  ];

  const skipIndex = options.length - 1;
  const clipboardIndex = options.length - 2;

  const choice = await askSelect(
    "What would you like to do next?",
    options,
    terminal
  );

  if (choice === skipIndex) {
    return;
  }

  await actions.writeDiagnosticsDirectory(
    context.diagnostics,
    context.report,
    context.rootDir
  );

  const payload = buildHandoffPayload({
    diagnostics: context.diagnostics,
    ignoredConfig: context.ignoredConfig,
    projectDir: context.rootDir,
    projectName: path.basename(context.rootDir),
  });

  if (choice === clipboardIndex) {
    const copied = await actions.copyToClipboard(payload);

    if (copied) {
      console.log(
        `\n  ${chalk.green("✔")} Prompt copied — paste it into any agent or chat.`
      );
    } else {
      printAgentPrompt(payload);
    }

    return;
  }

  const agentId = launchable[choice];

  const confirmedLaunch = await askConfirm(
    `Launch ${AGENT_BINARIES[agentId]} with ${AGENT_AUTO_FLAGS[agentId].join(" ")} in ${sanitizeTerminalLine(context.rootDir)}? It will edit files without asking for approval.`,
    terminal
  );

  if (!confirmedLaunch) {
    printAgentPrompt(payload);

    return;
  }

  // The agent gets the terminal as it was before this command.
  await terminal.close();

  const installResult = await skills.installSkillForAgents([agentId], {
    projectRoot: context.rootDir,
  });

  if (installResult && installResult.installed.length > 0) {
    console.log(
      `\n  ${chalk.green("✔")} Installed the docker-doctor skill for ${skills.agentDisplayName(agentId)}`
    );
  }

  for (const { error } of installResult?.failed ?? []) {
    console.error(
      `\n  ${chalk.yellow("⚠")} Could not install the docker-doctor skill for ${skills.agentDisplayName(agentId)}: ${sanitizeTerminalLine(error)}`
    );
  }

  console.log(`\n  Handing off to ${skills.agentDisplayName(agentId)}...\n`);
  const launched = await actions.launchAgent(agentId, payload, context.rootDir);

  if (!launched) {
    console.log(
      `  ${chalk.yellow("⚠")} Couldn't launch ${AGENT_BINARIES[agentId]}. Here's the prompt instead:`
    );
    printAgentPrompt(payload);
  }
};

// Returns false when a post-scan step failed, so the caller can fold that into
// the process exit code.
export const runPostScanSteps = async (
  context: PostScanContext,
  terminal: QuestionTerminal,
  actions: PostScanActions = DEFAULT_ACTIONS
): Promise<boolean> => {
  try {
    const addGhActions = await askConfirm(
      "Add Docker Doctor to GitHub Actions?",
      terminal
    );

    if (addGhActions) {
      const status = await actions.scaffoldActionWorkflow({
        actionRef: ACTION_REF,
        confirmOverwrite: async () =>
          await askConfirm(
            `A ${WORKFLOW_RELATIVE_PATH} already exists. Overwrite it?`,
            terminal
          ),
        rootDir: context.rootDir,
      });

      if (status === "kept") {
        console.log(
          `\n  ${chalk.yellow("⚠")} Kept your existing ${chalk.cyan(WORKFLOW_RELATIVE_PATH)}.`
        );
      } else {
        console.log(
          `\n  ${chalk.green("✨")} ${status === "updated" ? "Updated" : "Created"} ${chalk.cyan(WORKFLOW_RELATIVE_PATH)}!`
        );
        console.log(
          `    Every pull request gets a scan and a sticky summary comment — advisory by default.`
        );
        console.log(
          `    Inputs and gating: ${chalk.cyan("https://docker-doctor.vercel.app/docs/guides/github-actions")}`
        );
      }
    }

    if (context.diagnostics.length === 0) {
      return true;
    }

    await runAgentHandoff(context, terminal, actions);

    return true;
  } catch (error: unknown) {
    if (error instanceof PromptClosedError) {
      if (error.notice !== null) {
        console.log(`\n  ${chalk.yellow("⚠")} ${error.notice}`);
      }

      return true;
    }

    // Anything else caught here is a failed write: the workflow scaffold or
    // .docker-doctor/. Say so — a silent no-op after the user said "yes" is
    // worse than the error.
    const msg = error instanceof Error ? error.message : String(error);
    console.error(
      `\n  ${chalk.yellow("⚠")} Post-scan step failed: ${sanitizeTerminalLine(msg)}`
    );

    return false;
  }
};
