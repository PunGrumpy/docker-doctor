import { once } from "node:events";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import type { SkillAgentType } from "agent-install";
import {
  SKILL_MANIFEST_FILE,
  getCanonicalSkillsDir,
  getSkillAgentConfig,
  getSkillAgentDir,
  installSkillsFromSource,
  isUniversalSkillAgent,
} from "agent-install";

import { followLinks, isInside } from "../contained-path";
import { readFiles, swapDirectory } from "../replace-atomically";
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
    if (fs.existsSync(path.join(candidate, SKILL_MANIFEST_FILE))) {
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
  // The agents that `signal` cut off, in turn. `isPartial` is set for one whose
  // folder can hold a part of the new skill.
  stopped: { agent: SkillAgentType; isPartial: boolean }[];
}

interface InstallRequest extends InstallOptions {
  // Ends the installs after the one that runs.
  signal?: AbortSignal;
}

// One install takes milliseconds, so it can end first. A folder on a network
// that does not answer must not keep a person from leaving.
const LAST_INSTALL_MS = 1000;

interface Progress {
  // Set some time after a stop. No copy begins then.
  isTimeUp: boolean;
  // A swap writes everything at once, so only a copy can be cut in its middle.
  step: "check" | "copy" | "swap";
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

// Why `target` cannot be written through the links that lead to it, or null. Without a `.git` nothing says where the project ends, so a link may
// then lead anywhere.
const findLinkProblem = async (
  target: string,
  { global = false, projectRoot }: InstallOptions
): Promise<string | null> => {
  const { code, existing, real } = await followLinks(target);

  if (code === "ENOENT") {
    return `${existing} is a link to a folder that does not exist, so nothing was installed. Create that folder or remove the link.`;
  }

  if (code === "ELOOP") {
    return `${existing} is a link that leads back to itself, so nothing was installed. Remove the link.`;
  }

  const root = global ? null : await findRepositoryRoot(projectRoot);

  if (root === null || real === null) {
    return null;
  }

  const { real: realRoot } = await followLinks(root);

  return realRoot === null || isInside(realRoot, real)
    ? null
    : `${target} links to ${real}, which is outside the project, so nothing was installed. Replace the link with a folder, or pass --global to install for every project.`;
};

const refuseLinksOut = async (
  targets: string[],
  options: InstallOptions
): Promise<void> => {
  const problems = await Promise.all(
    targets.map(async (target) => await findLinkProblem(target, options))
  );

  const problem = problems.find((found) => found !== null);

  if (problem !== undefined) {
    throw new Error(problem);
  }
};

// Removes the old skill and then copies the new one, file by file. A failure
// or a kill can leave half a skill, and two runs at once can fail on each
// other. This is for a skill that cannot be swapped: one from a lower image
// layer in a container, or one in a folder that is read-only.
const copySkill = async (
  agent: SkillAgentType,
  source: string,
  names: string[],
  options: InstallOptions
): Promise<void> => {
  const target = skillDirectory(agent, options);

  try {
    await fsPromises.rm(target, { force: true, recursive: true });
  } catch {
    // What cannot be removed is written over.
  }

  // A link that is still there must not lead the new files out of the project.
  await refuseLinksOut(
    names.map((name) => path.join(target, name)),
    options
  );

  const { failed, installed } = await installSkillsFromSource({
    agents: [agent],
    cwd: options.projectRoot,
    global: options.global,
    mode: "copy",
    source,
  });

  if (installed.length === 0) {
    throw new Error(failed[0]?.error ?? `${target} could not be written`);
  }
};

// Returns false when the time was up before anything was written.
const installSkill = async (
  agent: SkillAgentType,
  source: string,
  options: InstallOptions,
  progress: Progress
): Promise<boolean> => {
  const target = skillDirectory(agent, options);
  await refuseLinksOut([path.dirname(target)], options);

  const [installed, bundled] = await Promise.all([
    followLinks(target),
    followLinks(source),
  ]);

  // Somebody linked the skill to the one in this package, so it is up to date.
  if (installed.existing === target && installed.real === bundled.real) {
    return true;
  }

  const files = readFiles(source);
  progress.step = "swap";

  if (await swapDirectory(target, files)) {
    return true;
  }

  // The swap changed nothing, and it took a few turns to say so.
  if (progress.isTimeUp) {
    return false;
  }

  progress.step = "copy";
  await copySkill(agent, source, [...files.keys()], options);

  return true;
};

interface Install {
  // Whether the skill is there, once the install or its time is over.
  end: Promise<boolean>;
  progress: Progress;
}

const startInstall = (
  agent: SkillAgentType,
  source: string,
  options: InstallOptions,
  signal: AbortSignal | undefined
): Install => {
  const progress: Progress = { isTimeUp: false, step: "check" };
  const install = installSkill(agent, source, options, progress);

  const untilTimeUp = async (stop: AbortSignal): Promise<boolean> => {
    if (!stop.aborted) {
      await once(stop, "abort");
    }

    await sleep(LAST_INSTALL_MS);
    progress.isTimeUp = true;

    return progress.step === "swap" ? await install : false;
  };

  // The race goes to the first of two that are over, so a skill that is there
  // counts however long ago the time was up.
  const end =
    signal === undefined
      ? install
      : Promise.race([install, untilTimeUp(signal)]);

  return { end, progress };
};

// Copies the bundled docker-doctor skill into each agent's skills dir so the
// agent already knows the /docker-doctor triage workflow — project-level by
// default, or each agent's global dir (e.g. ~/.claude/skills; universal
// agents share ~/.agents/skills) when `global`. The whole skill is swapped at
// once where the place allows it.
// Returns null when the bundled skill is missing.
export const installSkillForAgents = async (
  agents: SkillAgentType[],
  { signal, ...options }: InstallRequest
): Promise<SkillInstallResult | null> => {
  const source = getSkillSourceDirectory();

  if (source === null) {
    return null;
  }

  // Several agents share one directory, which is written once.
  const installs = new Map<string, Install>();

  const installFor = async (
    agent: SkillAgentType
  ): Promise<SkillInstallResult> => {
    const stopped = (isPartial: boolean): SkillInstallResult => ({
      failed: [],
      installed: [],
      stopped: [{ agent, isPartial }],
    });

    try {
      const target = skillDirectory(agent, options);
      let install = installs.get(target);

      if (install === undefined) {
        if (signal?.aborted === true) {
          return stopped(false);
        }

        install = startInstall(agent, source, options, signal);
        installs.set(target, install);
      }

      return (await install.end)
        ? { failed: [], installed: [{ agent, path: target }], stopped: [] }
        : stopped(install.progress.step === "copy");
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);

      return {
        failed: [{ agent, error: message }],
        installed: [],
        stopped: [],
      };
    }
  };

  // One at a time, because a link can lead two agents to one directory.
  const installInTurn = async (
    remaining: SkillAgentType[]
  ): Promise<SkillInstallResult[]> => {
    const [agent, ...later] = remaining;

    if (agent === undefined) {
      return [];
    }

    return [await installFor(agent), ...(await installInTurn(later))];
  };

  const attempts = await installInTurn([...new Set(agents)]);

  return {
    failed: attempts.flatMap(({ failed }) => failed),
    installed: attempts.flatMap(({ installed }) => installed),
    stopped: attempts.flatMap(({ stopped }) => stopped),
  };
};
