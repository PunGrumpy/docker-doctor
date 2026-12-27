import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import marketplace from "../.claude-plugin/marketplace.json" with { type: "json" };
import claude from "../.claude-plugin/plugin.json" with { type: "json" };
import cursor from "../.cursor-plugin/plugin.json" with { type: "json" };
import { allRules } from "../packages/core/src/index";

// Checks what the agent skills, the kit's context file and the plugin
// manifests name against the code: flags, subcommands, rules, categories,
// files and doc pages.
const ROOT = path.join(import.meta.dir, "..");
const CLI = path.join(ROOT, "packages/docker-doctor/src/cli.ts");
const DOCS_URL = "https://docker-doctor.vercel.app/docs/";

const read = (file: string): string =>
  fs.readFileSync(path.join(ROOT, file), "utf-8");

const skillNames = fs.readdirSync(path.join(ROOT, "skills")).toSorted();

const skillFiles = [
  ...new Bun.Glob("skills/**/*.md").scanSync({ cwd: ROOT }),
].toSorted();

const agentFiles = [
  ...skillFiles,
  "kits/docker-doctor/docker-doctor-context.md",
];

const matches = (text: string, pattern: RegExp): string[] =>
  [...text.matchAll(pattern)].map(
    ({ groups }) => Object.values(groups ?? {})[0] ?? ""
  );

