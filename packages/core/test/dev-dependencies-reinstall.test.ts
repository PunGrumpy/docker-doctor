import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { avoidDevDependencies } from "../src/rules/image-size";

const check = (source: string) =>
  avoidDevDependencies.check(parseDockerfile(source), "Dockerfile");

describe("avoidDevDependencies after a production reinstall", () => {
  test.each([
    "npm ci && npm run build && npm ci --omit=dev",
    "npm install && npm run build && npm install --omit=dev",
    "yarn install && yarn build && yarn install --production",
    "yarn && yarn build && yarn --production",
    "npm ci && npm run build && NODE_ENV=production npm ci",
    "npm ci && npm run build && npm ci --omit dev",
    "npm ci && npm ci --production",
    "npm ci && npm install --prod",
    "npm ci && npm ci --only=prod",
    "npm ci && npm ci --only=production",
    "npm ci && npm_config_omit=dev npm ci",
    "npm ci && npm ci --omit=dev --no-audit --no-fund --ignore-scripts",
    "npm ci; echo done; npm ci --omit=dev",
    "cd app && npm ci && npm run build && npm ci --omit=dev",
    "yarn install && yarn install --prod",
    "yarn install && yarn install --production=true",
    "yarn install && NODE_ENV=production yarn install",
  ])(
    "`%s` is silent because the last install drops dev dependencies",
    (run) => {
      expect(check(`FROM node:22\nRUN ${run}\n`)).toHaveLength(0);
    }
  );

  test.each([
    "npm ci --omit=dev && npm ci",
    "yarn install --production && yarn install",
  ])("`%s` still flags the install", (run) => {
    expect(check(`FROM node:22\nRUN ${run}\n`)).toHaveLength(1);
  });

  test("a reinstall in a later RUN leaves the earlier layer flagged", () => {
    const findings = check(
      "FROM node:22\nRUN npm ci && npm run build\nRUN npm ci --omit=dev\n"
    );

    expect(findings.map(({ line }) => line)).toEqual([2]);
  });

  test.each([
    "cd frontend && npm ci && npm run build && cd ../backend && npm ci --omit=dev",
    "npm ci && cd sub && npm ci --omit=dev",
    "npm ci && pushd sub && npm ci --omit=dev",
    "(cd frontend && npm ci && npm run build) && cd backend && npm ci --omit=dev",
    "npm ci && (cd /tmp && npm ci --omit=dev)",
    "npm ci && { npm ci --omit=dev; }",
    "npm ci && npm ci --prefix=/app/sub --omit=dev",
    "npm ci && npm ci --prefix /app/sub --omit=dev",
    "npm ci && npm ci --workspace=api --omit=dev",
    "npm ci && npm ci -w api --omit=dev",
    "yarn install && yarn install --cwd=sub --production",
    "yarn install && yarn install --cwd sub --production",
    "yarn install && yarn install --modules-folder /opt/deps --production",
  ])(
    "`%s` still flags the install, as the reinstall may be in another directory",
    (run) => {
      expect(check(`FROM node:22\nRUN ${run}\n`)).toHaveLength(1);
    }
  );

  test.each([
    "npm ci && npm install -P",
    "npm ci && npm ci -P",
    "npm ci && npm ci -p",
    "npm ci && npm ci --production=false",
    "yarn install && yarn install --omit=dev",
    "yarn install && yarn install --only=prod",
    "yarn install && yarn install --only=production",
    "yarn install && yarn install -P",
    "yarn install && yarn install -p",
    "yarn install && NODE_ENV=production yarn install --production=false",
  ])(
    "`%s` still flags the install, as that manager keeps dev packages",
    (run) => {
      expect(check(`FROM node:22\nRUN ${run}\n`)).toHaveLength(1);
    }
  );

  test.each([
    "npm ci && npm ci --omit=dev --dry-run",
    "npm ci && npm install --package-lock-only --omit=dev",
  ])(
    "`%s` still flags the install, as the reinstall leaves node_modules alone",
    (run) => {
      expect(check(`FROM node:22\nRUN ${run}\n`)).toHaveLength(1);
    }
  );

  test.each([
    "npm ci || npm ci --omit=dev",
    "[ -f yarn.lock ] && yarn install || npm ci --omit=dev",
    "npm ci && npm ci --omit=dev || true",
    "npm ci; [ -f .prod ] && npm ci --omit=dev; echo done",
    "npm ci & npm ci --omit=dev",
  ])("`%s` still flags the install, as the reinstall may not run", (run) => {
    expect(check(`FROM node:22\nRUN ${run}\n`)).toHaveLength(1);
  });

  test.each([
    "if [ -f package-lock.json ]; then npm ci && npm run build && npm ci --omit=dev; fi",
    "if [ -f package-lock.json ]; then npm ci; fi && npm ci --omit=dev",
    "if [ -f package-lock.json ]; then npm ci; else npm install; fi; npm ci --omit=dev",
    "for dir in a; do npm ci; done; npm ci --omit=dev",
  ])(
    "`%s` is silent, as the reinstall follows the install it clears",
    (run) => {
      expect(check(`FROM node:22\nRUN ${run}\n`)).toHaveLength(0);
    }
  );

  test.each([
    'if [ "$BUILD" = 1 ]; then npm ci; else npm ci --omit=dev; fi',
    "if [ -f a ]; then npm ci; elif [ -f b ]; then npm ci --omit=dev; fi",
    "npm ci; if [ -f .prod ]; then npm ci --omit=dev; fi",
  ])(
    "`%s` still flags the install, as the reinstall is in another branch",
    (run) => {
      expect(check(`FROM node:22\nRUN ${run}\n`)).toHaveLength(1);
    }
  );
});

