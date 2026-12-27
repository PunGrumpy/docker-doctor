import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import type { SkillAgentType } from "agent-install";
import {
  SKILL_MANIFEST_FILE,
  getCanonicalSkillsDir,
  getSkillAgentConfig,
  getSkillAgentDir,
  isUniversalSkillAgent,
} from "agent-install";

import { isWriteContained } from "../contained-path";
import { replaceDirectory } from "../replace-atomically";
import { findRepositoryRoot } from "../workflow-scaffold";

// cli.ts loads this module with import() when `install` or the post-scan
// handoff needs it, so a plain scan never pays for agent-install.
export {
  detectInstalledSkillAgents,
  getSkillAgentTypes,
  isSkillAgentType,
} from "agent-install";

export const agentDisplayName = (agent: SkillAgentType): string =>
  getSkillAgentConfig(agent).displayName;

const moduleDir = import.meta.dirname;

// The published package ships the skill at <package root>/skill (copied from
// skills/docker-doctor at build time); when running from the repo the source
// itself is the fallback. Returns null when neither exists.
export const getSkillSourceDirectory = (): string | null => {
  const candidates = [
    // dist/cli.mjs → package root/skill/docker-doctor
    path.resolve(moduleDir, "../skill/docker-doctor"),
    // src/agents/*.ts in the monorepo → repo root/skills/docker-doctor
    path.resolve(moduleDir, "../../../../skills/docker-doctor"),
  ];

  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, SKILL_MANIFEST_FILE))) {
      return candidate;
    }
  }

  return null;
};

const SKILL_NAME = "docker-doctor";

interface InstallOptions {
  global?: boolean;
  projectRoot: string;
}

interface SkillInstallResult {
  failed: { agent: SkillAgentType; error: string }[];
  installed: { agent: SkillAgentType; path: string }[];
}

const skillDirectory = (
  agent: SkillAgentType,
  { global = false, projectRoot }: InstallOptions
): string => {
  const { displayName, globalSkillsDir } = getSkillAgentConfig(agent);

  if (global && globalSkillsDir === undefined) {
    throw new Error(`${displayName} has no global skills directory`);
  }

  const skillsDirectory = isUniversalSkillAgent(agent)
    ? getCanonicalSkillsDir(global, projectRoot)
    : getSkillAgentDir(agent, { cwd: projectRoot, global });

  return path.join(skillsDirectory, SKILL_NAME);
};

const installSkill = async (
  source: string,
  target: string,
  { global = false, projectRoot }: InstallOptions
): Promise<void> => {
  if (!global) {
    const root = (await findRepositoryRoot(projectRoot)) ?? projectRoot;

    // The skill replaces whatever is at the target, a link included, so only
    // the directory around it matters.
    if (!(await isWriteContained(root, path.dirname(target)))) {
      throw new Error(
        `${path.dirname(target)} links to a place outside the project, so nothing was written there. Pass --global to install for every project.`
      );
    }
  }

  await replaceDirectory(target, async (directory) => {
    await fs.cp(source, directory, { recursive: true });
  });
};

// Copies the bundled docker-doctor skill into each agent's skills dir so the
// agent already knows the /docker-doctor triage workflow — project-level by
// default, or each agent's global dir (e.g. ~/.claude/skills; universal
// agents share ~/.agents/skills) when `global`. The whole skill is replaced at
// once, so an install that stops half way leaves the one that was there.
// Returns null when the bundled skill is missing.
export const installSkillForAgents = async (
  agents: SkillAgentType[],
  options: InstallOptions
): Promise<SkillInstallResult | null> => {
  const source = getSkillSourceDirectory();

  if (source === null) {
    return null;
  }

  // Several agents share one directory, which is written once.
  const installs = new Map<string, Promise<void>>();

  const attempts = await Promise.all(
    [...new Set(agents)].map(async (agent): Promise<SkillInstallResult> => {
      try {
        const target = skillDirectory(agent, options);

        const install =
          installs.get(target) ?? installSkill(source, target, options);

        installs.set(target, install);
        await install;

        return { failed: [], installed: [{ agent, path: target }] };
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);

        return { failed: [{ agent, error: message }], installed: [] };
      }
    })
  );

  return {
    failed: attempts.flatMap(({ failed }) => failed),
    installed: attempts.flatMap(({ installed }) => installed),
  };
};