const COMMAND =
  /(?:npx (?:--yes )?@docker-doctor\/cli@latest|(?<=[`$] ?)docker-doctor) (?<args>[^`\n|;>&#)]+)/gu;

const LONG_FLAG = /(?<flag>--[a-z][a-z-]+)/gu;
const FLAG_SPAN = /`(?<flag>--[a-z][a-z-]+)`/gu;
const RULE_KEY = /(?<![\w@/.-])docker-doctor\/(?<name>[a-z][a-z0-9-]+)/gu;
const CATEGORY_HEADING = /^## \d\. (?<name>[A-Za-z]+(?: [A-Za-z]+)*)/gmu;
const PLAN_CATEGORIES = /\*\*Category:\*\* (?<names>.+)$/mu;
const RELATIVE_LINK = /\]\((?!https?:|#)(?<target>[^)#]+)/gu;

const DOCS_LINK =
  /https:\/\/docker-doctor\.vercel\.app\/docs\/(?<page>[\w/#-]+)/gu;

const HEADING = /^#+ (?<text>.+)$/gmu;
const NOT_SLUG = /[^\w -]/gu;

const UNSAFE = {
  "a fixed name in /tmp": /\/tmp\/[\w-]/u,
  "a hook that is skipped": /--no-verify|HUSKY=0/u,
  "a pipe from the network into a shell":
    /\b(?:curl|wget)\b[^\n`]*\|\s*(?:ba|z|da)?sh\b/u,
  sudo: /\bsudo\b/u,
};

const help = (...args: string[]): string => {
  const { exitCode, stdout } = Bun.spawnSync(
    [process.execPath, CLI, ...args, "--help"],
    { env: { NO_COLOR: "1", PATH: process.env.PATH ?? "" } }
  );

  expect(exitCode).toBe(0);

  return stdout.toString();
};

const scanHelp = help();
const subcommands = new Set(["install", "rules"]);

const usageOf = (first: string, second: string): string => {
  if (first === "rules") {
    return help(first, second);
  }

  return subcommands.has(first) ? help(first) : scanHelp;
};

const slug = (heading: string): string =>
  heading.toLowerCase().replaceAll(NOT_SLUG, "").trim().replaceAll(" ", "-");

const docsPageExists = (link: string): boolean => {
  const [page, anchor] = link.split("#");

  const file = [`${page}.mdx`, `${page}/index.mdx`]
    .map((name) => path.join("apps/web/content/docs", name))
    .find((name) => fs.existsSync(path.join(ROOT, name)));

  if (file === undefined) {
    return false;
  }

  return (
    anchor === undefined ||
    matches(read(file), HEADING).map(slug).includes(anchor)
  );
};

describe.each(agentFiles)("%s", (file) => {
  const text = read(file);

  test("runs the CLI with subcommands and flags it has", () => {
    for (const args of matches(text, COMMAND)) {
      const [first = "", second = ""] = args.trim().split(" ");

      const usage = usageOf(first, second);

      for (const flag of matches(args, LONG_FLAG)) {
        expect(matches(usage, LONG_FLAG)).toContain(flag);
      }

      // A word commander does not know is a directory to scan.
      if (!subcommands.has(first) && !first.startsWith("-")) {
        expect(first).toBe(".");
      }

      if (first === "rules") {
        expect(["explain", "list"]).toContain(second);
      }
    }
  });

  test("names only rules the CLI registers", () => {
    const known = new Set(allRules.map(({ key }) => key));

    const unknown = matches(text, RULE_KEY)
      .map((name) => `docker-doctor/${name}`)
      .filter((key) => !known.has(key));

    expect(unknown).toEqual([]);
  });

  test("links to files and doc pages that exist", () => {
    const missingFiles = matches(text, RELATIVE_LINK).filter(
      (target) => !fs.existsSync(path.resolve(ROOT, path.dirname(file), target))
    );

    const missingPages = matches(text, DOCS_LINK)
      .filter((page) => !page.endsWith("/"))
      .filter((page) => !docsPageExists(page));

    expect(missingFiles).toEqual([]);
    expect(missingPages).toEqual([]);
  });

  test.each(Object.entries(UNSAFE))(
    "does not tell an agent to use %s",
    (_, pattern) => {
      expect(text).not.toMatch(pattern);
    }
  );
});

test("the reference checks find something to check", () => {
  const text = agentFiles.map(read).join("\n");

  for (const pattern of [COMMAND, RULE_KEY, RELATIVE_LINK, DOCS_LINK]) {
    expect(matches(text, pattern).length).toBeGreaterThan(0);
  }

  expect(text).toContain(DOCS_URL);
});

test("the skills that describe a scan quote only flags the scan has", () => {
  const flags = skillFiles
    .filter((file) => !file.startsWith("skills/docker-author/"))
    .flatMap((file) => matches(read(file), FLAG_SPAN));

  expect(flags.length).toBeGreaterThan(0);
  expect(
    flags.filter((flag) => !matches(scanHelp, LONG_FLAG).includes(flag))
  ).toEqual([]);
});

test("the docker-doctor skill names the node the kit ships", () => {
  const [named = ""] = matches(
    read("skills/docker-doctor/SKILL.md"),
    /kit ships one at `(?<file>[^`]+)`/gu
  );

  const dockerfile = read("kits/docker-doctor/docker-doctor.dockerfile");

  expect(matches(dockerfile, /^exec (?<file>\S+)/gmu)).toEqual([named]);
  expect(matches(dockerfile, /^COPY --from=node \S+ (?<file>\S+)$/gmu)).toEqual(
    [named]
  );
});

test("the docker-author tables map each default to rules that exist", () => {
  const known = new Set(
    allRules.map(({ key }) => key.slice("docker-doctor/".length))
  );

  const named = read("skills/docker-author/SKILL.md")
    .split("\n")
    .filter((line) => line.startsWith("| **"))
    .flatMap((row) =>
      matches(row.split(" | ").at(-1) ?? "", /`(?<rule>[^`]+)`/gu)
    );

  expect(named.length).toBeGreaterThan(0);
  expect(named.filter((name) => !known.has(name))).toEqual([]);
});

test("improve-docker audits every rule category", () => {
  const categories = [
    ...new Set(allRules.map(({ category }) => category)),
  ].toSorted();

  expect(
    matches(
      read("skills/improve-docker/references/audit.md"),
      CATEGORY_HEADING
    ).toSorted()
  ).toEqual(categories);

  expect(
    PLAN_CATEGORIES.exec(
      read("skills/improve-docker/references/plan-template.md")
    )
      ?.groups?.names?.split(" | ")
      .toSorted()
  ).toEqual(categories);
});

describe("plugin manifests", () => {
  test("agree on the plugin and match the install lines", () => {
    const [plugin] = marketplace.plugins;
    const install = `/plugin install ${plugin.name}@${marketplace.name}`;

    expect(claude.name).toBe(plugin.name);
    expect(cursor.name).toBe(plugin.name);
    expect(claude.description).toBe(plugin.description);
    expect(claude.repository).toBe(cursor.repository);
    expect(claude.homepage).toBe(cursor.homepage);

    for (const file of [
      "README.md",
      "packages/docker-doctor/README.md",
      "apps/web/content/docs/guides/coding-agents.mdx",
    ]) {
      expect(read(file)).toContain(install);

      expect(read(file)).toContain(
        `/plugin marketplace add ${claude.repository.slice("https://github.com/".length)}`
      );
    }
  });

  test("point at files that exist and describe every skill", () => {
    expect(
      fs.existsSync(
        path.join(ROOT, marketplace.plugins[0].source, ".claude-plugin")
      )
    ).toBe(true);
    expect(fs.existsSync(path.join(ROOT, cursor.logo))).toBe(true);

    for (const name of skillNames) {
      expect(claude.description).toContain(name);
      expect(read(`skills/${name}/SKILL.md`)).toContain(`\nname: ${name}\n`);
    }
  });

  test("carry the version of the skills", () => {
    for (const name of skillNames) {
      expect(read(`skills/${name}/SKILL.md`)).toContain(
        `\nversion: "${cursor.version}"\n`
      );
    }
  });
});