describe("avoidDevDependencies when npm config keeps dev dependencies", () => {
  test.each([
    "ENV NPM_CONFIG_INCLUDE=dev\nRUN npm ci && npm ci --omit=dev",
    "ENV npm_config_production=false\nRUN npm ci && npm ci --omit=dev",
    "RUN npm ci && NPM_CONFIG_INCLUDE=dev npm ci --omit=dev",
    "RUN npm ci && NPM_CONFIG_PRODUCTION=false npm ci --omit=dev",
    "RUN npm ci && export npm_config_include=dev && npm ci --omit=dev",
    "RUN npm ci && npm config set include dev && npm ci --omit=dev",
    "RUN npm ci && npm config set production=false && npm ci --omit=dev",
    "RUN npm ci && NPM_CONFIG_PRODUCTION=false NODE_ENV=production npm ci",
  ])("`%s` still flags the install", (lines) => {
    expect(check(`FROM node:22\n${lines}\n`)).toHaveLength(1);
  });
});

describe("avoidDevDependencies in a heredoc RUN", () => {
  test("a shell heredoc that runs npm ci is flagged", () => {
    expect(
      check("FROM node:22\nRUN <<EOF\nset -e\nnpm ci\nnpm run build\nEOF\n")
    ).toHaveLength(1);
  });

  test("an export on an earlier body line reaches the install", () => {
    expect(
      check(
        "FROM node:22\nRUN <<EOF\nexport NODE_ENV=production\nnpm ci\nEOF\n"
      )
    ).toHaveLength(0);
  });

  test("a production reinstall on a later body line clears the install", () => {
    expect(
      check(
        "FROM node:22\nRUN <<EOF\nnpm ci\nnpm run build\nnpm ci --omit=dev\nEOF\n"
      )
    ).toHaveLength(0);
  });

  test("a heredoc that cat writes to a file is data", () => {
    expect(
      check("FROM node:22\nRUN cat <<EOF > notes.txt\nnpm ci\nEOF\n")
    ).toHaveLength(0);
  });

  test("a heredoc whose command follows the opener is data for cat", () => {
    expect(
      check("FROM node:22\nRUN <<EOF cat > notes.txt\nnpm ci\nEOF\n")
    ).toHaveLength(0);
  });

  test.each(["sh", "bash -e"])(
    "a heredoc that `%s` after the opener reads is a script",
    (shell) => {
      expect(
        check(`FROM node:22\nRUN <<EOF ${shell}\nnpm ci\nEOF\n`)
      ).toHaveLength(1);
    }
  );

  test("an install in one branch of an if is flagged despite the other", () => {
    expect(
      check(
        'FROM node:22\nRUN <<EOF\nif [ "$BUILD" = "1" ]; then npm ci; else npm ci --omit=dev; fi\nEOF\n'
      )
    ).toHaveLength(1);
  });
});
