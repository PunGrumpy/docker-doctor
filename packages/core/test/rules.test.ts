import { describe, test, expect } from "bun:test";

import { parseAddArgs } from "../src/parsers/add-args";
import {
  createComposeLocator,
  parseCompose,
} from "../src/parsers/compose-parser";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import {
  combineAptUpdateInstall,
  usePipefail,
  PIPEFAIL_SETTING_RE,
  absoluteWorkdir,
  avoidRunCd,
  sortMultilineArgs,
  useraddNoLogInit,
  requireHealthcheck,
  preferCopyOverAdd,
  useExecForm,
  requireLabels,
} from "../src/rules/best-practices";
import {
  noVersionKey,
  pinServiceImage,
  requireResourceLimits,
  requireRestartPolicy,
  useDependsOnCondition,
} from "../src/rules/compose";
import {
  pinModelVersion,
  undefinedModelReference,
} from "../src/rules/compose-models";
import {
  noExposedUnauthenticatedService,
  publishedOnAllInterfaces,
} from "../src/rules/compose-ports";
import {
  noBroadBindMount,
  noDockerSocketMount,
  noHostNamespaces,
  noPlaintextSecrets,
  noPrivilegedService,
  noWeakenedConfinement,
  preferReadOnlyBindMount,
} from "../src/rules/compose-security";
import {
  preferSlimBase,
  cleanPackageCache,
  avoidDevDependencies,
} from "../src/rules/image-size";
import {
  orderLayers,
  useMultiStage,
  minimizeLayers,
  useDockerignore,
} from "../src/rules/performance";
import { findProviderTokens, isSecretKey } from "../src/rules/secret-keywords";
import {
  noRootUser,
  pinImageVersion,
  noSecretsInEnv,
  noAddRemote,
} from "../src/rules/security";
import type { ComposeMapping } from "../src/types/index";
import { cpuMilliseconds, leastCpuMilliseconds, unread } from "./cpu-time";

// Reading 200,000 characters of shell takes up to a quarter of a second of processor
// time. Work that grows with the square of the length takes several seconds.
const RUN_TIME_LIMIT_MS = 1000;

// Environment keys that name a secret in part but only describe it: where it
// lives, how long it lasts, which scheme guards it. Both secrets rules skip
// them. MYSQL_RANDOM_ROOT_PASSWORD is the exception: its key is a secret key,
// and its value, a switch, is what clears it.
const descriptorEnvCases = [
  { key: "SSH_AUTH_SOCK", value: "/run/host-services/ssh-auth.sock" },
  { key: "MYSQL_RANDOM_ROOT_PASSWORD", value: "1" },
  { key: "TOKEN_TTL_SECONDS", value: "3600" },
  { key: "AUTH_DRIVER", value: "session" },
  { key: "SECRET_NAME", value: "my-app-secret" },
  { key: "PASSWORD_POLICY", value: "strict" },
  { key: "PASSWORD_MIN_LENGTH", value: "12" },
  { key: "POSTGRES_HOST_AUTH_METHOD", value: "trust" },
  { key: "ACCESS_TOKEN_EXPIRE_MINUTES", value: "30" },
  { key: "TOKEN_EXPIRY", value: "30m" },
  { key: "TOKEN_EXPIRES_IN", value: "3600" },
  { key: "TOKEN_LIMIT", value: "4096" },
  { key: "TOKEN_BUDGET", value: "1000" },
  { key: "TOKEN_COUNT", value: "8" },
  { key: "TOKEN_SIZE", value: "32" },
  { key: "MAX_TOKEN", value: "4096" },
  { key: "MIN_TOKENS", value: "16" },
];

// Keys that can hold the credential itself. A literal value stays reported.
const credentialEnvCases = [
  { key: "AUTH_HEADER", value: "FAKEheader" },
  { key: "PASSWORD_HASH", value: "FAKEhash" },
  { key: "PASSWORD_SALT", value: "FAKEsalt" },
  { key: "SECRET_KEY", value: "FAKEkey" },
  { key: "DB_PASSWORD", value: "FAKEpassword" },
  { key: "GITHUB_TOKEN", value: "FAKEtoken" },
  { key: "API_TOKEN_ID", value: "FAKEid" },
  { key: "AUTH_USER", value: "FAKEuser" },
  { key: "AUTH_DSN", value: "FAKEdsn" },
  { key: "MAX_SECRET_KEY", value: "FAKEtoken123" },
  { key: "MAX_PASSWORD", value: "FAKEtoken123" },
  { key: "MAX_API_KEY", value: "FAKEtoken123" },
  { key: "MAX_BOT_TOKEN", value: "FAKEtoken123" },
  { key: "MIN_IO_ROOT_PASSWORD", value: "FAKEtoken123" },
  { key: "DB_PASSWD", value: "FAKEpasswd" },
  { key: "GCP_CREDENTIALS", value: "FAKEcredentials" },
];

// A URL value under a key that names no secret. A literal password in its
// userinfo is reported by both secrets rules. The values are synthetic.
const urlPasswordCases = [
  { reported: true, value: "postgres://app:FAKEpw@db:5432/app" },
  { reported: true, value: "redis://:FAKEpw@redis:6379/0" },
  { reported: true, value: "amqps://guest:FAKEpw@mq" },
  { reported: true, value: "mongodb://root:FAKEpw@mongo/db?authSource=admin" },
  { reported: true, value: "https://user:FAKEpw@registry.example.com/" },
  { reported: true, value: "postgres://postgres:postgres@db" },
  { reported: true, value: "postgres://a:FAKE@pw@host" },
  { reported: true, value: "redis://:FAKE@pw@@redis:6379/0" },
  { reported: false, value: "postgres://db:5432/app" },
  { reported: false, value: "postgres://app@db" },
  {
    reported: false,
    value: "https://hooks.example.com:8443?notify=ops@example.com",
  },
  {
    reported: false,
    value: "https://docs.example.com:443#contact:me@example.com",
  },
  { reported: false, value: "postgres://app:@db" },
  { reported: false, value: "ssh://git@github.com:org/repo.git" },
  { reported: false, value: "http://localhost:3000/path?email=a@b.com" },
  {
    reported: false,
    value: "https://abcdef0123456789abcdef0123456789@o1.example.io/4",
  },
  { reported: false, value: `postgres://app:\${DB_PW}@db/app` },
  { reported: false, value: "postgres://app:$DB_PW@db/app" },
  { reported: true, value: `postgres://app:\${DB_PW:-FAKEpw}@db/app` },
  { reported: false, value: "postgres://app:#{pw}@db/app" },
  { reported: false, value: "postgres://app:{{pw}}@db/app" },
  { reported: false, value: "postgres://app:%s@db/app" },
  { reported: false, value: "postgres://app:%(pw)s@db/app" },
];

const proxyWith = (extra: ComposeMapping, image?: string) => ({
  services: {
    proxy: {
      image: image ?? "tecnativa/docker-socket-proxy:0.3.0",
      volumes: ["/var/run/docker.sock:/var/run/docker.sock:ro"],
      ...extra,
    },
  },
});

describe("Security Rules", () => {
  test("no-root-user", () => {
    const withoutUser = parseDockerfile(`
      FROM node:22-alpine
      COPY . .
    `);

    const diags1 = noRootUser.check(withoutUser, "Dockerfile");
    expect(diags1).toHaveLength(1);
    expect(diags1[0].rule).toBe("docker-doctor/no-root-user");

    const withUserNode = parseDockerfile(`
      FROM node:22-alpine
      USER node
    `);

    const diags2 = noRootUser.check(withUserNode, "Dockerfile");
    expect(diags2).toHaveLength(0);

    const multiStageWithFinalUser = parseDockerfile(`
      FROM node:22-alpine AS build
      RUN npm run build
      FROM node:22-alpine
      COPY --from=build /app/dist ./dist
      USER node
      CMD ["node", "dist/index.js"]
    `);

    expect(
      noRootUser.check(multiStageWithFinalUser, "Dockerfile")
    ).toHaveLength(0);
  });

  test("no-root-user detects user:group root spellings", () => {
    for (const user of ["root:root", "0:0", "root:0", "0:1000"]) {
      const instructions = parseDockerfile(`
        FROM node:22-alpine
        USER ${user}
      `);

      expect(noRootUser.check(instructions, "Dockerfile")).toHaveLength(1);
    }

    const nonRoot = parseDockerfile(`
      FROM node:22-alpine
      USER node:node
    `);

    expect(noRootUser.check(nonRoot, "Dockerfile")).toHaveLength(0);
  });

  test("no-root-user inherits USER from a parent stage", () => {
    // Issue #88: FROM <previous stage> inherits that stage's image config,
    // USER included, so this must not report.
    const inherited = parseDockerfile(`
      FROM debian:bookworm-slim AS base
      USER app
      FROM base AS final
      CMD ["node", "x.js"]
    `);

    expect(noRootUser.check(inherited, "Dockerfile")).toHaveLength(0);

    const twoHop = parseDockerfile(`
      FROM debian:bookworm-slim AS a
      USER app
      FROM a AS b
      FROM b AS c
      CMD ["node", "x.js"]
    `);

    expect(noRootUser.check(twoHop, "Dockerfile")).toHaveLength(0);

    // A fresh base image resets to root even if an earlier stage set USER.
    const freshBase = parseDockerfile(`
      FROM debian:bookworm-slim AS base
      USER app
      FROM debian:bookworm-slim AS final
      CMD ["node", "x.js"]
    `);

    expect(noRootUser.check(freshBase, "Dockerfile")).toHaveLength(1);

    // Inheriting a non-root USER and then switching back to root reports.
    const resetToRoot = parseDockerfile(`
      FROM debian:bookworm-slim AS base
      USER app
      FROM base AS final
      USER root
    `);

    expect(noRootUser.check(resetToRoot, "Dockerfile")).toHaveLength(1);
  });

  test("no-root-user: multi-stage runtime without USER", () => {
    const multiStageRootRuntime = parseDockerfile(`
      FROM node:22-alpine AS build
      USER node
      RUN npm run build
      FROM node:22-alpine
      COPY --from=build /app/dist ./dist
      CMD ["node", "dist/index.js"]
    `);

    const diags3 = noRootUser.check(multiStageRootRuntime, "Dockerfile");
    expect(diags3).toHaveLength(1);
  });

  test("no-root-user: DHI runtime bases default to nonroot", () => {
    const dhiRuntime = parseDockerfile(`
      FROM dhi.io/python:3.13
      COPY . .
    `);

    expect(noRootUser.check(dhiRuntime, "Dockerfile")).toHaveLength(0);

    // -dev variants keep a shell and are not assumed nonroot.
    const dhiDev = parseDockerfile(`
      FROM dhi.io/python:3.13-dev
      COPY . .
    `);

    expect(noRootUser.check(dhiDev, "Dockerfile")).toHaveLength(1);

    // An explicit USER root on a DHI base still reports.
    const dhiRoot = parseDockerfile(`
      FROM dhi.io/python:3.13
      USER root
    `);

    expect(noRootUser.check(dhiRoot, "Dockerfile")).toHaveLength(1);

    // Build in a -dev stage, run in the runtime variant.
    const multiStage = parseDockerfile(`
      FROM dhi.io/python:3.13-dev AS build
      RUN pip install -r requirements.txt
      FROM dhi.io/python:3.13
      COPY --from=build /app /app
    `);

    expect(noRootUser.check(multiStage, "Dockerfile")).toHaveLength(0);
  });

  test("no-root-user: Docker sandbox templates default to a non-root user", () => {
    for (const base of [
      "docker/sandbox-templates:claude-code",
      "docker.io/docker/sandbox-templates:shell",
      "index.docker.io/docker/sandbox-templates:latest",
    ]) {
      const instructions = parseDockerfile(`FROM ${base}\nCOPY . .`);

      expect(noRootUser.check(instructions, "Dockerfile")).toHaveLength(0);
    }

    const explicitRoot = parseDockerfile(`
      FROM docker/sandbox-templates:claude-code
      USER root
    `);

    expect(noRootUser.check(explicitRoot, "Dockerfile")).toHaveLength(1);

    const wrongName = parseDockerfile(`
      FROM docker/sandbox-template:x
      COPY . .
    `);

    expect(noRootUser.check(wrongName, "Dockerfile")).toHaveLength(1);
  });

  test("pin-image-version: scratch is not an unpinned image", () => {
    const counts = ["scratch", "SCRATCH", "Scratch"].map(
      (base) =>
        pinImageVersion.check(parseDockerfile(`FROM ${base}`), "Dockerfile")
          .length
    );

    expect(counts).toEqual([0, 0, 0]);
  });

  // A FROM refers to a stage only if that stage is declared on an earlier
  // FROM. Otherwise the name is an image.
  const stageReferenceCases = [
    { dockerfile: "FROM golang AS golang\nRUN go build", expected: 1 },
    { dockerfile: "FROM node AS NODE", expected: 1 },
    { dockerfile: "FROM builder\nFROM node:22 AS builder", expected: 1 },
    { dockerfile: "FROM node:22 AS builder\nFROM builder", expected: 0 },
    { dockerfile: "FROM golang:1.23 AS golang\nFROM golang", expected: 0 },
  ];

  test.each(stageReferenceCases)(
    "pin-image-version: $dockerfile reports $expected",
    ({ dockerfile, expected }) => {
      const diagnostics = pinImageVersion.check(
        parseDockerfile(dockerfile),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  test("pin-image-version", () => {
    const unpinned = parseDockerfile(`
      FROM node
    `);

    const diags1 = pinImageVersion.check(unpinned, "Dockerfile");
    expect(diags1).toHaveLength(1);

    const latest = parseDockerfile(`
      FROM node:latest
    `);

    const diags2 = pinImageVersion.check(latest, "Dockerfile");
    expect(diags2).toHaveLength(1);

    const pinned = parseDockerfile(`
      FROM node:22.2.0-alpine
    `);

    const diags3 = pinImageVersion.check(pinned, "Dockerfile");
    expect(diags3).toHaveLength(0);

    const registryPortUntagged = parseDockerfile(`
      FROM myregistry.example.com:5000/team/app
    `);

    expect(
      pinImageVersion.check(registryPortUntagged, "Dockerfile")
    ).toHaveLength(1);

    const stageAlias = parseDockerfile(`
      FROM node:22-alpine AS build
      FROM build
    `);

    expect(pinImageVersion.check(stageAlias, "Dockerfile")).toHaveLength(0);

    const argDriven = parseDockerfile(`
      ARG NODE_IMAGE=node:22-alpine
      FROM \${NODE_IMAGE}
    `);

    expect(pinImageVersion.check(argDriven, "Dockerfile")).toHaveLength(0);

    const digestPinned = parseDockerfile(`
      FROM node@sha256:aaaabbbbccccdddd
    `);

    expect(pinImageVersion.check(digestPinned, "Dockerfile")).toHaveLength(0);
  });

  const distrolessUserCases = [
    { base: "gcr.io/distroless/static-debian12:nonroot", expected: 0 },
    { base: "gcr.io/distroless/base-debian12:debug-nonroot", expected: 0 },
    { base: "gcr.io/distroless/nodejs22-debian12:nonroot-amd64", expected: 0 },
    { base: "gcr.io/distroless/static-debian12:latest", expected: 1 },
    { base: "gcr.io/distroless/static-debian12:debug", expected: 1 },
    { base: "example.com/distroless/static:nonroot", expected: 1 },
  ];

  test.each(distrolessUserCases)(
    "no-root-user: FROM $base reports $expected",
    ({ base, expected }) => {
      const diagnostics = noRootUser.check(
        parseDockerfile(`FROM ${base}\nENTRYPOINT ["/app"]`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  test("no-root-user: USER root after a distroless nonroot base still reports", () => {
    const overridden = parseDockerfile(`
      FROM gcr.io/distroless/static-debian12:nonroot
      USER root
    `);

    expect(noRootUser.check(overridden, "Dockerfile")).toHaveLength(1);
  });

  test("no-secrets-in-env", () => {
    const withSecret = parseDockerfile(`
      ENV DB_PASSWORD=my-secret-pass
    `);

    const diags = noSecretsInEnv.check(withSecret, "Dockerfile");
    expect(diags).toHaveLength(1);

    const withSpaceSecret = parseDockerfile(`
      ENV DB_PASSWORD my-secret-pass
    `);

    const diagsSpace = noSecretsInEnv.check(withSpaceSecret, "Dockerfile");
    expect(diagsSpace).toHaveLength(1);

    const withSpaceNormal = parseDockerfile(`
      ENV NORMAL_VAR my-value
    `);

    const diagsSpaceNormal = noSecretsInEnv.check(
      withSpaceNormal,
      "Dockerfile"
    );

    expect(diagsSpaceNormal).toHaveLength(0);

    const argPassthrough = parseDockerfile(`
      ARG API_KEY
      ENV API_KEY=\${API_KEY}
    `);

    expect(noSecretsInEnv.check(argPassthrough, "Dockerfile")).toHaveLength(0);

    const multipleNormalVars = parseDockerfile(`
      ENV NODE_ENV=production PORT=3000
    `);

    expect(noSecretsInEnv.check(multipleNormalVars, "Dockerfile")).toHaveLength(
      0
    );

    const awsSecretKey = parseDockerfile(`
      ENV AWS_SECRET_ACCESS_KEY=AKIAIOSFODNN7EXAMPLE
    `);

    expect(noSecretsInEnv.check(awsSecretKey, "Dockerfile")).toHaveLength(1);

    const apiKey = parseDockerfile(`
      ENV API_KEY=not-a-real-secret
    `);

    expect(noSecretsInEnv.check(apiKey, "Dockerfile")).toHaveLength(1);
  });

  test("no-secrets-in-env: AUTHOR is not a secret", () => {
    const authorNotSecret = parseDockerfile(`
      ENV AUTHOR=grumpy
    `);

    expect(noSecretsInEnv.check(authorNotSecret, "Dockerfile")).toHaveLength(0);
  });

  test("no-secrets-in-env: OAUTH_ISSUER_URL is not a secret", () => {
    const oauthUrlNotSecret = parseDockerfile(`
      ENV OAUTH_ISSUER_URL=https://example.com
    `);

    expect(noSecretsInEnv.check(oauthUrlNotSecret, "Dockerfile")).toHaveLength(
      0
    );
  });

  test("no-secrets-in-env: credential-free URLs are endpoints, not secrets", () => {
    const authUrl = parseDockerfile(`
      ENV AUTH_URL=http://auth:8080
      ENV TOKEN_ENDPOINT=https://id.example.com/oauth/token
    `);

    expect(noSecretsInEnv.check(authUrl, "Dockerfile")).toHaveLength(0);

    const urlWithUserinfo = parseDockerfile(`
      ENV DB_PASSWORD_URL=postgres://app:hunter2@db/app
    `);

    expect(noSecretsInEnv.check(urlWithUserinfo, "Dockerfile")).toHaveLength(1);
  });

  test("no-secrets-in-env: PGPASSWORD, APIKEY and PAT spellings", () => {
    const spellings = parseDockerfile(`
      ENV PGPASSWORD=hunter2
      ENV OPENAI_APIKEY=sk-proj-abc
      ENV GITHUB_PAT=ghp_abc
      ENV PATH=/usr/local/bin:/usr/bin
      ENV LOG_PATTERN=json
    `);

    const diags = noSecretsInEnv.check(spellings, "Dockerfile");
    expect(diags.map((d) => d.message)).toEqual<unknown[]>([
      expect.stringContaining("'PGPASSWORD'"),
      expect.stringContaining("'OPENAI_APIKEY'"),
      expect.stringContaining("'GITHUB_PAT'"),
    ]);
  });

  const quotedSecretCases = [
    { expected: 0, line: 'ARG GITHUB_TOKEN=""' },
    { expected: 0, line: "ENV API_KEY=''" },
    { expected: 0, line: 'ENV DB_PASSWORD ""' },
    { expected: 1, line: 'ENV API_KEY="abc123"' },
    { expected: 1, line: "ENV API_KEY=abc123" },
    { expected: 0, line: 'ENV API_KEY="$SECRET"' },
    { expected: 0, line: "ENV POSTGRES_PASSWORD_FILE=/run/secrets/pg" },
    { expected: 0, line: "ENV DB_PASSWORD_FILE /run/secrets/db" },
    { expected: 0, line: "ENV JWT_PRIVATE_KEY_PATH=/etc/keys/jwt.pem" },
    { expected: 1, line: "ENV DB_PASSWORD_URL=postgres://app:hunter2@db/app" },
    { expected: 0, line: "ENV AUTH_ENABLED=true" },
    { expected: 0, line: 'ENV AUTH_ENABLED="False"' },
    { expected: 0, line: "ENV MYSQL_ALLOW_EMPTY_PASSWORD=yes" },
    { expected: 1, line: "ENV PGPASSWORD=truest" },
    { expected: 0, line: "ENV DB_PASSWORD=1" },
    { expected: 0, line: 'ENV DB_PASSWORD="0"' },
    { expected: 1, line: "ENV DB_PASSWORD=2" },
    { expected: 1, line: "ENV DB_PASSWORD=10" },
    { expected: 1, line: "ENV DB_PASSWORD=01" },
  ];

  test.each(quotedSecretCases)(
    "no-secrets-in-env: $line reports $expected",
    ({ expected, line }) => {
      const diagnostics = noSecretsInEnv.check(
        parseDockerfile(line),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  test.each(descriptorEnvCases)(
    "no-secrets-in-env: ENV $key=$value describes a secret, it is not one",
    ({ key, value }) => {
      const diagnostics = noSecretsInEnv.check(
        parseDockerfile(`ENV ${key}=${value}`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(0);
    }
  );

  test.each(credentialEnvCases)(
    "no-secrets-in-env: ENV $key=$value is still reported",
    ({ key, value }) => {
      const diagnostics = noSecretsInEnv.check(
        parseDockerfile(`ENV ${key}=${value}`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0].message).toContain(`'${key}'`);
    }
  );

  test("no-secrets-in-env: a credential key that names a file is not a secret", () => {
    const dockerfile = parseDockerfile(`
      ENV GOOGLE_APPLICATION_CREDENTIALS=/run/secrets/gcp.json
      ARG DB_PASSWD=/run/secrets/db
    `);

    expect(noSecretsInEnv.check(dockerfile, "Dockerfile")).toHaveLength(0);
  });

  test("no-secrets-in-env: ARG and the space form skip descriptors too", () => {
    const dockerfile = parseDockerfile(`
      ARG TOKEN_TTL_SECONDS=3600
      ENV AUTH_DRIVER session
      ENV SECRET_NAME=my-app-secret PASSWORD_POLICY=strict
    `);

    expect(noSecretsInEnv.check(dockerfile, "Dockerfile")).toHaveLength(0);
  });

  test.each(urlPasswordCases)(
    "no-secrets-in-env: ENV DATABASE_URL=$value reports $reported",
    ({ reported, value }) => {
      const diagnostics = noSecretsInEnv.check(
        parseDockerfile(`ENV DATABASE_URL="${value}"`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(reported ? 1 : 0);
    }
  );

  test("no-secrets-in-env: a URL password is reported in every ENV and ARG form", () => {
    const dockerfile = parseDockerfile(`
      FROM node:22-slim
      ENV DATABASE_URL=postgres://app:FAKEpw@db:5432/app
      ENV REDIS_URL redis://:FAKEpw@redis
      ARG NPM_REGISTRY=https://user:FAKEpw@registry.example.com/
      ENV PORT=3000 AMQP_URI=amqps://guest:FAKEpw@mq
      ENV OK_URL=postgres://db:5432/app
    `);

    const diagnostics = noSecretsInEnv.check(dockerfile, "Dockerfile");

    expect(diagnostics.map((d) => d.line)).toEqual([3, 4, 5, 6]);
    expect(diagnostics.map((d) => d.severity)).toEqual([
      "error",
      "error",
      "error",
      "error",
    ]);
    expect(diagnostics[3].message).toContain("'AMQP_URI'");

    for (const diagnostic of diagnostics) {
      expect(diagnostic.message).not.toContain("FAKEpw");
      expect(diagnostic.help).not.toContain("FAKEpw");
    }
  });

  test("no-secrets-in-env: a *_FILE key that holds a URL is a pointer, not a secret", () => {
    const dockerfile = parseDockerfile(
      "ENV DATABASE_URL_FILE=postgres://app:FAKEpw@db/app"
    );

    expect(noSecretsInEnv.check(dockerfile, "Dockerfile")).toHaveLength(0);
  });

  test("no-add-remote", () => {
    const remoteAdd = parseDockerfile(`
        ADD https://example.com/file.txt /app/
      `);

    const diags1 = noAddRemote.check(remoteAdd, "Dockerfile");
    expect(diags1).toHaveLength(1);

    const localArchiveWithChown = parseDockerfile(`
      ADD --chown=node:node local-archive.tar.gz /app/
    `);

    expect(noAddRemote.check(localArchiveWithChown, "Dockerfile")).toHaveLength(
      0
    );
  });

  test("no-add-remote: a download verified with --checksum is clean", () => {
    const verified = parseDockerfile(`
      ADD --checksum=sha256:24454f830cdb571e2c4ad15481119c43b3cafd48dd869a9b2945d1036d1dc68d https://example.com/tool.tar.gz /tmp/
    `);

    expect(noAddRemote.check(verified, "Dockerfile")).toHaveLength(0);

    const verifiedWithChown = parseDockerfile(`
      ADD --chown=node:node --checksum=sha256:24454f830cdb571e2c4ad15481119c43b3cafd48dd869a9b2945d1036d1dc68d https://example.com/tool /usr/local/bin/tool
    `);

    expect(noAddRemote.check(verifiedWithChown, "Dockerfile")).toHaveLength(0);
  });

  const addSourceFormCases = [
    { args: "https://example.com/x.tar.gz /opt/", copy: 0, remote: 1 },
    { args: '"https://example.com/x.tar.gz" /opt/', copy: 0, remote: 1 },
    { args: "'https://example.com/x.tar.gz' /opt/", copy: 0, remote: 1 },
    { args: '["https://example.com/x.tar.gz", "/opt/"]', copy: 0, remote: 1 },
    { args: '[ "https://example.com/f" , "/opt/f" ]', copy: 0, remote: 1 },
    { args: '--chown=a:b "https://example.com/f" /opt/', copy: 0, remote: 1 },
    {
      args: '--chown=a:b ["https://example.com/f", "/opt/"]',
      copy: 0,
      remote: 1,
    },
    {
      args: '--checksum=sha256:0123 "https://example.com/tool" /usr/bin/tool',
      copy: 0,
      remote: 0,
    },
    {
      args: '--checksum=sha256:0123 ["https://example.com/tool", "/usr/bin/tool"]',
      copy: 0,
      remote: 0,
    },
    {
      args: "--checksum=sha256:0123 https://example.com/tool /bin/t",
      copy: 0,
      remote: 0,
    },
    { args: "requirements.txt /opt/", copy: 1, remote: 0 },
    { args: '"requirements.txt" /opt/', copy: 1, remote: 0 },
    { args: '["requirements.txt", "/opt/"]', copy: 1, remote: 0 },
    { args: '"rootfs.tar.gz" /', copy: 0, remote: 0 },
    { args: '["rootfs.tar.gz", "/"]', copy: 0, remote: 0 },
    { args: '"my files.tar.gz" /opt/', copy: 0, remote: 0 },
    { args: "ftp://example.com/x.tar.gz /opt/", copy: 0, remote: 0 },
    {
      args: "git@github.com:moby/buildkit.git#v0.14.1:docs /src/",
      copy: 0,
      remote: 1,
    },
    {
      args: '["git@github.com:moby/buildkit.git", "/src/"]',
      copy: 0,
      remote: 1,
    },
    {
      args: "--keep-git-dir=true git@github.com:moby/buildkit.git /src/",
      copy: 0,
      remote: 1,
    },
    {
      args: "ssh://git@github.com/moby/buildkit.git /src/",
      copy: 0,
      remote: 1,
    },
    { args: "HTTPS://example.com/x.tar.gz /opt/", copy: 0, remote: 0 },
    { args: "GIT@github.com:moby/buildkit.git /src/", copy: 0, remote: 1 },
    { args: "backup@2026-01-01:12.tar /opt/", copy: 0, remote: 1 },
    {
      args: "--checksum=be1f38e git@github.com:moby/buildkit.git#v0.26.2 /src/",
      copy: 0,
      remote: 0,
    },
    {
      args: "--checksum=be1f38e https://github.com/moby/buildkit.git#v0.26.2 /",
      copy: 0,
      remote: 0,
    },
    { args: "notes@2026.txt /opt/", copy: 1, remote: 0 },
    { args: "--unpack=false archive.tar.zst /opt/", copy: 1, remote: 0 },
    {
      args: '--chown=node:node --unpack=false ["app.tar.gz", "/opt/"]',
      copy: 1,
      remote: 0,
    },
    { args: "--unpack=true archive.tar.zst /opt/", copy: 0, remote: 0 },
    {
      args: "--unpack=FALSE file.txt archive.tar.zst /opt/",
      copy: 1,
      remote: 0,
    },
    {
      args: "file.txt git@github.com:moby/buildkit.git /src/",
      copy: 0,
      remote: 1,
    },
    {
      args: "./local.txt https://example.com/tool.tgz /opt/",
      copy: 0,
      remote: 1,
    },
    {
      args: '["./local.txt", "https://example.com/tool.tgz", "/opt/"]',
      copy: 0,
      remote: 1,
    },
    {
      args: "https://example.com/a https://example.com/b /opt/",
      copy: 0,
      remote: 1,
    },
    { args: "https://example.com/tool.tgz", copy: 0, remote: 0 },
    { args: "file.txt archive.tar.zst /opt/", copy: 0, remote: 0 },
    { args: "a.txt b.txt /opt/", copy: 1, remote: 0 },
    { args: "[]", copy: 0, remote: 0 },
  ];

  test.each(addSourceFormCases)(
    "ADD $args reports $remote for no-add-remote and $copy for prefer-copy-over-add",
    ({ args, copy, remote }) => {
      const instructions = parseDockerfile(`ADD ${args}`);

      expect(noAddRemote.check(instructions, "Dockerfile")).toHaveLength(
        remote
      );
      expect(preferCopyOverAdd.check(instructions, "Dockerfile")).toHaveLength(
        copy
      );
    }
  );

  const hostileAddArgs = [
    "--a ".repeat(50_000),
    "--".repeat(100_000),
    `${"--a ".repeat(40_000)}"https://example.com/x`,
    '"'.repeat(200_000),
    "[".repeat(200_000),
    `["${"a".repeat(200_000)}`,
  ];

  test.each(hostileAddArgs)(
    "ADD arguments of 200,000 hostile characters are split in under 50 ms",
    (args) => {
      const milliseconds = leastCpuMilliseconds(() => {
        parseAddArgs(args);
      });

      expect(milliseconds).toBeLessThan(50);
    }
  );

  test("no-add-remote: names the first remote source of many", () => {
    const instructions = parseDockerfile(
      "ADD ./local.txt https://example.com/a.tgz https://example.com/b.tgz /opt/"
    );

    expect(
      noAddRemote.check(instructions, "Dockerfile").map((d) => d.message)
    ).toEqual([
      "ADD instruction downloads 'https://example.com/a.tgz' without --checksum, so nothing verifies its content.",
    ]);
  });

  test("no-add-remote: remote URL with --chown flag", () => {
    const remoteAddWithChown = parseDockerfile(`
      ADD --chown=node:node https://example.com/file.txt /app/
    `);

    expect(noAddRemote.check(remoteAddWithChown, "Dockerfile")).toHaveLength(1);
  });
});

describe("isSecretKey", () => {
  const descriptorTokens = [
    "file",
    "path",
    "dir",
    "sock",
    "socket",
    "ttl",
    "timeout",
    "seconds",
    "length",
    "minutes",
    "hours",
    "days",
    "expire",
    "expires",
    "expiry",
    "expiration",
    "limit",
    "budget",
    "count",
    "size",
    "name",
    "type",
    "mode",
    "driver",
    "method",
    "policy",
    "provider",
    "algorithm",
    "enabled",
    "disabled",
  ];

  test.each(descriptorTokens)(
    "a trailing %s token makes the key a description of the secret",
    (token) => {
      expect(isSecretKey(`DB_PASSWORD_${token.toUpperCase()}`)).toBe(false);
      expect(isSecretKey(`api-token-${token}`)).toBe(false);
      expect(isSecretKey(`auth_${token}`)).toBe(false);
    }
  );

  const holderTokens = [
    "header",
    "hash",
    "salt",
    "key",
    "value",
    "url",
    "uri",
    "dsn",
    "id",
    "user",
  ];

  test.each(holderTokens)(
    "a trailing %s token can hold the credential",
    (token) => {
      expect(isSecretKey(`DB_PASSWORD_${token.toUpperCase()}`)).toBe(true);
      expect(isSecretKey(`api-token-${token}`)).toBe(true);
      expect(isSecretKey(`auth_${token}`)).toBe(true);
    }
  );

  test("an expiry written as expires_in describes the secret", () => {
    expect(isSecretKey("ACCESS_TOKEN_EXPIRES_IN")).toBe(false);
    expect(isSecretKey("api-token-expire-in")).toBe(false);
  });

  test("a MAX_ or MIN_ prefix names a bound only on a count of tokens", () => {
    expect(isSecretKey("MAX_TOKEN")).toBe(false);
    expect(isSecretKey("min-token")).toBe(false);
    expect(isSecretKey("MIN_TOKENS")).toBe(false);
    expect(isSecretKey("MAX_INPUT_TOKENS")).toBe(false);
    expect(isSecretKey("MAX_PASSWORD_ATTEMPTS")).toBe(false);
    expect(isSecretKey("SERVICE_MAX_TOKEN")).toBe(true);
    expect(isSecretKey("MAXIMUM_TOKEN")).toBe(true);
  });

  const boundedSecretKeys = [
    "MAX_SECRET_KEY",
    "MAX_PASSWORD",
    "MAX_API_KEY",
    "MAX_BOT_TOKEN",
    "MIN_IO_ROOT_PASSWORD",
    "MAX_TOKEN_SECRET",
    "min-auth-token",
    "MIN_PRIVATE_KEY",
  ];

  test.each(boundedSecretKeys)(
    "a MAX_ or MIN_ prefix does not clear %s, which holds a secret",
    (key) => {
      expect(isSecretKey(key)).toBe(true);
    }
  );

  test("only the last token counts", () => {
    expect(isSecretKey("DB_NAME_PASSWORD")).toBe(true);
    expect(isSecretKey("AUTH_SOCK_TOKEN")).toBe(true);
    expect(isSecretKey("TOKEN_TYPE_ID")).toBe(true);
    expect(isSecretKey("SECRET_NAME_VALUE")).toBe(true);
  });

  test("a key without a separator before the last word stays whole", () => {
    expect(isSecretKey("PGPASSWORD")).toBe(true);
    expect(isSecretKey("TOKEN")).toBe(true);
    expect(isSecretKey("AUTH")).toBe(true);
  });
});

describe("secret key words and value shapes", () => {
  const credentialWords = [
    "master",
    "encryption",
    "signing",
    "access",
    "service",
    "admin",
    "license",
    "hmac",
    "jwt",
    "openai",
    "anthropic",
    "gemini",
    "mistral",
    "cohere",
    "groq",
    "deepseek",
    "openrouter",
    "huggingface",
    "hf",
  ];

  test("SUPABASE_SERVICE_ROLE_KEY names a secret", () => {
    expect(isSecretKey("SUPABASE_SERVICE_ROLE_KEY")).toBe(true);
  });

  test.each(credentialWords)("%s_KEY names a secret", (word) => {
    expect(isSecretKey(`${word.toUpperCase()}_KEY`)).toBe(true);
    expect(isSecretKey(`APP_${word.toUpperCase()}_KEY`)).toBe(true);
    expect(isSecretKey(`${word}-key`)).toBe(true);
  });

  test("the named keys from AI gateways are secrets", () => {
    expect(isSecretKey("LITELLM_MASTER_KEY")).toBe(true);
    expect(isSecretKey("OPENAI_KEY")).toBe(true);
    expect(isSecretKey("N8N_ENCRYPTION_KEY")).toBe(true);
  });

  const notSecretKeys = [
    "PUBLIC_KEY",
    "PRIMARY_KEY",
    "SORT_KEY",
    "ANON_KEY",
    "AWS_ACCESS_KEY_ID",
    "OPENAI_KEY_FILE",
    "OPENAI_KEY_PATH",
    "MASTER_KEYS",
    "MASTERKEY_COUNT",
  ];

  test.each(notSecretKeys)("%s does not name a secret", (key) => {
    expect(isSecretKey(key)).toBe(false);
  });

  // Words Docker's SecretsUsedInArgOrEnv build check reports.
  const buildCheckSecretKeys = [
    "DB_PASSWD",
    "PGPASSWD",
    "PWORD",
    "DB_PSW",
    "GCP_CREDENTIALS",
    "REGISTRY_CREDENTIAL",
    "credentials",
    "smtp-passwd",
  ];

  test.each(buildCheckSecretKeys)("%s names a secret", (key) => {
    expect(isSecretKey(key)).toBe(true);
  });

  const buildCheckNonSecretKeys = [
    "PATH",
    "PASSWD_FILE",
    "CREDENTIALS_FILE",
    "MAX_TOKENS",
    "PSWD",
    "UPSWING",
    "CREDENTIALING_URL",
  ];

  test.each(buildCheckNonSecretKeys)("%s does not name a secret", (key) => {
    expect(isSecretKey(key)).toBe(false);
  });

  // Frameworks ship a PUBLIC_ variable to the browser by design.
  const publicKeys = [
    "NEXT_PUBLIC_API_KEY",
    "PUBLIC_TOKEN",
    "VITE_PUBLIC_KEY",
    "PUBLIC_AUTH_SECRET",
    "stripe-public-token",
  ];

  test.each(publicKeys)("%s is public, not a secret", (key) => {
    expect(isSecretKey(key)).toBe(false);
  });

  test("public must be a whole word", () => {
    expect(isSecretKey("PUBLICATION_TOKEN")).toBe(true);
    expect(isSecretKey("REPUBLIC_API_KEY")).toBe(true);
  });

  test("ENV reports the passwd key and not the public one", () => {
    const diagnostics = noSecretsInEnv.check(
      parseDockerfile("ENV DB_PASSWD=FAKEpasswd NEXT_PUBLIC_API_KEY=pk_FAKE"),
      "Dockerfile"
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("'DB_PASSWD'");
  });

  const providerTokens = [
    { name: "OpenAI", value: `sk-${"a1".repeat(20)}` },
    {
      name: "OpenAI project",
      value: `sk-proj-${"a1".repeat(15)}_${"b".repeat(10)}`,
    },
    { name: "Hugging Face", value: `hf_${"a1".repeat(17)}` },
    { name: "GitHub", value: `ghp_${"a1".repeat(18)}` },
    { name: "GitHub app", value: `ghs_${"a1".repeat(18)}` },
    {
      name: "GitHub fine-grained",
      value: `github_pat_${"a1".repeat(11)}_${"b".repeat(30)}`,
    },
    { name: "AWS access key id", value: `AKIA${"A1".repeat(8)}` },
    { name: "AWS temporary key id", value: `ASIA${"A1".repeat(8)}` },
    { name: "Stripe", value: `sk_live_${"a1".repeat(12)}` },
    { name: "Stripe restricted", value: `rk_live_${"a1".repeat(12)}` },
    { name: "GitLab", value: `glpat-${"a1".repeat(10)}` },
    { name: "Slack bot", value: `xoxb-1234567890-${"a1".repeat(12)}` },
    { name: "Google", value: `AIza${"a1".repeat(17)}b` },
    { name: "quoted", value: `"sk-${"a1".repeat(20)}"` },
    { name: "after a header word", value: `Bearer sk-${"a1".repeat(20)}` },
  ];

  test.each(providerTokens)("$name token has a secret shape", ({ value }) => {
    expect(findProviderTokens(value)).toHaveLength(1);
  });

  const notTokens = [
    "sk-short",
    `sk-${"a1".repeat(9)}`,
    `hf_${"a1".repeat(9)}`,
    `ghp_${"a1".repeat(9)}`,
    `AKIA${"A1".repeat(7)}A`,
    `AKIA${"A1".repeat(8)}A`,
    "sk-your-openai-api-key-here",
    "sk-learn-preprocessing-pipeline",
    "sk-learn-random-forest-v1",
    "sk-20240101-checkpoint-final",
    `sk-${"x".repeat(40)}`,
    `ghp_${"x".repeat(36)}`,
    `hf_${"x".repeat(34)}`,
    `AKIA${"X".repeat(16)}`,
    `sk_test_${"a1".repeat(12)}`,
    `pk_live_${"a1".repeat(12)}`,
    `sk_live_${"x".repeat(24)}`,
    `glpat-${"x".repeat(20)}`,
    "xoxb-your-slack-bot-token-1",
    `AIza${"a1".repeat(18)}`,
    "AKIAIOSFODNN7EXAMPLE",
    `\${KEY:-sk-your-openai-api-key-here}`,
    `task-${"a1".repeat(20)}`,
    `disk-${"a1".repeat(20)}`,
    `xhf_${"a1".repeat(20)}`,
    "",
  ];

  test.each(notTokens)("%p does not have a secret shape", (value) => {
    expect(findProviderTokens(value)).toHaveLength(0);
  });

  test("a 200,000 character run finishes quickly", () => {
    const milliseconds = cpuMilliseconds(() => {
      for (const text of [
        "a".repeat(200_000),
        "sk-".repeat(70_000),
        `sk-${"a1".repeat(9)}-`.repeat(10_000),
      ]) {
        findProviderTokens(text);
      }
    });

    expect(milliseconds).toBeLessThan(1000);
  });

  test("Dockerfile ENV and ARG report a token under any key without its value", () => {
    const token = `sk-${"a1".repeat(20)}`;

    const instructions = parseDockerfile(`FROM node:22
ENV FOO=${token}
ARG BAR=${token}
ENV BAZ ${token}
ENV OPENAI_KEY=${token}
ENV MASTER_KEY=\${MASTER_KEY}
ENV BUILD_ID=sk-short
`);

    const diagnostics = noSecretsInEnv.check(instructions, "Dockerfile");

    expect(diagnostics.map((d) => d.message)).toEqual<unknown[]>([
      expect.stringContaining("ENV: 'FOO'"),
      expect.stringContaining("ARG: 'BAR'"),
      expect.stringContaining("ENV: 'BAZ'"),
      expect.stringContaining("ENV: 'OPENAI_KEY'"),
    ]);

    for (const diagnostic of diagnostics) {
      expect(diagnostic.message).not.toContain(token);
    }
  });

  test("Compose environment reports new key words and token shapes in both forms", () => {
    const token = `sk-${"a1".repeat(20)}`;

    const composeContent = {
      services: {
        gateway: {
          environment: {
            AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
            FOO: token,
            LITELLM_MASTER_KEY: "literal-master",
            OPENAI_KEY: "literal-openai",
            OPENAI_KEY_FILE: "/run/secrets/openai",
            PRIMARY_KEY: "id",
            PUBLIC_KEY: "literal-public",
            SHORT: "sk-short",
          },
        },
        worker: {
          environment: [
            `BAR=${token}`,
            "N8N_ENCRYPTION_KEY=literal-n8n",
            `OPENAI_KEY=\${OPENAI_KEY}`,
            "OPENAI_KEY",
          ],
        },
      },
    };

    const diagnostics = noPlaintextSecrets.check(composeContent, "compose.yml");

    expect(diagnostics.map((d) => d.message)).toEqual<unknown[]>([
      expect.stringContaining("'FOO'"),
      expect.stringContaining("'LITELLM_MASTER_KEY'"),
      expect.stringContaining("'OPENAI_KEY'"),
      expect.stringContaining("'BAR'"),
      expect.stringContaining("'N8N_ENCRYPTION_KEY'"),
    ]);

    for (const diagnostic of diagnostics) {
      expect(diagnostic.message).not.toContain(token);
      expect(diagnostic.message).not.toContain("literal-");
    }
  });
});

describe("Compose build args", () => {
  const token = `sk-${"a1".repeat(20)}`;

  test("a literal secret in either build.args form is reported at its line", () => {
    const source = `services:
  agent:
    build:
      context: .
      args:
        OPENAI_API_KEY: literal-openai
        NODE_VERSION: "22"
        FOO: ${token}
  worker:
    build:
      context: .
      args:
        - HF_KEY=literal-hf
        - NODE_VERSION=22
        - BAR=${token}
        - OPENAI_API_KEY
`;

    const diagnostics = noPlaintextSecrets.check(
      parseCompose(source, "compose.yml"),
      "compose.yml",
      { locate: createComposeLocator(source) }
    );

    expect(diagnostics.map((d) => d.line)).toEqual([6, 8, 13, 15]);
    expect(diagnostics.map((d) => d.message)).toEqual<unknown[]>([
      expect.stringContaining(
        "service 'agent' build args: 'OPENAI_API_KEY'. A build arg stays in the image history, so anyone who can pull the image can read it."
      ),
      expect.stringContaining("build args: 'FOO'"),
      expect.stringContaining("service 'worker' build args: 'HF_KEY'"),
      expect.stringContaining("build args: 'BAR'"),
    ]);

    for (const diagnostic of diagnostics) {
      expect(diagnostic.help).toContain("RUN --mount=type=secret");
      expect(diagnostic.message).not.toContain(token);
      expect(diagnostic.message).not.toContain("literal-");
    }
  });

  test("interpolated, descriptor and string build values are not reported", () => {
    const composeContent = {
      services: {
        api: {
          build: {
            args: {
              OPENAI_API_KEY: `\${OPENAI_API_KEY}`,
              OPENAI_KEY_FILE: "/run/secrets/openai",
              PUBLIC_KEY: "literal-public",
            },
          },
        },
        web: { build: "./web" },
        worker: { build: { args: null, context: "." } },
      },
    };

    expect(noPlaintextSecrets.check(composeContent, "compose.yml")).toEqual([]);
  });
});

describe("Performance Rules", () => {
  test("order-layers", () => {
    const badOrder = parseDockerfile(`
      FROM node:22-alpine
      COPY . .
      RUN npm install
    `);

    const diags = orderLayers.check(badOrder, "Dockerfile");
    expect(diags).toHaveLength(1);
    expect(diags[0].rule).toBe("docker-doctor/order-layers");

    const goodOrder = parseDockerfile(`
      FROM node:22-alpine
      COPY package.json package-lock.json ./
      RUN npm install
      COPY . .
    `);

    expect(orderLayers.check(goodOrder, "Dockerfile")).toHaveLength(0);
  });

  test("order-layers: correct multi-stage build", () => {
    const correctMultiStage = parseDockerfile(`
      FROM node:22-alpine AS build
      COPY . .
      RUN npm run build
      FROM node:22-alpine
      COPY package.json ./
      RUN npm ci --omit=dev
    `);

    expect(orderLayers.check(correctMultiStage, "Dockerfile")).toHaveLength(0);
  });

  test("order-layers: /usr/src path is not a copy-all", () => {
    const usrSrcPath = parseDockerfile(`
      FROM node:22-alpine
      COPY /usr/src/lib /lib
      RUN npm ci
    `);

    expect(orderLayers.check(usrSrcPath, "Dockerfile")).toHaveLength(0);
  });

  // `pip install .` installs the project itself, so it cannot move above the
  // copy of the project. It is only skipped when it fetches nothing new.
  const orderLayersAfterCopyCases = [
    { expected: 1, run: "npm install" },
    { expected: 1, run: "npm install -g pnpm@9" },
    { expected: 1, run: "pip install ." },
    { expected: 1, run: "pip install -e ." },
    { expected: 1, run: "pip install --no-cache-dir -r requirements.txt" },
    { expected: 1, run: "pip install --no-deps -r ./requirements.txt" },
    { expected: 1, run: "pip install --no-deps flask" },
    { expected: 1, run: "pip install --no-deps . flask" },
    {
      expected: 1,
      run: "pip install -r requirements.txt && pip install --no-deps .",
    },
    { expected: 1, run: "npm install -g pnpm@9 && pip install --no-deps ." },
    { expected: 0, run: "pip install --no-deps ." },
    { expected: 0, run: "pip install --no-dependencies ." },
    { expected: 0, run: "pip install --no-deps -e ." },
    { expected: 0, run: "pip install --editable . --no-deps" },
    { expected: 0, run: 'pip install --no-cache-dir --no-deps ".[dev]"' },
    { expected: 0, run: "pip install --no-deps ./packages/api" },
    { expected: 0, run: "pip install --no-deps /app" },
    { expected: 0, run: "cd /app && pip install --no-deps ." },
    {
      expected: 0,
      run: "--mount=type=cache,target=/root/.cache/pip pip install --no-deps .",
    },
  ];

  test.each(orderLayersAfterCopyCases)(
    "order-layers: COPY . . then RUN $run reports $expected",
    ({ expected, run }) => {
      const diagnostics = orderLayers.check(
        parseDockerfile(`FROM python:3.13-slim\nCOPY . .\nRUN ${run}`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  // The dependencies were installed before the copy, so the project's own
  // install fetches nothing new and stays cached with them.
  const orderLayersAfterInstallCases = [
    { expected: 0, run: "pip install ." },
    { expected: 0, run: "pip install -e ." },
    { expected: 0, run: "pip install --editable '.[dev]'" },
    { expected: 0, run: "pip install ./packages/api" },
    { expected: 1, run: "pip install flask" },
    { expected: 1, run: "pip install -r requirements.txt" },
    { expected: 1, run: "pip install -r ./requirements.txt ." },
    { expected: 1, run: "npm install -g pnpm@9" },
    { expected: 1, run: "pip install . && npm ci" },
  ];

  test.each(orderLayersAfterInstallCases)(
    "order-layers: an earlier install then COPY . . then RUN $run reports $expected",
    ({ expected, run }) => {
      const dockerfile = [
        "FROM python:3.13-slim",
        "COPY requirements.txt .",
        "RUN pip install -r requirements.txt",
        "COPY . .",
        `RUN ${run}`,
      ].join("\n");

      const diagnostics = orderLayers.check(
        parseDockerfile(dockerfile),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  // Only an earlier pip install of dependencies excuses the project install
  // after the copy. Upgrading pip, setuptools or wheel installs none, and
  // another tool's install leaves the Python dependencies uncached.
  const orderLayersEarlierInstallCases = [
    { earlier: "pip install --upgrade pip", expected: 1 },
    { earlier: "pip install -U pip setuptools wheel", expected: 1 },
    { earlier: "pip install --no-cache-dir Pip==24.0 SETUPTOOLS", expected: 1 },
    { earlier: 'pip install --upgrade "pip>=23,<25" wheel~=0.43', expected: 1 },
    { earlier: "python -m pip install --upgrade pip", expected: 1 },
    {
      earlier: "pip install --upgrade pip && pip install --upgrade setuptools",
      expected: 1,
    },
    { earlier: "pip install -r requirements.txt", expected: 0 },
    {
      earlier: "pip install --upgrade pip && pip install -r requirements.txt",
      expected: 0,
    },
    { earlier: "pip install --upgrade pip flask", expected: 0 },
    { earlier: "pip install pip --requirement=requirements.txt", expected: 0 },
    { earlier: "pip install flask", expected: 0 },
    { earlier: "pip install pipx", expected: 0 },
    { earlier: "pip install pip-tools", expected: 0 },
    { earlier: "npm ci", expected: 1 },
    { earlier: "cargo fetch", expected: 1 },
    { earlier: "pip install --upgrade pip && npm ci", expected: 1 },
    { earlier: "npm ci && pip install -r requirements.txt", expected: 0 },
  ];

  test.each(orderLayersEarlierInstallCases)(
    "order-layers: RUN $earlier then COPY . . then RUN pip install . reports $expected",
    ({ earlier, expected }) => {
      const dockerfile = [
        "FROM python:3.13-slim",
        `RUN ${earlier}`,
        "COPY . .",
        "RUN pip install .",
      ].join("\n");

      const diagnostics = orderLayers.check(
        parseDockerfile(dockerfile),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  test("order-layers: an install after the copy does not excuse the next one", () => {
    const installsAfterCopy = parseDockerfile(`
      FROM python:3.13-slim
      COPY . .
      RUN pip install flask
      RUN pip install .
    `);

    expect(orderLayers.check(installsAfterCopy, "Dockerfile")).toHaveLength(2);
  });

  test("order-layers: an install in an earlier stage does not excuse this one", () => {
    const installInOtherStage = parseDockerfile(`
      FROM python:3.13-slim AS deps
      RUN pip install flask
      FROM python:3.13-slim
      COPY . .
      RUN pip install .
    `);

    expect(orderLayers.check(installInOtherStage, "Dockerfile")).toHaveLength(
      1
    );
  });

  test("use-multi-stage", () => {
    const singleStage = parseDockerfile(`
        FROM node:22
        RUN npm run build
      `);

    const diags1 = useMultiStage.check(singleStage, "Dockerfile");
    expect(diags1).toHaveLength(1);

    const realisticMultiStage = parseDockerfile(`
      FROM node:22-alpine AS build
      RUN npm run build
      FROM node:22-alpine
      COPY --from=build /app/dist ./dist
    `);

    expect(useMultiStage.check(realisticMultiStage, "Dockerfile")).toHaveLength(
      0
    );
  });

  const buildToolCases = [
    { expected: 0, run: "apk add --no-cache make g++ python3" },
    { expected: 1, run: "make" },
    { expected: 1, run: "cd src && make install" },
    { expected: 1, run: "cmake --build ." },
    { expected: 0, run: 'echo "make it so"' },
  ];

  test.each(buildToolCases)(
    "use-multi-stage: RUN $run reports $expected",
    ({ expected, run }) => {
      const diagnostics = useMultiStage.check(
        parseDockerfile(`FROM node:22-alpine\nRUN ${run}`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  test("minimize-layers", () => {
    const consecutive = parseDockerfile(`
        RUN step1
        RUN step2
        RUN step3
      `);

    const diags1 = minimizeLayers.check(consecutive, "Dockerfile");
    expect(diags1).toHaveLength(1);

    const combinedRun = parseDockerfile(`
      FROM node:22-alpine
      RUN apt-get update && apt-get install -y git && rm -rf /var/lib/apt/lists/*
    `);

    expect(minimizeLayers.check(combinedRun, "Dockerfile")).toHaveLength(0);
  });

  test("use-dockerignore", () => {
    const copyAll = parseDockerfile(`
      FROM node:22-alpine
      COPY . .
    `);

    const diags1 = useDockerignore.check(copyAll, "Dockerfile", {
      projectFiles: ["Dockerfile"],
    });

    expect(diags1).toHaveLength(1);

    const diags2 = useDockerignore.check(copyAll, "Dockerfile", {
      projectFiles: ["Dockerfile", ".dockerignore"],
    });

    expect(diags2).toHaveLength(0);

    const copyAllWithChown = parseDockerfile(`
      FROM node:22-alpine
      COPY --chown=node:node . .
    `);

    const diags3 = useDockerignore.check(copyAllWithChown, "Dockerfile", {
      projectFiles: ["Dockerfile", ".dockerignore"],
    });

    expect(diags3).toHaveLength(0);
  });

  test("use-dockerignore ignores stage-to-stage copies", () => {
    const stageCopy = parseDockerfile(`
      FROM node:22-alpine AS build
      FROM node:22-alpine
      COPY --from=build . ./
    `);

    expect(
      useDockerignore.check(stageCopy, "Dockerfile", { projectFiles: [] })
    ).toHaveLength(0);
  });
  test("use-dockerignore only accepts an adjacent or root .dockerignore", () => {
    const instructions = parseDockerfile(`
      FROM node:22-alpine
      COPY . .
    `);

    // An unrelated .dockerignore elsewhere in the monorepo must not satisfy it.
    expect(
      useDockerignore.check(instructions, "services/api/Dockerfile", {
        projectFiles: ["services/api/Dockerfile", "services/web/.dockerignore"],
      })
    ).toHaveLength(1);

    // Adjacent to the Dockerfile is fine.
    expect(
      useDockerignore.check(instructions, "services/api/Dockerfile", {
        projectFiles: ["services/api/Dockerfile", "services/api/.dockerignore"],
      })
    ).toHaveLength(0);

    // Scan root is fine (monorepo-root build context).
    expect(
      useDockerignore.check(instructions, "services/api/Dockerfile", {
        projectFiles: ["services/api/Dockerfile", ".dockerignore"],
      })
    ).toHaveLength(0);
  });

  const perDockerfileIgnoreCases = [
    {
      expected: 0,
      file: "Dockerfile",
      projectFiles: ["Dockerfile", "Dockerfile.dockerignore"],
    },
    {
      expected: 0,
      file: "svc/api.dockerfile",
      projectFiles: ["svc/api.dockerfile", "svc/api.dockerfile.dockerignore"],
    },
    {
      expected: 1,
      file: "svc/api.dockerfile",
      projectFiles: ["svc/api.dockerfile", "svc/other.dockerfile.dockerignore"],
    },
  ];

  test.each(perDockerfileIgnoreCases)(
    "use-dockerignore: $file with $projectFiles reports $expected",
    ({ expected, file, projectFiles }) => {
      const instructions = parseDockerfile(`
      FROM node:22-alpine
      COPY . .
    `);

      expect(
        useDockerignore.check(instructions, file, { projectFiles })
      ).toHaveLength(expected);
    }
  );
});

const SERVICE_NAME_RE = /'(?<name>[^']+)'/u;

// The service each finding names, in report order.
const servicesNamed = (diags: { message: string }[]) =>
  diags.map((d) => SERVICE_NAME_RE.exec(d.message)?.groups?.name);

describe("Compose Rules", () => {
  test("no-version-key", () => {
    const composeContent = {
      services: {
        web: { image: "node:22" },
      },
      version: "3.8",
    };

    const diags = noVersionKey.check(composeContent, "compose.yml");
    expect(diags).toHaveLength(1);

    const realisticCompliant = {
      services: {
        db: { image: "postgres:16-alpine" },
        web: { image: "node:22-alpine" },
      },
    };

    expect(noVersionKey.check(realisticCompliant, "compose.yml")).toHaveLength(
      0
    );
  });

  test("compose diagnostics carry the line of the offending key", () => {
    const source = `version: "3.8"
services:
  web:
    image: node:22-alpine
    depends_on:
      - db
  db:
    image: postgres:16-alpine
    restart: unless-stopped
`;

    const composeContent = parseCompose(source, "compose.yml");
    const locate = createComposeLocator(source);
    const context = { locate };

    const versionDiags = noVersionKey.check(
      composeContent,
      "compose.yml",
      context
    );

    expect(versionDiags).toHaveLength(1);
    expect(versionDiags[0].line).toBe(1);

    const restartDiags = requireRestartPolicy.check(
      composeContent,
      "compose.yml",
      context
    );

    expect(restartDiags).toHaveLength(1);
    expect(restartDiags[0].line).toBe(3);

    const dependsDiags = useDependsOnCondition.check(
      composeContent,
      "compose.yml",
      context
    );

    expect(dependsDiags).toHaveLength(1);
    expect(dependsDiags[0].line).toBe(5);
  });

  test("compose line lookup points through a YAML merge key at the merge key", () => {
    // `depends_on` on `web` only exists via the merge key, so the finding
    // points at the `<<` line in `web`.
    const source = `x-base: &base
  depends_on:
    - db
services:
  web:
    <<: *base
    image: node:22-alpine
    restart: unless-stopped
  db:
    image: postgres:16-alpine
    restart: unless-stopped
`;

    const composeContent = parseCompose(source, "compose.yml");
    const locate = createComposeLocator(source);

    const dependsDiags = useDependsOnCondition.check(
      composeContent,
      "compose.yml",
      { locate }
    );

    expect(dependsDiags).toHaveLength(1);
    expect(dependsDiags[0].line).toBe(6);
  });

  test("compose rules still work without a locator", () => {
    const composeContent = parseCompose(
      "services:\n  web:\n    image: node:22-alpine\n",
      "compose.yml"
    );

    const diags = requireRestartPolicy.check(composeContent, "compose.yml");
    expect(diags).toHaveLength(1);
    expect(diags[0].line).toBeUndefined();
  });

  test("composeServices yields nothing for a list-shaped services map", () => {
    const composeContent = parseCompose(
      "services:\n  - web\n  - db\n",
      "compose.yaml"
    );

    expect(
      requireRestartPolicy.check(composeContent, "compose.yaml")
    ).toHaveLength(0);
  });

  test("require-resource-limits", () => {
    const composeContent = {
      services: {
        web: { image: "node:22" },
      },
    };

    const diags = requireResourceLimits.check(composeContent, "compose.yml");
    expect(diags).toHaveLength(1);

    const withLimits = {
      services: {
        web: {
          deploy: {
            resources: { limits: { cpus: "0.5", memory: "512M" } },
          },
          image: "node:22-alpine",
        },
      },
    };

    expect(requireResourceLimits.check(withLimits, "compose.yml")).toHaveLength(
      0
    );
  });

  test("require-restart-policy", () => {
    const withoutRestart = {
      services: {
        web: { image: "node:22" },
      },
    };

    const diags1 = requireRestartPolicy.check(withoutRestart, "compose.yml");
    expect(diags1).toHaveLength(1);

    const withRestart = {
      services: {
        web: { image: "node:22", restart: "always" },
      },
    };

    const diags2 = requireRestartPolicy.check(withRestart, "compose.yml");
    expect(diags2).toHaveLength(0);

    const withDeployRestartPolicy = {
      services: {
        web: {
          deploy: { restart_policy: { condition: "on-failure" } },
          image: "node:22-alpine",
        },
      },
    };

    expect(
      requireRestartPolicy.check(withDeployRestartPolicy, "compose.yml")
    ).toHaveLength(0);
  });

  test("require-restart-policy: no false positive when restart comes via merge key", () => {
    const content = `
x-base: &base
  restart: always
services:
  web:
    <<: *base
    image: nginx
    `;

    const composeContent = parseCompose(content, "compose.yml");
    const diags = requireRestartPolicy.check(composeContent, "compose.yml");
    expect(diags).toHaveLength(0);
  });

  test("a one-shot job another service waits on is not asked for a restart policy", () => {
    // The fixture from the round 7 audit (A/l23). web waits for migrate to
    // finish. Nothing waits on createbuckets, and debug is only profiled.
    const source = `services:
  web:
    image: app:1.0
    restart: unless-stopped
    deploy: {resources: {limits: {cpus: "1", memory: 1g}}}
    depends_on:
      migrate:
        condition: service_completed_successfully
  migrate:
    image: app:1.0
    command: ["./migrate"]
  createbuckets:
    image: minio/mc:RELEASE.2024-11-17T19-35-25Z
    entrypoint: ["/bin/sh","-c","mc mb local/data || true"]
  debug:
    image: busybox:1.37
    profiles: ["tools"]
    command: sleep infinity
`;

    const composeContent = parseCompose(source, "compose.yaml");

    expect(
      servicesNamed(requireRestartPolicy.check(composeContent, "compose.yaml"))
    ).toEqual(["createbuckets", "debug"]);

    // A limit on a migration job is still sound advice.
    expect(
      servicesNamed(requireResourceLimits.check(composeContent, "compose.yaml"))
    ).toEqual(["migrate", "createbuckets", "debug"]);
  });

  test("a dependency named in the short depends_on form still needs a restart policy", () => {
    const composeContent = {
      services: {
        db: { image: "postgres:17" },
        web: {
          depends_on: { db: { condition: "service_started" } },
          image: "app:1.0",
          restart: "always",
        },
        worker: { depends_on: ["db"], image: "app:1.0", restart: "always" },
      },
    };

    expect(
      requireRestartPolicy.check(composeContent, "compose.yaml")
    ).toHaveLength(1);
  });

  test("a one-shot job is recognised from the whole project", () => {
    const project = {
      services: {
        migrate: { image: "app:1.0" },
        web: {
          depends_on: {
            migrate: { condition: "service_completed_successfully" },
          },
          image: "app:1.0",
          restart: "always",
        },
      },
    };

    const overrideOnly = { services: { migrate: { image: "app:1.0" } } };

    expect(
      requireRestartPolicy.check(overrideOnly, "compose.override.yaml", {
        project,
      })
    ).toEqual([]);
  });

  test("a service with a null body is still checked", () => {
    const source =
      "services:\n  web:\n  db:\n    image: postgres:16-alpine\n    restart: unless-stopped\n";

    const composeContent = parseCompose(source, "compose.yml");

    const diags = requireRestartPolicy.check(composeContent, "compose.yml", {
      locate: createComposeLocator(source),
    });

    expect(diags).toHaveLength(1);
    expect(diags[0].message).toContain("'web'");
    expect(diags[0].line).toBe(2);

    expect(
      requireResourceLimits.check(composeContent, "compose.yml")
    ).toHaveLength(2);
  });

  test("use-depends-on-condition", () => {
    const shortForm = {
      services: {
        web: { depends_on: ["db"], image: "node:22" },
      },
    };

    const diags1 = useDependsOnCondition.check(shortForm, "compose.yml");
    expect(diags1).toHaveLength(1);

    const longForm = {
      services: {
        web: {
          depends_on: { db: { condition: "service_healthy" } },
          image: "node:22-alpine",
        },
      },
    };

    expect(useDependsOnCondition.check(longForm, "compose.yml")).toHaveLength(
      0
    );
  });
});

describe("Compose Rules — require-resource-limits", () => {
  test("service-level mem_limit / cpus satisfy the rule", () => {
    const composeContent = {
      services: {
        api: { cpus: 0.5, image: "acme/api:1.4.2", mem_limit: "512m" },
        quota: { cpu_quota: 50_000, image: "acme/worker:1.4.2" },
        unlimited: { image: "acme/web:1.4.2", mem_reservation: "256m" },
      },
    };

    const diags = requireResourceLimits.check(composeContent, "compose.yml");
    expect(diags).toHaveLength(1);
    expect(diags[0].message).toContain("'unlimited'");
  });
});

describe("Compose Rules — pin-service-image", () => {
  test("flags untagged and latest images, skips pinned/built/variable ones", () => {
    const source = `services:
  web:
    image: nginx
  cache:
    image: redis:latest
  db:
    image: postgres:16-alpine
  pinned:
    image: nginx@sha256:abc123
  built:
    build: .
    image: myapp
  templated:
    image: \${REGISTRY}/app:\${TAG}
`;

    const composeContent = parseCompose(source, "compose.yml");

    const diags = pinServiceImage.check(composeContent, "compose.yml", {
      locate: createComposeLocator(source),
    });

    expect(diags).toHaveLength(2);
    expect(diags[0].message).toContain("'web'");
    expect(diags[0].message).toContain("does not specify a tag");
    expect(diags[0].line).toBe(3);
    expect(diags[1].message).toContain("'cache'");
    expect(diags[1].message).toContain("'latest'");
    expect(diags[1].line).toBe(5);
  });

  test("works without a locator", () => {
    const diags = pinServiceImage.check(
      { services: { web: { image: "nginx" } } },
      "compose.yml"
    );

    expect(diags).toHaveLength(1);
    expect(diags[0].line).toBeUndefined();
  });
});

describe("Compose Security Rules", () => {
  test("no-privileged-service", () => {
    const source = `services:
  agent:
    image: myagent:1.0
    privileged: true
  web:
    image: nginx:1.27-alpine
`;

    const composeContent = parseCompose(source, "compose.yml");

    const diags = noPrivilegedService.check(composeContent, "compose.yml", {
      locate: createComposeLocator(source),
    });

    expect(diags).toHaveLength(1);
    expect(diags[0].message).toContain("'agent'");
    expect(diags[0].line).toBe(4);
  });

  const privilegedSpellingCases = [
    { expected: 1, value: "true" },
    { expected: 1, value: '"true"' },
    { expected: 1, value: "yes" },
    { expected: 1, value: "'yes'" },
    { expected: 1, value: "on" },
    { expected: 1, value: "Y" },
    { expected: 0, value: "false" },
    { expected: 0, value: '"false"' },
    { expected: 0, value: "no" },
    { expected: 0, value: "off" },
  ];

  test.each(privilegedSpellingCases)(
    "no-privileged-service: privileged: $value reports $expected",
    ({ expected, value }) => {
      const source = `services:
  web:
    image: nginx:1.27-alpine
    privileged: ${value}
`;

      const diagnostics = noPrivilegedService.check(
        parseCompose(source, "compose.yaml"),
        "compose.yaml",
        { locate: createComposeLocator(source) }
      );

      expect(diagnostics).toHaveLength(expected);
      expect(diagnostics.map((d) => d.line)).toEqual(expected === 1 ? [4] : []);
    }
  );

  const readOnlySpellingCases = [
    { expected: 0, value: "true" },
    { expected: 0, value: '"true"' },
    { expected: 0, value: "yes" },
    { expected: 1, value: "false" },
    { expected: 1, value: '"no"' },
  ];

  test.each(readOnlySpellingCases)(
    "prefer-read-only-bind-mount: read_only: $value reports $expected",
    ({ expected, value }) => {
      const source = `services:
  web:
    image: nginx:1.27-alpine
    volumes:
      - type: bind
        source: /opt/data
        target: /data
        read_only: ${value}
`;

      const diagnostics = preferReadOnlyBindMount.check(
        parseCompose(source, "compose.yaml"),
        "compose.yaml"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  const capAddAllCases = [
    { entry: "ALL", expected: 1 },
    { entry: "all", expected: 1 },
    { entry: "CAP_ALL", expected: 1 },
    { entry: "cap_all", expected: 1 },
    { entry: "NET_ADMIN", expected: 0 },
    { entry: "SYS_ADMIN", expected: 0 },
  ];

  test.each(capAddAllCases)(
    "no-privileged-service: cap_add $entry reports $expected as an error",
    ({ entry, expected }) => {
      const source = `services:
  web:
    image: nginx:1.27-alpine
    cap_add:
      - NET_BIND_SERVICE
      - ${entry}
`;

      const diagnostics = noPrivilegedService.check(
        parseCompose(source, "compose.yaml"),
        "compose.yaml",
        { locate: createComposeLocator(source) }
      );

      expect(diagnostics).toHaveLength(expected);
      expect(diagnostics.map((d) => d.line)).toEqual(expected === 1 ? [6] : []);
      expect(diagnostics.map((d) => d.severity)).toEqual(
        expected === 1 ? ["error"] : []
      );
    }
  );

  test("no-privileged-service: privileged and cap_add ALL report separately", () => {
    const composeContent = {
      services: {
        web: { cap_add: ["ALL"], image: "a", privileged: true },
      },
    };

    expect(
      noPrivilegedService.check(composeContent, "compose.yaml")
    ).toHaveLength(2);
  });

  test("no-privileged-service: cap_add values that are not sequences of strings do not crash", () => {
    const composeContent = {
      services: {
        mapped: { cap_add: { ALL: true }, image: "a" },
        mixed: { cap_add: [1, null, ["ALL"]], image: "b" },
        scalar: { cap_add: "ALL", image: "c" },
      },
    };

    expect(noPrivilegedService.check(composeContent, "compose.yaml")).toEqual(
      []
    );
  });

  test("no-privileged-service: privileged false or absent is clean", () => {
    const composeContent = {
      services: {
        web: { image: "nginx:1.27-alpine", privileged: false },
      },
    };

    expect(
      noPrivilegedService.check(composeContent, "compose.yml")
    ).toHaveLength(0);
  });

  const hostNamespaceKeys = ["pid", "ipc", "uts", "cgroup", "userns_mode"];

  test.each(hostNamespaceKeys)(
    "no-host-namespaces: %s: host reports one finding on its line",
    (key) => {
      const source = `services:
  agent:
    image: myagent:1.0
    ${key}: host
`;

      const diagnostics = noHostNamespaces.check(
        parseCompose(source, "compose.yaml"),
        "compose.yaml",
        { locate: createComposeLocator(source) }
      );

      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0].line).toBe(4);
      expect(diagnostics[0].message).toContain(`'agent'`);
      expect(diagnostics[0].message).toContain(`${key}: host`);
    }
  );

  test("no-host-namespaces: one finding per key", () => {
    const composeContent = parseCompose(
      "services:\n  agent:\n    pid: host\n    ipc: host\n    uts: host\n",
      "compose.yaml"
    );

    expect(
      noHostNamespaces
        .check(composeContent, "compose.yaml")
        .map((d) => d.message)
    ).toHaveLength(3);
  });

  test("no-host-namespaces: private, service and container namespaces are clean", () => {
    const composeContent = {
      services: {
        web: {
          cgroup: "private",
          image: "nginx:1.27-alpine",
          ipc: "shareable",
          network_mode: "host",
          pid: "service:db",
          userns_mode: "keep-id",
        },
        worker: {
          image: "worker:1.0",
          ipc: "service:web",
          pid: "container:db",
        },
      },
    };

    expect(noHostNamespaces.check(composeContent, "compose.yaml")).toEqual([]);
  });

  test("no-host-namespaces: values that are not strings do not crash", () => {
    const composeContent = {
      services: {
        web: { image: "nginx", ipc: ["host"], pid: true, uts: { host: 1 } },
      },
    };

    expect(noHostNamespaces.check(composeContent, "compose.yaml")).toEqual([]);
  });

  const confinementCapabilityCases = [
    { entry: "SYS_ADMIN", name: "SYS_ADMIN" },
    { entry: "CAP_SYS_ADMIN", name: "SYS_ADMIN" },
    { entry: "sys_admin", name: "SYS_ADMIN" },
    { entry: "cap_sys_admin", name: "SYS_ADMIN" },
    { entry: "SYS_MODULE", name: "SYS_MODULE" },
    { entry: "CAP_SYS_MODULE", name: "SYS_MODULE" },
    { entry: "SYS_RAWIO", name: "SYS_RAWIO" },
    { entry: "DAC_READ_SEARCH", name: "DAC_READ_SEARCH" },
    { entry: "CAP_DAC_READ_SEARCH", name: "DAC_READ_SEARCH" },
  ];

  test.each(confinementCapabilityCases)(
    "no-weakened-confinement: cap_add $entry reports",
    ({ entry }) => {
      const source = `services:
  agent:
    image: myagent:1.0
    cap_add:
      - NET_ADMIN
      - ${entry}
`;

      const diagnostics = noWeakenedConfinement.check(
        parseCompose(source, "compose.yaml"),
        "compose.yaml",
        { locate: createComposeLocator(source) }
      );

      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0].line).toBe(6);
      expect(diagnostics[0].message).toContain(`'${entry}'`);
    }
  );

  const confinementSecurityOptCases = [
    "seccomp:unconfined",
    "seccomp=unconfined",
    "apparmor:unconfined",
    "apparmor=unconfined",
    "label:disable",
    "label=disable",
    "systempaths=unconfined",
    "systempaths:unconfined",
    "SECCOMP:UNCONFINED",
  ];

  test.each(confinementSecurityOptCases)(
    "no-weakened-confinement: security_opt %s reports",
    (entry) => {
      const source = `services:
  agent:
    image: myagent:1.0
    security_opt:
      - no-new-privileges:true
      - ${entry}
`;

      const diagnostics = noWeakenedConfinement.check(
        parseCompose(source, "compose.yaml"),
        "compose.yaml",
        { locate: createComposeLocator(source) }
      );

      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0].line).toBe(6);
    }
  );

  test("no-weakened-confinement: capabilities and options services need stay clean", () => {
    const composeContent = {
      services: {
        monitor: {
          cap_add: [
            "NET_ADMIN",
            "NET_RAW",
            "SYS_PTRACE",
            "CAP_NET_BIND_SERVICE",
          ],
          image: "monitor:1.0",
          security_opt: [
            "no-new-privileges:true",
            "seccomp:./profile.json",
            "apparmor:docker-default",
            "label:type:svirt_apache_t",
            "systempaths=default",
          ],
        },
      },
    };

    expect(noWeakenedConfinement.check(composeContent, "compose.yaml")).toEqual(
      []
    );
  });

  test("no-weakened-confinement: values that are not sequences or strings do not crash", () => {
    const composeContent = {
      services: {
        mapped: {
          cap_add: { SYS_ADMIN: true },
          image: "a",
          security_opt: "seccomp:unconfined",
        },
        mixed: {
          cap_add: [1, null, ["SYS_ADMIN"]],
          image: "b",
          security_opt: [{}, true],
        },
        scalar: { cap_add: "SYS_ADMIN", image: "c" },
      },
    };

    expect(noWeakenedConfinement.check(composeContent, "compose.yaml")).toEqual(
      []
    );
  });

  test("no-docker-socket-mount: short and long volume syntax", () => {
    const source = `services:
  gateway:
    image: docker/mcp-gateway:1.0
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
  agent:
    image: myagent:1.0
    volumes:
      - type: bind
        source: /var/run/docker.sock
        target: /var/run/docker.sock
  web:
    image: nginx:1.27-alpine
    volumes:
      - ./html:/usr/share/nginx/html
`;

    const composeContent = parseCompose(source, "compose.yml");

    const diags = noDockerSocketMount.check(composeContent, "compose.yml", {
      locate: createComposeLocator(source),
    });

    expect(diags).toHaveLength(2);
    expect(diags[0].message).toContain("'gateway'");
    expect(diags[0].line).toBe(5);
    expect(diags[1].message).toContain("'agent'");
    expect(diags[1].line).toBe(9);
  });

  test("no-host-namespaces: findings follow the order of the file", () => {
    const source = `services:
  agent:
    image: my-agent:1.2.0
    pid: host
    ipc: host
`;

    const diags = noHostNamespaces.check(
      parseCompose(source, "compose.yml"),
      "compose.yml",
      { locate: createComposeLocator(source) }
    );

    expect(diags.map((d) => d.line)).toEqual([4, 5]);
  });

  test("no-docker-socket-mount: use_api_socket is reported as the socket", () => {
    const source = `services:
  a:
    image: docker/mcp-gateway:1.0
    use_api_socket: true
  b:
    image: docker/mcp-gateway:1.0
    use_api_socket: "true"
  c:
    image: docker/mcp-gateway:1.0
    use_api_socket: yes
  d:
    image: docker/mcp-gateway:1.0
    use_api_socket: false
`;

    const composeContent = parseCompose(source, "compose.yml");

    const diags = noDockerSocketMount.check(composeContent, "compose.yml", {
      locate: createComposeLocator(source),
    });

    expect(diags.map((d) => d.line)).toEqual([4, 7, 10]);
    expect(diags[0].message).toContain("use_api_socket");
    expect(diags[0].message).toContain("registry credentials");
    expect(diags[0].message).not.toContain("CVE-");
  });

  test("no-docker-socket-mount: a filtering socket proxy may mount the socket", () => {
    const images = [
      "tecnativa/docker-socket-proxy:0.3.0",
      "wollomatic/socket-proxy:1.5",
      "linuxserver/socket-proxy:latest",
      "lscr.io/linuxserver/socket-proxy:1.2",
      "docker.io/tecnativa/docker-socket-proxy@sha256:abc",
      "index.docker.io/tecnativa/docker-socket-proxy:0.3.0",
      "ghcr.io/wollomatic/socket-proxy:1.5",
    ];

    for (const image of images) {
      const composeContent = {
        services: {
          proxy: {
            image,
            volumes: ["/var/run/docker.sock:/var/run/docker.sock:ro"],
          },
        },
      };

      expect(
        noDockerSocketMount.check(composeContent, "compose.yml")
      ).toHaveLength(0);
    }
  });

  const writableProxyCases = [
    {
      extra: { environment: { CONTAINERS: 1, POST: 1 } },
      name: "POST with CONTAINERS",
      reason: "create containers",
    },
    {
      extra: { environment: { EXEC: "1", POST: "1" } },
      name: "POST with EXEC, as strings",
      reason: "run commands in containers",
    },
    {
      extra: { environment: ["POST=1", "BUILD=1"] },
      name: "POST with BUILD, in list form",
      reason: "build images",
    },
    {
      extra: { environment: { AUTH: 1, POST: 1 } },
      name: "POST with AUTH",
      reason: "registry login",
    },
    {
      extra: { environment: ["POST=1", "SECRETS=1"] },
      name: "POST with SECRETS, in list form",
      reason: "swarm secrets",
    },
    {
      extra: { environment: { POST: 1, SERVICES: 1 } },
      name: "POST with SERVICES",
      reason: "swarm services",
    },
    {
      extra: { environment: { PLUGINS: 1, POST: 1 } },
      name: "POST with PLUGINS",
      reason: "install plugins",
    },
    {
      extra: { environment: { POST: 1, SWARM: 1 } },
      name: "POST with SWARM",
      reason: "change the swarm",
    },
    {
      extra: { environment: { LIBPOD_CONTAINERS: 1, POST: 1 } },
      image: "lscr.io/linuxserver/socket-proxy:1.2",
      name: "POST with LIBPOD_CONTAINERS on the linuxserver proxy",
      reason: "Podman containers",
    },
    {
      extra: { environment: { ALLOW_ARCHIVE: 1, POST: 1 } },
      image: "linuxserver/socket-proxy:latest",
      name: "POST with ALLOW_ARCHIVE on the linuxserver proxy",
      reason: "copy files into containers",
    },
    {
      extra: { environment: { POST: 1, SERVICES: 1 } },
      image: "lscr.io/linuxserver/socket-proxy:1.2",
      name: "POST with SERVICES on the linuxserver proxy",
      reason: "swarm services",
    },
    {
      extra: { environment: { CONTAINERS: 1, POST: `\${POST:-1}` } },
      name: "POST that defaults to 1",
      reason: "create containers",
    },
    {
      extra: { environment: { CONTAINERS: 1, POST: 1 } },
      image: "lscr.io/linuxserver/socket-proxy:1.2",
      name: "the linuxserver proxy",
      reason: "create containers",
    },
    {
      extra: { command: ["-allowfrom=traefik", "-allowPOST=.*"] },
      image: "wollomatic/socket-proxy:1.8",
      name: "-allowPOST in a command list",
      reason: "-allowPOST",
    },
    {
      extra: {
        command: "-allowfrom=traefik --allowPOST=^/v1.*/containers/.*$",
      },
      image: "ghcr.io/wollomatic/socket-proxy:1.8",
      name: "--allowPOST in a command string",
      reason: "-allowPOST",
    },
    {
      extra: { command: "'-allowPOST=.*'" },
      image: "wollomatic/socket-proxy:1.8",
      name: "a quoted -allowPOST",
      reason: "-allowPOST",
    },
    {
      extra: { command: ["-allowPOST", "/v1.*/containers/create"] },
      image: "wollomatic/socket-proxy:1.8",
      name: "-allowPOST with its pattern in the next token",
      reason: "-allowPOST",
    },
    {
      extra: { command: "-allowPUT=/containers/.*/archive" },
      image: "wollomatic/socket-proxy:1.8",
      name: "-allowPUT",
      reason: "allows PUT requests",
    },
    {
      extra: { command: ["-allowfrom=traefik", "--allowDELETE=.*"] },
      image: "wollomatic/socket-proxy:1.8",
      name: "--allowDELETE",
      reason: "allows DELETE requests",
    },
    {
      extra: { environment: { SP_ALLOW_PUT: ".*" } },
      image: "wollomatic/socket-proxy:1.8",
      name: "SP_ALLOW_PUT",
      reason: "SP_ALLOW_PUT",
    },
    {
      extra: { environment: ["SP_ALLOW_DELETE_1=/containers/.*"] },
      image: "wollomatic/socket-proxy:1.8",
      name: "a numbered SP_ALLOW_DELETE",
      reason: "SP_ALLOW_DELETE",
    },
    {
      extra: { environment: { SP_ALLOW_POST: ".*" } },
      image: "wollomatic/socket-proxy:1.8",
      name: "SP_ALLOW_POST",
      reason: "SP_ALLOW_POST",
    },
    {
      extra: { environment: ["SP_ALLOW_POST_2=/containers/create"] },
      image: "wollomatic/socket-proxy:1.8",
      name: "a numbered SP_ALLOW_POST",
      reason: "SP_ALLOW_POST",
    },
    {
      extra: { environment: { CONTAINERS: 1 }, ports: ["2375:2375"] },
      name: "a port published with a host port",
      reason: "publishes its port on every interface",
    },
    {
      extra: { ports: ["2375"] },
      name: "a port published with no host port",
      reason: "publishes its port on every interface",
    },
    {
      extra: { ports: [2375] },
      name: "a numeric port",
      reason: "publishes its port on every interface",
    },
    {
      extra: { ports: ["0.0.0.0:2375:2375"] },
      name: "a port bound to 0.0.0.0",
      reason: "publishes its port on every interface",
    },
    {
      extra: { ports: [{ published: 2375, target: 2375 }] },
      name: "a port in long syntax",
      reason: "publishes its port on every interface",
    },
    {
      extra: { command: ["-allowfrom=traefik"], ports: ["2375:2375"] },
      image: "wollomatic/socket-proxy:1.8",
      name: "a wollomatic proxy that publishes its port",
      reason: "publishes its port on every interface",
    },
    {
      extra: { network_mode: "host" },
      name: "host networking",
      reason: "uses host networking",
    },
    {
      extra: { command: ["-allowfrom=traefik"], network_mode: "host" },
      image: "wollomatic/socket-proxy:1.8",
      name: "a wollomatic proxy on host networking",
      reason: "uses host networking",
    },
  ];

  test.each(writableProxyCases)(
    "no-docker-socket-mount: a socket proxy with $name loses the exemption",
    ({ extra, image, reason }) => {
      const diags = noDockerSocketMount.check(
        proxyWith(extra, image),
        "compose.yml"
      );

      expect(diags).toHaveLength(1);
      expect(diags[0].message).toContain("Service 'proxy' bind-mounts");
      expect(diags[0].message).toContain("socket proxy");
      expect(diags[0].message).toContain(reason);
      expect(diags[0].message).not.toContain("CVE-");
    }
  );

  const readOnlyProxyCases = [
    { extra: {}, name: "no settings" },
    { extra: { environment: { POST: 1 } }, name: "POST alone" },
    {
      extra: { environment: { AUTH: 1 } },
      name: "AUTH alone, which accepts only POST",
    },
    {
      extra: { environment: ["SECRETS=1"] },
      name: "SECRETS alone, which returns no secret data to a GET",
    },
    {
      extra: { environment: { AUTH: 1, SECRETS: 1, SERVICES: 1, SWARM: 1 } },
      name: "swarm sections with POST off",
    },
    {
      extra: {
        environment: { ALLOW_ARCHIVE: 1, LIBPOD_CONTAINERS: 1, POST: 1 },
      },
      name: "linuxserver sections on a Tecnativa proxy, which ignores them",
    },
    {
      extra: { environment: { CONTAINERS: 1, INFO: 1, POST: 0 } },
      name: "CONTAINERS with POST off",
    },
    {
      extra: { environment: { CONTAINERS: 1, EXEC: 1 } },
      name: "CONTAINERS and EXEC with no POST",
    },
    {
      extra: { environment: { AUTH: 0, POST: 1, SECRETS: "0" } },
      name: "AUTH and SECRETS off",
    },
    {
      extra: { environment: { CONTAINERS: true, POST: true } },
      name: "true, which the proxy does not read as on",
    },
    {
      extra: { env_file: ["proxy.env"] },
      name: "settings only in an env_file",
    },
    {
      extra: { environment: { CONTAINERS: 1, POST: `\${PROXY_POST}` } },
      name: "POST that depends on a variable",
    },
    {
      extra: { environment: ["CONTAINERS=1", "POST"] },
      name: "a bare POST that passes the host value",
    },
    {
      extra: { ports: ["127.0.0.1:2375:2375"] },
      name: "a port bound to loopback",
    },
    { extra: { ports: ["[::1]:2375:2375"] }, name: "a port bound to ::1" },
    {
      extra: { network_mode: "bridge", ports: ["127.0.0.1:2375:2375"] },
      name: "bridge networking and a loopback port",
    },
    {
      extra: {
        ports: [{ host_ip: "127.0.0.1", published: 2375, target: 2375 }],
      },
      name: "a long syntax port bound to loopback",
    },
    { extra: { expose: ["2375"] }, name: "an exposed port" },
    {
      extra: { command: ["-allowfrom=traefik", "-allowGET=/version"] },
      image: "wollomatic/socket-proxy:1.8",
      name: "only -allowGET",
    },
    {
      extra: { command: ["-allowPOST="] },
      image: "wollomatic/socket-proxy:1.8",
      name: "an empty -allowPOST",
    },
    {
      extra: { command: ["-allowPOST", ""] },
      image: "wollomatic/socket-proxy:1.8",
      name: "an empty pattern in the token after -allowPOST",
    },
    {
      extra: { command: "-allowfrom=traefik -allowPOST ''" },
      image: "wollomatic/socket-proxy:1.8",
      name: "a quoted empty pattern after -allowPOST",
    },
    {
      extra: { command: "-allowPOST=''" },
      image: "wollomatic/socket-proxy:1.8",
      name: "-allowPOST set to empty shell quotes",
    },
    {
      extra: { command: ['--allowPUT=""', "-allowDELETE="] },
      image: "wollomatic/socket-proxy:1.8",
      name: "empty -allowPUT and -allowDELETE",
    },
    {
      extra: { environment: { SP_ALLOW_DELETE: "", SP_ALLOW_PUT: " " } },
      image: "wollomatic/socket-proxy:1.8",
      name: "empty SP_ALLOW_PUT and SP_ALLOW_DELETE",
    },
    {
      extra: { environment: { SP_ALLOW_GET: ".*", SP_ALLOW_POST: "" } },
      image: "wollomatic/socket-proxy:1.8",
      name: "SP_ALLOW_GET and an empty SP_ALLOW_POST",
    },
    {
      extra: { environment: { CONTAINERS: 1, POST: 1 } },
      image: "wollomatic/socket-proxy:1.8",
      name: "Tecnativa variables on a wollomatic proxy, which ignores them",
    },
    {
      extra: {
        command: ["-allowPOST=.*"],
        environment: { SP_ALLOW_POST: ".*" },
      },
      name: "wollomatic settings on a Tecnativa proxy, which ignores them",
    },
  ];

  test.each(readOnlyProxyCases)(
    "no-docker-socket-mount: a socket proxy with $name keeps the exemption",
    ({ extra, image }) => {
      expect(
        noDockerSocketMount.check(proxyWith(extra, image), "compose.yml")
      ).toHaveLength(0);
    }
  );

  test("no-docker-socket-mount: help names the common write paths and says the list is not complete", () => {
    expect(noDockerSocketMount.help).toContain("POST together with CONTAINERS");
    expect(noDockerSocketMount.help).toContain("SERVICES, PLUGINS, SWARM");
    expect(noDockerSocketMount.help).toContain("AUTH or SECRETS");
    expect(noDockerSocketMount.help).toContain(
      "-allowPOST, -allowPUT or -allowDELETE"
    );
    expect(noDockerSocketMount.help).toContain("every interface");
    expect(noDockerSocketMount.help).toContain("not complete");
  });

  test("no-docker-socket-mount: the message names the condition, then says the exemption does not apply", () => {
    const messages = [
      proxyWith({ environment: { CONTAINERS: 1, POST: 1 } }),
      proxyWith({ command: "-allowPOST=.*" }, "wollomatic/socket-proxy:1.8"),
      proxyWith({ ports: ["2375:2375"] }),
    ].map(
      (composeContent) =>
        noDockerSocketMount.check(composeContent, "compose.yml")[0].message
    );

    expect(messages).toEqual([
      "Service 'proxy' bind-mounts the Docker socket at '/var/run/docker.sock', and its socket proxy can create containers (POST and CONTAINERS are on). The exemption for read-only socket proxies does not apply.",
      "Service 'proxy' bind-mounts the Docker socket at '/var/run/docker.sock', and its socket proxy allows POST requests (-allowPOST or SP_ALLOW_POST). The exemption for read-only socket proxies does not apply.",
      "Service 'proxy' bind-mounts the Docker socket at '/var/run/docker.sock', and its socket proxy publishes its port on every interface. The exemption for read-only socket proxies does not apply.",
    ]);
  });

  test("no-docker-socket-mount: a writable proxy is reported at its mount, a plain service by the plain message", () => {
    const source = `services:
  proxy-rw:
    image: tecnativa/docker-socket-proxy:0.3
    environment:
      CONTAINERS: 1
      POST: 1
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
  proxy-ro:
    image: tecnativa/docker-socket-proxy:0.3
    environment:
      CONTAINERS: 1
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
  plain:
    image: nginx:1.27
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
`;

    const diags = noDockerSocketMount.check(
      parseCompose(source, "compose.yml"),
      "compose.yml",
      { locate: createComposeLocator(source) }
    );

    expect(diags.map((d) => d.line)).toEqual([8, 18]);
    expect(diags[0].message).toContain("socket proxy can create containers");
    expect(diags[1].message).toStartWith(
      "Service 'plain' bind-mounts the Docker socket at '/var/run/docker.sock'. Anything running"
    );
  });

  test("no-docker-socket-mount: a look-alike proxy image is still reported", () => {
    const composeContent = {
      services: {
        proxy: {
          image: "evil/docker-socket-proxy:1.0",
          volumes: ["/var/run/docker.sock:/var/run/docker.sock"],
        },
      },
    };

    expect(
      noDockerSocketMount.check(composeContent, "compose.yml")
    ).toHaveLength(1);
  });

  test("no-docker-socket-mount: a proxy name on another registry is still reported", () => {
    const composeContent = {
      services: {
        proxy: {
          image: "evil.example/tecnativa/docker-socket-proxy:1.0",
          volumes: ["/var/run/docker.sock:/var/run/docker.sock"],
        },
      },
    };

    expect(
      noDockerSocketMount.check(composeContent, "compose.yml")
    ).toHaveLength(1);
  });

  test("no-docker-socket-mount: a built service tagged with a proxy name is still reported", () => {
    const composeContent = {
      services: {
        proxy: {
          build: "./agent",
          image: "tecnativa/docker-socket-proxy:1.0",
          volumes: ["/var/run/docker.sock:/var/run/docker.sock"],
        },
      },
    };

    expect(
      noDockerSocketMount.check(composeContent, "compose.yml")
    ).toHaveLength(1);
  });

  test("no-docker-socket-mount: use_api_socket on a proxy image is still reported", () => {
    const composeContent = {
      services: {
        proxy: {
          image: "tecnativa/docker-socket-proxy:0.3.0",
          use_api_socket: true,
        },
      },
    };

    expect(
      noDockerSocketMount.check(composeContent, "compose.yml")
    ).toHaveLength(1);
  });

  test("no-docker-socket-mount: every host spelling of the socket", () => {
    const source = `services:
  gateway:
    image: docker/mcp-gateway:1.0
    volumes:
      - \${DOCKER_SOCK:-/var/run/docker.sock}:/var/run/docker.sock
      - /run/docker.sock:/var/run/docker.sock
      - ~/.docker/run/docker.sock:/var/run/docker.sock:ro
      - //var/run/docker.sock:/var/run/docker.sock
      - \\\\.\\pipe\\docker_engine:\\\\.\\pipe\\docker_engine
      - \${DOCKER_SOCK}:/var/run/docker.sock
      - type: bind
        source: \${XDG_RUNTIME_DIR:-/run/user/1000}/docker.sock
        target: /var/run/docker.sock
`;

    const composeContent = parseCompose(source, "compose.yml");

    const diags = noDockerSocketMount.check(composeContent, "compose.yml", {
      locate: createComposeLocator(source),
    });

    expect(diags.map((d) => d.line)).toEqual([5, 6, 7, 8, 9, 10, 11]);
  });

  test("no-docker-socket-mount: named volumes, unrelated binds, and unknown sources are clean", () => {
    const composeContent = {
      services: {
        web: {
          volumes: [
            "docker.sock:/data",
            "./docker.sock.bak:/backup",
            "/var/run/docker.sock",
            // oxlint-disable-next-line no-template-curly-in-string -- Compose interpolation syntax, shown literally
            "${SOCK}:/tmp/sock",
            {
              source: "sockets",
              target: "/var/run/docker.sock",
              type: "volume",
            },
          ],
        },
      },
    };

    expect(
      noDockerSocketMount.check(composeContent, "compose.yml")
    ).toHaveLength(0);
  });

  test("no-broad-bind-mount: root, home, dotfiles, parent, and system directories", () => {
    const source = `services:
  agent:
    image: my-agent:1.0
    volumes:
      - /:/host:ro
      - ~:/home/agent
      - ~/.ssh:/root/.ssh:ro
      - \${HOME}/.aws:/root/.aws
      - ../:/workspace
      - /etc:/host-etc
      - type: bind
        source: /proc
        target: /host/proc
        read_only: true
      - C:\\:/mnt/c
      - /dev:/host-dev
      - /var:/host-var
      - /var/lib/docker:/var/lib/docker
`;

    const composeContent = parseCompose(source, "compose.yml");

    const diags = noBroadBindMount.check(composeContent, "compose.yml", {
      locate: createComposeLocator(source),
    });

    expect(diags.map((d) => d.line)).toEqual([
      5, 6, 7, 8, 9, 10, 11, 15, 16, 17, 18,
    ]);
    expect(diags[0].message).toContain("the host's root filesystem");
    expect(diags[1].message).toContain("the whole home directory");
    expect(diags[2].message).toContain("hidden directory");
    expect(diags[3].message).toContain("'~/.aws'");
    expect(diags[4].message).toContain("above the Compose project");
    expect(diags[5].message).toContain("host system directory");
    expect(diags[7].message).toContain("'C:/'");
  });

  test("no-broad-bind-mount: project paths, narrow host paths, named volumes, and the socket are clean", () => {
    const composeContent = {
      services: {
        web: {
          volumes: [
            ".:/app",
            "./data:/data",
            "src:/app/src",
            "~/projects/site:/site",
            "/opt/models:/models",
            "/var/lib/app:/data",
            "/dev/shm:/dev/shm",
            "/dev/dri:/dev/dri",
            "/var/www:/usr/share/nginx/html",
            "/var/log/app:/logs",
            "/var/run/docker.sock:/var/run/docker.sock",
            // oxlint-disable-next-line no-template-curly-in-string -- Compose interpolation syntax, shown literally
            "${DATA_DIR}:/data",
            "/cache",
            { source: "cache", target: "/cache", type: "volume" },
            { target: "/tmp", type: "tmpfs" },
          ],
        },
      },
    };

    expect(noBroadBindMount.check(composeContent, "compose.yml")).toHaveLength(
      0
    );
  });

  const readOnlySystemMountCases = [
    { broad: 0, volume: "/etc/localtime:/etc/localtime:ro" },
    { broad: 0, volume: "/etc/timezone:/etc/timezone:ro" },
    { broad: 0, volume: "/etc/ssl/certs:/etc/ssl/certs:ro" },
    { broad: 0, volume: "/etc/ssl/certs/:/etc/ssl/certs:ro" },
    { broad: 0, volume: "/etc/localtime:/etc/localtime:z,ro" },
    { broad: 0, volume: "/etc/ssl/certs:/etc/ssl/certs:rw,ro" },
    { broad: 0, volume: "/etc/ssl/certs:/etc/ssl/certs:rw,z,ro" },
    { broad: 0, volume: "/etc/ssl/certs:/etc/ssl/certs:ro,ro" },
    { broad: 1, volume: "/etc/ssl/certs:/etc/ssl/certs:ro,rw" },
    { broad: 1, volume: "/etc/ssl/certs:/etc/ssl/certs:ro,z,rw" },
    { broad: 1, volume: "/etc/localtime:/etc/localtime:ro,rw" },
    { broad: 1, volume: "/etc/ssl/certs:/etc/ssl/certs:rw" },
    { broad: 1, volume: "/etc/localtime:/etc/localtime" },
    { broad: 1, volume: "/etc/timezone:/etc/timezone:rw" },
    { broad: 1, volume: "/etc/ssl/certs:/etc/ssl/certs" },
    { broad: 1, volume: "/etc/ssl/certs/ca-certificates.crt:/ca.crt:ro" },
    { broad: 1, volume: "/etc/ssl/private:/etc/ssl/private:ro" },
    { broad: 1, volume: "/etc/localtime-old:/etc/localtime:ro" },
    {
      broad: 1,
      volume: "/run/dbus/system_bus_socket:/run/dbus/system_bus_socket:ro",
    },
    { broad: 1, volume: "/var/run/dbus:/var/run/dbus:ro" },
    { broad: 1, volume: "/proc:/host/proc:ro" },
    { broad: 1, volume: "/sys:/host/sys:ro" },
    { broad: 1, volume: "/etc:/host-etc:ro" },
    { broad: 1, volume: "/var/lib/docker:/var/lib/docker:ro" },
  ];

  test.each(readOnlySystemMountCases)(
    "no-broad-bind-mount: $volume reports $broad",
    ({ broad, volume }) => {
      const source = `services:
  app:
    image: app:1.0
    volumes:
      - ${volume}
`;

      expect(
        noBroadBindMount.check(
          parseCompose(source, "compose.yaml"),
          "compose.yaml"
        )
      ).toHaveLength(broad);
    }
  );

  test("no-broad-bind-mount: the long syntax exempts a read-only time zone mount and reports a writable one", () => {
    const source = `services:
  app:
    image: app:1.0
    volumes:
      - type: bind
        source: /etc/localtime
        target: /etc/localtime
        read_only: true
      - type: bind
        source: /etc/localtime
        target: /etc/localtime
      - type: bind
        source: /etc/ssl/certs
        target: /etc/ssl/certs
        read_only: false
`;

    const diags = noBroadBindMount.check(
      parseCompose(source, "compose.yaml"),
      "compose.yaml",
      { locate: createComposeLocator(source) }
    );

    expect(diags.map((d) => d.line)).toEqual([9, 12]);
    expect(diags[0].message).toContain("'/etc/localtime', a host system");
  });

  test("compose mount rules skip a volume entry written as a sequence", () => {
    const source = `services:
  agent:
    image: myagent:1.0
    volumes:
      - [/var/run/docker.sock, /var/run/docker.sock]
      - [/, /host]
`;

    const composeContent = parseCompose(source, "compose.yml");

    expect(
      noDockerSocketMount.check(composeContent, "compose.yml")
    ).toHaveLength(0);
    expect(noBroadBindMount.check(composeContent, "compose.yml")).toHaveLength(
      0
    );
    expect(
      preferReadOnlyBindMount.check(composeContent, "compose.yml")
    ).toHaveLength(0);
  });

  test("prefer-read-only-bind-mount: writable host paths in short and long syntax", () => {
    const source = `services:
  web:
    image: nginx:1.27-alpine
    volumes:
      - /opt/certs:/etc/nginx/certs
      - /opt/certs:/etc/nginx/certs:ro
      - /opt/certs:/etc/nginx/certs:z,ro
      - ~/site:/usr/share/nginx/html
      - ./html:/usr/share/nginx/html
      - type: bind
        source: /opt/models
        target: /models
      - type: bind
        source: /opt/models
        target: /models
        read_only: true
`;

    const composeContent = parseCompose(source, "compose.yml");

    const diags = preferReadOnlyBindMount.check(composeContent, "compose.yml", {
      locate: createComposeLocator(source),
    });

    expect(diags.map((d) => d.line)).toEqual([5, 8, 10]);
    expect(diags[0].message).toContain("'/opt/certs'");
    expect(diags[0].severity).toBe("info");
  });

  test("prefer-read-only-bind-mount: the last of ro and rw decides in the short syntax", () => {
    const source = `services:
  web:
    image: nginx:1.27-alpine
    volumes:
      - /opt/certs:/etc/nginx/certs:ro,rw
      - /opt/certs:/etc/nginx/certs:rw,ro
      - /opt/certs:/etc/nginx/certs:rw
      - /opt/certs:/etc/nginx/certs:z,ro
`;

    const diags = preferReadOnlyBindMount.check(
      parseCompose(source, "compose.yml"),
      "compose.yml",
      { locate: createComposeLocator(source) }
    );

    expect(diags.map((d) => d.line)).toEqual([5, 7]);
  });

  test("prefer-read-only-bind-mount: project mounts, named volumes, and the socket are clean", () => {
    const composeContent = {
      services: {
        web: {
          volumes: [
            ".:/app",
            "./src:/app/src",
            "src:/app/src",
            "/var/run/docker.sock:/var/run/docker.sock",
            // oxlint-disable-next-line no-template-curly-in-string -- Compose interpolation syntax, shown literally
            "${DATA_DIR}:/data",
            { source: "cache", target: "/cache", type: "volume" },
          ],
        },
      },
    };

    expect(
      preferReadOnlyBindMount.check(composeContent, "compose.yml")
    ).toHaveLength(0);
  });

  const interpolatedSourceCases = [
    {
      broad: 0,
      readOnly: 0,
      socket: 0,
      volume: `\${PWD}/data:/var/lib/postgresql/data`,
    },
    { broad: 0, readOnly: 0, socket: 0, volume: "$PWD/data:/data:ro" },
    { broad: 0, readOnly: 0, socket: 0, volume: `\${DATA_DIR}/pg:/data` },
    { broad: 1, readOnly: 1, socket: 0, volume: `/etc/\${X}/foo:/data` },
    { broad: 0, readOnly: 1, socket: 0, volume: `/var/lib/\${X}/foo:/data` },
    {
      broad: 0,
      readOnly: 0,
      socket: 1,
      volume: `\${VAR}/docker.sock:/var/run/docker.sock`,
    },
    {
      broad: 0,
      readOnly: 0,
      socket: 1,
      volume: `\${DOCKER_SOCK}:/var/run/docker.sock`,
    },
  ];

  test.each(interpolatedSourceCases)(
    "bind-mount rules: $volume",
    ({ broad, readOnly, socket, volume }) => {
      const source = `services:
  app:
    image: app:1.0
    volumes:
      - ${volume}
`;

      const composeContent = parseCompose(source, "compose.yaml");
      const context = { locate: createComposeLocator(source) };
      expect(
        noBroadBindMount.check(composeContent, "compose.yaml", context)
      ).toHaveLength(broad);
      expect(
        preferReadOnlyBindMount.check(composeContent, "compose.yaml", context)
      ).toHaveLength(readOnly);
      expect(
        noDockerSocketMount.check(composeContent, "compose.yaml", context)
      ).toHaveLength(socket);
    }
  );

  test("no-plaintext-secrets: map and list syntax, interpolation is clean", () => {
    const source = `services:
  agent:
    image: myagent:1.0
    environment:
      OPENAI_API_KEY: sk-abc123
      LOG_LEVEL: debug
      GITHUB_TOKEN: \${GITHUB_TOKEN}
  worker:
    image: myworker:1.0
    environment:
      - DB_PASSWORD=hunter2
      - REDIS_URL=redis://cache:6379
      - ANTHROPIC_API_KEY
`;

    const composeContent = parseCompose(source, "compose.yml");

    const diags = noPlaintextSecrets.check(composeContent, "compose.yml", {
      locate: createComposeLocator(source),
    });

    expect(diags).toHaveLength(2);
    expect(diags[0].message).toContain("'OPENAI_API_KEY'");
    expect(diags[0].line).toBe(5);
    expect(diags[1].message).toContain("'DB_PASSWORD'");
    expect(diags[1].line).toBe(11);
  });

  test("no-plaintext-secrets: URL endpoints are clean, agent-era key spellings are not", () => {
    const composeContent = {
      services: {
        agent: {
          environment: {
            AUTH_URL: "http://auth.example:8080",
            GITHUB_PAT: "ghp_abc",
            OPENAI_APIKEY: "sk-proj-abc",
            PGPASSWORD: "hunter2",
            TOKEN_ENDPOINT: "https://id.example.com/oauth/token",
          },
        },
      },
    };

    const diags = noPlaintextSecrets.check(composeContent, "compose.yml");
    expect(diags.map((d) => d.message)).toEqual<unknown[]>([
      expect.stringContaining("'GITHUB_PAT'"),
      expect.stringContaining("'OPENAI_APIKEY'"),
      expect.stringContaining("'PGPASSWORD'"),
    ]);
  });

  test.each(urlPasswordCases)(
    "no-plaintext-secrets: DATABASE_URL=$value reports $reported",
    ({ reported, value }) => {
      const composeContent = {
        services: {
          app: {
            build: { args: { REGISTRY_URL: value }, context: "." },
            environment: { DATABASE_URL: value },
          },
          worker: {
            environment: [`DATABASE_URL=${value}`],
          },
        },
      };

      const diags = noPlaintextSecrets.check(composeContent, "compose.yml");

      expect(diags).toHaveLength(reported ? 3 : 0);
    }
  );

  test("no-plaintext-secrets: a URL password is reported at its line, as a warning, without the password", () => {
    const source = `services:
  app:
    image: app:1.0
    environment:
      DATABASE_URL: postgres://app:FAKEpw@db:5432/app
      REDIS_URL: redis://:FAKEpw@redis:6379/0
      SENTRY_DSN: https://abcdef0123456789abcdef0123456789@o123.ingest.sentry.io/45
      OK_URL: postgres://db:5432/app
      INTERP: postgres://app:\${DB_PW}@db/app
  app2:
    image: app:1.0
    environment:
      - DATABASE_URL=postgres://app:FAKEpw@db:5432/app
  app3:
    build:
      context: .
      args:
        NPM_REGISTRY: https://user:FAKEpw@registry.example.com/
`;

    const diags = noPlaintextSecrets.check(
      parseCompose(source, "compose.yml"),
      "compose.yml",
      { locate: createComposeLocator(source) }
    );

    expect(diags.map((d) => d.line)).toEqual([5, 6, 13, 18]);
    expect(diags.map((d) => d.severity)).toEqual([
      "warning",
      "warning",
      "warning",
      "warning",
    ]);
    expect(diags[0].message).toContain("'DATABASE_URL'");
    expect(diags[3].message).toContain("build args: 'NPM_REGISTRY'");

    for (const diagnostic of diags) {
      expect(diagnostic.message).not.toContain("FAKEpw");
      expect(diagnostic.help).not.toContain("FAKEpw");
    }
  });

  test("no-plaintext-secrets: a *_FILE key that holds a URL is a pointer, not a secret", () => {
    const composeContent = {
      services: {
        app: {
          environment: {
            DATABASE_URL_FILE: "postgres://app:FAKEpw@db/app",
          },
        },
      },
    };

    expect(
      noPlaintextSecrets.check(composeContent, "compose.yml")
    ).toHaveLength(0);
  });

  const scalarSecretCases = [
    { entry: "POSTGRES_PASSWORD: 123456", expected: 1 },
    { entry: 'API_TOKEN: "abc123"', expected: 1 },
    { entry: "AUTH_ENABLED: true", expected: 0 },
    { entry: `DB_PASSWORD: \${DB_PASSWORD}`, expected: 0 },
    { entry: "POSTGRES_PASSWORD_FILE: /run/secrets/db_password", expected: 0 },
    { entry: "TLS_PRIVATE_KEY_PATH: /certs/tls.key", expected: 0 },
    { entry: "POSTGRES_PASSWORD: hunter2", expected: 1 },
    { entry: 'AUTH_ENABLED: "true"', expected: 0 },
    { entry: "MYSQL_ALLOW_EMPTY_PASSWORD: yes", expected: 0 },
    { entry: "API_TOKEN: 0", expected: 0 },
    { entry: "API_TOKEN: 2", expected: 1 },
    { entry: "API_TOKEN: 10", expected: 1 },
  ];

  test("no-plaintext-secrets: list syntax skips secret files and booleans", () => {
    const composeContent = {
      services: {
        db: {
          environment: [
            "POSTGRES_PASSWORD_FILE=/run/secrets/db_password",
            "AUTH_ENABLED=true",
            "POSTGRES_PASSWORD=hunter2",
          ],
        },
      },
    };

    const diags = noPlaintextSecrets.check(composeContent, "compose.yml");
    expect(diags.map((d) => d.message)).toEqual<unknown[]>([
      expect.stringContaining("'POSTGRES_PASSWORD'"),
    ]);
  });

  test.each(scalarSecretCases)(
    "no-plaintext-secrets: $entry reports $expected",
    ({ entry, expected }) => {
      const source = `services:
  db:
    image: postgres:17
    environment:
      ${entry}
`;

      const diagnostics = noPlaintextSecrets.check(
        parseCompose(source, "compose.yaml"),
        "compose.yaml",
        { locate: createComposeLocator(source) }
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  test.each(descriptorEnvCases)(
    "no-plaintext-secrets: $key=$value describes a secret, it is not one",
    ({ key, value }) => {
      const source = `services:
  db:
    image: postgres:17
    environment:
      ${key}: ${value}
  worker:
    image: myworker:1.0
    environment:
      - ${key}=${value}
`;

      const diagnostics = noPlaintextSecrets.check(
        parseCompose(source, "compose.yaml"),
        "compose.yaml",
        { locate: createComposeLocator(source) }
      );

      expect(diagnostics).toHaveLength(0);
    }
  );

  test.each(credentialEnvCases)(
    "no-plaintext-secrets: $key=$value is still reported",
    ({ key, value }) => {
      const source = `services:
  db:
    image: postgres:17
    environment:
      ${key}: ${value}
  worker:
    image: myworker:1.0
    environment:
      - ${key}=${value}
`;

      const diagnostics = noPlaintextSecrets.check(
        parseCompose(source, "compose.yaml"),
        "compose.yaml",
        { locate: createComposeLocator(source) }
      );

      expect(diagnostics).toHaveLength(2);

      for (const diagnostic of diagnostics) {
        expect(diagnostic.message).toContain(`'${key}'`);
      }
    }
  );

  test("compose security rules work without a locator", () => {
    const composeContent = {
      services: {
        agent: {
          environment: { API_KEY: "sk-live" },
          privileged: true,
          volumes: ["/var/run/docker.sock:/var/run/docker.sock", "/:/host"],
        },
      },
    };

    const rules = [
      noPrivilegedService,
      noDockerSocketMount,
      noBroadBindMount,
      preferReadOnlyBindMount,
      noPlaintextSecrets,
    ];

    for (const rule of rules) {
      const diags = rule.check(composeContent, "compose.yml");
      expect(diags).toHaveLength(1);
      expect(diags[0].line).toBeUndefined();
    }
  });
});

const check = (source: string) => {
  const composeContent = parseCompose(source, "compose.yml");

  return noExposedUnauthenticatedService.check(composeContent, "compose.yml", {
    locate: createComposeLocator(source),
  });
};

describe("Compose Ports Rules", () => {
  const portCases = [
    { entry: "11434:11434", exposed: true },
    { entry: "11434", exposed: true },
    { entry: "11434/tcp", exposed: true },
    { entry: "11434-11436:11434-11436", exposed: true },
    { entry: "0.0.0.0:11434:11434", exposed: true },
    { entry: "[::]:11434:11434", exposed: true },
    { entry: `\${PORT:-11434}:11434`, exposed: true },
    { entry: `\${BIND:-0.0.0.0}:11434:11434`, exposed: true },
    { entry: `\${BIND:-\${FALLBACK:-0.0.0.0}}:11434:11434`, exposed: true },
    { entry: "127.0.0.1:11434:11434", exposed: false },
    { entry: "[::1]:11434:11434", exposed: false },
    { entry: "::1:11434:11434", exposed: false },
    { entry: "fd00::5:11434:11434", exposed: false },
    { entry: ":::11434:11434", exposed: true },
    { entry: "192.168.1.5:11434:11434", exposed: false },
    { entry: `\${BIND:-127.0.0.1}:11434:11434`, exposed: false },
    { entry: `\${BIND:-\${FALLBACK:-127.0.0.1}}:11434:11434`, exposed: false },
    { entry: `\${BIND}:11434:11434`, exposed: false },
  ];

  for (const { entry, exposed } of portCases) {
    test(`publishedOnAllInterfaces reads ${entry}`, () => {
      expect(publishedOnAllInterfaces(entry)).toBe(exposed);
    });
  }

  const longSyntaxCases = [
    { entry: { target: 11_434 }, exposed: true },
    { entry: { published: 11_434, target: 11_434 }, exposed: true },
    { entry: { host_ip: "0.0.0.0", target: 11_434 }, exposed: true },
    { entry: { host_ip: "127.0.0.1", target: 11_434 }, exposed: false },
    { entry: { host_ip: "::1", target: 11_434 }, exposed: false },
  ];

  for (const { entry, exposed } of longSyntaxCases) {
    test(`publishedOnAllInterfaces reads long syntax ${JSON.stringify(entry)}`, () => {
      expect(publishedOnAllInterfaces(entry)).toBe(exposed);
    });
  }

  test("publishedOnAllInterfaces reads a bare number", () => {
    expect(publishedOnAllInterfaces(11_434)).toBe(true);
  });

  test("reports Ollama published on all interfaces at the port entry", () => {
    const diags = check(`services:
  ollama:
    image: ollama/ollama:0.12.3
    ports:
      - "127.0.0.1:9000:9000"
      - "11434:11434"
`);

    expect(diags).toHaveLength(1);
    expect(diags[0].message).toBe(
      "Service 'ollama' publishes Ollama on all interfaces, and Ollama has no authentication here. Anyone who can reach this host can use it."
    );
    expect(diags[0].line).toBe(6);
  });

  test("reports one finding per service however many ports are exposed", () => {
    const diags = check(`services:
  ollama:
    image: ollama/ollama:0.12.3
    ports:
      - "11434:11434"
      - "11435:11434"
`);

    expect(diags).toHaveLength(1);
  });

  test("does not report loopback or unpublished services", () => {
    const diags = check(`services:
  ollama:
    image: ollama/ollama:0.12.3
    ports:
      - "127.0.0.1:11434:11434"
  qdrant:
    image: qdrant/qdrant:v1.15.0
    expose:
      - "6333"
`);

    expect(diags).toHaveLength(0);
  });

  test("matches the image repository through a registry, a digest and a tag", () => {
    const diags = check(`services:
  a:
    image: docker.io/ollama/ollama@sha256:${"a".repeat(64)}
    ports: ["11434:11434"]
  b:
    image: registry.example.com/qdrant/qdrant:v1
    ports: ["6333:6333"]
  c:
    image: ollama/ollama-tools:1
    ports: ["11434:11434"]
  d:
    image: nginx:1.27
    ports: ["80:80"]
`);

    expect(diags.map((diag) => diag.line)).toEqual([4, 7]);
  });

  test("skips a service that builds its own image", () => {
    const diags = check(`services:
  ollama:
    image: ollama/ollama:0.12.3
    build: .
    ports: ["11434:11434"]
`);

    expect(diags).toHaveLength(0);
  });

  const qdrantCases = [
    {
      environment: "environment:\n      QDRANT__SERVICE__API_KEY: from-host",
      expected: 0,
    },
    {
      environment: "environment:\n      - QDRANT__SERVICE__API_KEY=from-host",
      expected: 0,
    },
    {
      environment: "environment:\n      - QDRANT__SERVICE__API_KEY",
      expected: 0,
    },
    {
      environment: "environment:\n      - QDRANT__SERVICE__API_KEY=",
      expected: 1,
    },
    {
      environment: "environment:\n      QDRANT__LOG_LEVEL: INFO",
      expected: 1,
    },
    {
      environment:
        "environment:\n      QDRANT__SERVICE__READ_ONLY_API_KEY: from-host",
      expected: 0,
    },
    { environment: "env_file: .env", expected: 0 },
    {
      environment:
        "env_file:\n      - .env\n      - path: .env.local\n        required: false",
      expected: 0,
    },
    { environment: "env_file: []", expected: 1 },
    { environment: 'env_file: ""', expected: 1 },
    {
      environment:
        "volumes:\n      - ./qdrant.yaml:/qdrant/config/production.yaml",
      expected: 0,
    },
    {
      environment:
        "volumes:\n      - type: bind\n        source: ./config\n        target: /qdrant/config",
      expected: 0,
    },
    {
      environment:
        "volumes:\n      - type: bind\n        source: ./q.yaml\n        target: /qdrant/config/local.yaml\n        read_only: true",
      expected: 0,
    },
    {
      environment: "volumes:\n      - qdrant_storage:/qdrant/storage",
      expected: 1,
    },
    {
      environment: "volumes:\n      - ./qdrant.yaml:/qdrant/configs/q.yaml",
      expected: 1,
    },
    { environment: "", expected: 1 },
  ];

  for (const { environment, expected } of qdrantCases) {
    test(`Qdrant with ${JSON.stringify(environment)} reports ${expected}`, () => {
      const diags = check(`services:
  qdrant:
    image: qdrant/qdrant:v1.15.0
    ports: ["6333:6333"]
    ${environment}
`);

      expect(diags).toHaveLength(expected);

      if (expected > 0) {
        expect(diags[0].message).toContain("publishes Qdrant");
      }
    });
  }

  const gatewayCases = [
    { command: "", expected: 0 },
    { command: 'command: ["--transport=sse", "--port=8811"]', expected: 0 },
    {
      command: 'command: ["--transport=sse", "--allow-unauthenticated"]',
      expected: 1,
    },
    {
      command: "command: --transport=sse --allow-unauthenticated",
      expected: 1,
    },
    { command: "command: --allow-unauthenticated=false", expected: 0 },
    { command: "command: --allow-unauthenticated=1", expected: 1 },
    { command: "command: --allow-unauthenticated=True", expected: 1 },
    // Go's strconv.ParseBool rejects `yes`, so the gateway does not start.
    { command: "command: --allow-unauthenticated=yes", expected: 0 },
    // pflag keeps the last occurrence.
    {
      command:
        'command: ["--allow-unauthenticated", "--allow-unauthenticated=false"]',
      expected: 0,
    },
    {
      command:
        'command: ["--allow-unauthenticated=false", "--allow-unauthenticated"]',
      expected: 1,
    },
    {
      command:
        'entrypoint: ["/docker-mcp", "gateway", "run", "--allow-unauthenticated"]',
      expected: 1,
    },
    {
      command: "entrypoint: /docker-mcp gateway run --allow-unauthenticated",
      expected: 1,
    },
    {
      command:
        "entrypoint: /docker-mcp gateway run --allow-unauthenticated\n    command: --allow-unauthenticated=false",
      expected: 0,
    },
  ];

  for (const { command, expected } of gatewayCases) {
    test(`MCP gateway with ${JSON.stringify(command)} reports ${expected}`, () => {
      const diags = check(`services:
  gateway:
    image: docker/mcp-gateway:v2
    ports: ["8811:8811"]
    ${command}
`);

      expect(diags).toHaveLength(expected);

      if (expected > 0) {
        expect(diags[0].message).toContain("publishes MCP gateway");
      }
    });
  }

  test("reports host networking at network_mode", () => {
    const diags = check(`services:
  ollama:
    image: ollama/ollama:0.12.3
    network_mode: host
`);

    expect(diags).toHaveLength(1);
    expect(diags[0].line).toBe(4);
  });

  test("does not report an unrelated network mode", () => {
    const diags = check(`services:
  ollama:
    image: ollama/ollama:0.12.3
    network_mode: bridge
`);

    expect(diags).toHaveLength(0);
  });

  test("reports without a locator", () => {
    const composeContent = parseCompose(
      `services:
  ollama:
    image: ollama/ollama:0.12.3
    ports: ["11434:11434"]
`,
      "compose.yml"
    );

    const diags = noExposedUnauthenticatedService.check(
      composeContent,
      "compose.yml"
    );

    expect(diags).toHaveLength(1);
    expect(diags[0].line).toBeUndefined();
  });
});

describe("Compose Model Rules", () => {
  test("undefined-model-reference: flags unknown names in list and map syntax", () => {
    const source = `services:
  agent:
    image: my-agent:1.0.0
    models:
      gemma3:
        endpoint_var: MODEL_RUNNER_URL
  worker:
    image: my-worker:1.0.0
    models:
      - llama
      - phi4
models:
  llama:
    model: ai/llama3.2:1B-Q8_0
`;

    const composeContent = parseCompose(source, "compose.yml");

    const diags = undefinedModelReference.check(composeContent, "compose.yml", {
      locate: createComposeLocator(source),
    });

    expect(diags).toHaveLength(2);
    expect(diags[0].message).toContain("'gemma3'");
    expect(diags[0].line).toBe(5);
    expect(diags[1].message).toContain("'phi4'");
    expect(diags[1].line).toBe(11);
  });

  test("undefined-model-reference: skips dynamic list entries when models are declared", () => {
    const source = `services:
  app:
    image: my-agent:1.0.0
    models:
      - \${MODEL:-llm}
      - $MODEL
      - ai-\${VAR}
      - $$MODEL
      - typo
  literal:
    image: my-agent:1.0.0
    models:
      $MODEL:
        endpoint_var: MODEL_RUNNER_URL
models:
  llm:
    model: ai/smollm2:360M
`;

    const composeContent = parseCompose(source, "compose.yml");

    const diags = undefinedModelReference.check(composeContent, "compose.yml", {
      locate: createComposeLocator(source),
    });

    expect(diags.map((diagnostic) => diagnostic.line)).toEqual([8, 9, 13]);
  });

  test("undefined-model-reference: every reference is undefined without a top-level models section", () => {
    const composeContent = {
      services: {
        agent: { image: "my-agent:1.0.0", models: ["gemma3", "$MODEL"] },
      },
    };

    const diags = undefinedModelReference.check(composeContent, "compose.yml");
    expect(diags).toHaveLength(2);
    expect(diags[0].line).toBeUndefined();
  });

  test("pin-model-version: flags untagged and latest model artifacts", () => {
    const source = `services:
  agent:
    image: my-agent:1.0.0
    models: [gemma3, phi4, qwen]
models:
  gemma3:
    model: ai/gemma3
  phi4:
    model: ai/phi4:latest
  qwen:
    model: ai/qwen3:8B-Q4_0
`;

    const composeContent = parseCompose(source, "compose.yml");

    const diags = pinModelVersion.check(composeContent, "compose.yml", {
      locate: createComposeLocator(source),
    });

    expect(diags).toHaveLength(2);
    expect(diags[0].message).toContain("'gemma3'");
    expect(diags[0].message).toContain("does not specify a tag");
    expect(diags[0].line).toBe(7);
    expect(diags[1].message).toContain("'phi4'");
    expect(diags[1].message).toContain("'latest'");
    expect(diags[1].line).toBe(9);

    const references = undefinedModelReference.check(
      composeContent,
      "compose.yml"
    );

    expect(references).toHaveLength(0);
  });

  test("pin-model-version: service-level provider syntax", () => {
    const source = `services:
  llm:
    provider:
      type: model
      options:
        model: ai/gemma3
  embeddings:
    provider:
      type: model
      options:
        model: ai/mxbai-embed-large:335M-F16
  cache:
    provider:
      type: awscloud
      options:
        model: whatever
`;

    const composeContent = parseCompose(source, "compose.yml");

    const diags = pinModelVersion.check(composeContent, "compose.yml", {
      locate: createComposeLocator(source),
    });

    expect(diags).toHaveLength(1);
    expect(diags[0].message).toContain("Service 'llm' model provider");
    expect(diags[0].message).toContain("does not specify a tag");
    expect(diags[0].line).toBe(6);
  });
});

// apt-get options may sit between the command and its subcommand.
const aptOptionCases = [
  {
    clean: 1,
    combine: 0,
    run: "apt-get update && apt-get -y --no-install-recommends install curl",
  },
  {
    clean: 0,
    combine: 0,
    run: "apt-get update && apt-get -y install curl && rm -rf /var/lib/apt/lists/*",
  },
  {
    clean: 0,
    combine: 0,
    run: "apt-get -qq update && apt-get install -y curl && rm -rf /var/lib/apt/lists/*",
  },
  { clean: 1, combine: 1, run: "apt-get -y install curl" },
];

describe("Image Size Rules", () => {
  test("prefer-slim-base", () => {
    const heavyBase = parseDockerfile(`
      FROM node:22
    `);

    const diags = preferSlimBase.check(heavyBase, "Dockerfile");
    expect(diags).toHaveLength(1);

    const slimBase = parseDockerfile(`
      FROM node:22-alpine
    `);

    const diags2 = preferSlimBase.check(slimBase, "Dockerfile");
    expect(diags2).toHaveLength(0);

    const digestPinned = parseDockerfile(`
      FROM node@sha256:aaaabbbbccccdddd
    `);

    expect(preferSlimBase.check(digestPinned, "Dockerfile")).toHaveLength(0);

    const registryPort = parseDockerfile(`
      FROM myregistry.example.com:5000/team/app
    `);

    expect(preferSlimBase.check(registryPort, "Dockerfile")).toHaveLength(0);

    const stageAlias = parseDockerfile(`
      FROM node:22-alpine AS build
      FROM build
    `);

    expect(preferSlimBase.check(stageAlias, "Dockerfile")).toHaveLength(0);
  });

  test("prefer-slim-base skips a tag that is a build argument", () => {
    const variableTag = parseDockerfile(`
      ARG NODE_VERSION=22-alpine
      FROM node:$NODE_VERSION
    `);

    expect(preferSlimBase.check(variableTag, "Dockerfile")).toHaveLength(0);
  });

  const slimBaseCases = [
    { base: "alpine:3.19", expected: 0 },
    { base: "busybox:1.36", expected: 0 },
    { base: "gcr.io/distroless/static:nonroot", expected: 0 },
    { base: "cgr.dev/chainguard/node:22", expected: 0 },
    { base: "cgr.dev/chainguard/wolfi-base:20240101", expected: 0 },
    { base: "registry.example.com/wolfi-base:20240101", expected: 0 },
    { base: "registry.access.redhat.com/ubi9/ubi-minimal:9.4", expected: 0 },
    { base: "registry.access.redhat.com/ubi9/ubi-micro:9.4", expected: 0 },
    { base: "amazonlinux:2023-minimal", expected: 0 },
    { base: "bitnami/minideb:bookworm", expected: 0 },
    {
      base: "mcr.microsoft.com/dotnet/runtime-deps:8.0-jammy-chiseled",
      expected: 0,
    },
    { base: "ubuntu:24.04", expected: 1 },
    { base: "registry.access.redhat.com/ubi9/ubi:9.4", expected: 1 },
    { base: "microsoft/dotnet:8.0", expected: 1 },
    { base: "mcr.microsoft.com/dotnet/sdk:8.0", expected: 1 },
  ];

  test.each(slimBaseCases)(
    "prefer-slim-base: FROM $base reports $expected",
    ({ base, expected }) => {
      const diagnostics = preferSlimBase.check(
        parseDockerfile(`FROM ${base}`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  test("prefer-slim-base only checks the stages that ship", () => {
    // The builder stage is discarded, so its full image costs the final
    // image nothing.
    const discardedBuilder = parseDockerfile(`
      FROM node:22 AS build
      RUN npm ci
      FROM node:22-slim
      COPY --from=build /app/dist ./dist
    `);

    expect(preferSlimBase.check(discardedBuilder, "Dockerfile")).toHaveLength(
      0
    );

    // The final stage builds FROM base, so base's layers ship.
    const inheritedBase = parseDockerfile(`
      FROM node:22 AS base
      FROM base AS build
      RUN npm ci
      FROM base
    `);

    const inherited = preferSlimBase.check(inheritedBase, "Dockerfile");
    expect(inherited).toHaveLength(1);
    expect(inherited[0].line).toBe(2);

    const fullFinal = parseDockerfile(`
      FROM node:22-slim AS build
      FROM node:22
    `);

    const final = preferSlimBase.check(fullFinal, "Dockerfile");
    expect(final).toHaveLength(1);
    expect(final[0].line).toBe(3);
  });

  test("prefer-slim-base: Docker Hardened Images are minimal by construction", () => {
    for (const base of ["dhi.io/python:3.13", "dhi.io/node:22-dev"]) {
      expect(
        preferSlimBase.check(parseDockerfile(`FROM ${base}`), "Dockerfile")
      ).toHaveLength(0);
    }
  });

  test("prefer-slim-base: Docker sandbox templates are not a full-OS base", () => {
    for (const base of [
      "docker/sandbox-templates:claude-code",
      "docker.io/docker/sandbox-templates:shell",
    ]) {
      const instructions = parseDockerfile(`FROM ${base}\nCOPY . .`);

      expect(preferSlimBase.check(instructions, "Dockerfile")).toHaveLength(0);
    }

    const wrongName = parseDockerfile("FROM docker/sandbox-template:x");

    expect(preferSlimBase.check(wrongName, "Dockerfile")).toHaveLength(1);
  });

  test("clean-package-cache", () => {
    const noCleanup = parseDockerfile(`
      RUN apt-get update && apt-get install -y git
    `);

    const diags = cleanPackageCache.check(noCleanup, "Dockerfile");
    expect(diags).toHaveLength(1);

    const withCleanup = parseDockerfile(`
      RUN apt-get update && apt-get install -y git && rm -rf /var/lib/apt/lists/*
    `);

    const diags2 = cleanPackageCache.check(withCleanup, "Dockerfile");
    expect(diags2).toHaveLength(0);

    const apkNoCache = parseDockerfile(`
      RUN apk add --no-cache curl
    `);

    expect(cleanPackageCache.check(apkNoCache, "Dockerfile")).toHaveLength(0);
  });

  test("clean-package-cache accepts BuildKit cache mounts as cleanup", () => {
    // The Docker-documented apt pattern: caches live in the mount, not the
    // layer, so no `rm -rf` is needed.
    const aptCacheMount = parseDockerfile(`
      RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \\
          --mount=type=cache,target=/var/lib/apt,sharing=locked \\
          apt-get update && apt-get install -y git
    `);

    expect(cleanPackageCache.check(aptCacheMount, "Dockerfile")).toHaveLength(
      0
    );

    const apkCacheMount = parseDockerfile(`
      RUN --mount=type=cache,target=/var/cache/apk \\
          apk add curl
    `);

    expect(cleanPackageCache.check(apkCacheMount, "Dockerfile")).toHaveLength(
      0
    );

    // A cache mount elsewhere does not excuse the missing cleanup.
    const unrelatedMount = parseDockerfile(`
      RUN --mount=type=cache,target=/root/.npm \\
          apt-get update && apt-get install -y git
    `);

    expect(cleanPackageCache.check(unrelatedMount, "Dockerfile")).toHaveLength(
      1
    );

    // A bind mount to an apt dir is not a cache mount.
    const bindMount = parseDockerfile(`
      RUN --mount=type=bind,target=/var/lib/apt \\
          apt-get update && apt-get install -y git
    `);

    expect(cleanPackageCache.check(bindMount, "Dockerfile")).toHaveLength(1);
  });

  test.each(aptOptionCases)(
    "clean-package-cache: RUN $run reports $clean",
    ({ run, clean }) => {
      const diagnostics = cleanPackageCache.check(
        parseDockerfile(`RUN ${run}`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(clean);
    }
  );

  const APT_INSTALL = "apt-get update && apt-get install -y curl";

  const cacheCleanupCases = [
    {
      expected: 0,
      run: `${APT_INSTALL} && rm -rf /tmp/* /var/lib/apt/lists/*`,
    },
    { expected: 0, run: `${APT_INSTALL} && rm -fr /var/lib/apt/lists/*` },
    { expected: 0, run: `${APT_INSTALL} && rm -r /var/lib/apt/lists/*` },
    { expected: 0, run: `${APT_INSTALL} && rm -Rf /var/lib/apt/lists/*` },
    { expected: 1, run: `${APT_INSTALL} && rm -f /var/lib/apt/lists/lock` },
    { expected: 1, run: `${APT_INSTALL} && apt-get clean` },
    {
      expected: 1,
      run: `${APT_INSTALL} && rm -rf /tmp/x && echo /var/lib/apt/lists`,
    },
    { expected: 0, run: "apk add curl && rm -rf /tmp/* /var/cache/apk/*" },
    {
      expected: 1,
      run: "apk add curl && rm -f /var/cache/apk/APKINDEX.tar.gz",
    },
    {
      expected: 0,
      run: `${APT_INSTALL} && rm --recursive --force /var/lib/apt/lists/*`,
    },
    {
      expected: 0,
      run: `${APT_INSTALL} && rm --force --recursive /var/lib/apt/lists/*`,
    },
    { expected: 0, run: `${APT_INSTALL} && rm -rf "/var/lib/apt/lists"/*` },
    {
      expected: 1,
      run: `${APT_INSTALL} && rm --force /var/lib/apt/lists/lock`,
    },
    {
      expected: 1,
      run: `${APT_INSTALL} && echo "rm -rf /var/lib/apt/lists/*"`,
    },
    { expected: 1, run: "apk add gcc && pip install --no-cache-dir flask" },
    {
      expected: 0,
      run: "apk add --no-cache gcc && pip install --no-cache-dir flask",
    },
    { expected: 1, run: "apk add gcc && docker build --no-cache ." },
    { expected: 1, run: 'apk add gcc && echo "apk add --no-cache"' },
  ];

  test.each(cacheCleanupCases)(
    "clean-package-cache: RUN $run reports $expected",
    ({ expected, run }) => {
      const diagnostics = cleanPackageCache.check(
        parseDockerfile(`RUN ${run}`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  // The package lists live in /var/lib/apt/lists. A cache mount must cover
  // that directory. /var/cache/apt holds only the downloaded packages.
  const aptCacheMountCases = [
    { expected: 1, mounts: ["/var/cache/apt"] },
    { expected: 1, mounts: ["/var/cache/apt", "/var/lib/apt/lists/partial"] },
    { expected: 0, mounts: ["/var/lib/apt"] },
    { expected: 0, mounts: ["/var/lib/apt/"] },
    { expected: 0, mounts: ["/var/lib/apt/lists"] },
    { expected: 0, mounts: ["/var/cache/apt", "/var/lib/apt"] },
  ];

  test.each(aptCacheMountCases)(
    "clean-package-cache: apt cache mounts on $mounts report $expected",
    ({ expected, mounts }) => {
      const flags = mounts
        .map((target) => `--mount=type=cache,target=${target}`)
        .join(" ");

      const diagnostics = cleanPackageCache.check(
        parseDockerfile(`RUN ${flags} ${APT_INSTALL}`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  test("clean-package-cache: a cache mount on /var/cache/apt plus rm of the lists is clean", () => {
    const dockerfile = parseDockerfile(
      `RUN --mount=type=cache,target=/var/cache/apt ${APT_INSTALL} && rm -rf /var/lib/apt/lists/*`
    );

    expect(cleanPackageCache.check(dockerfile, "Dockerfile")).toHaveLength(0);
  });

  test("avoid-dev-dependencies", () => {
    const withDev = parseDockerfile(`
        FROM node:22 AS builder
        FROM node:22 AS runner
        RUN npm install
      `);

    const diags1 = avoidDevDependencies.check(withDev, "Dockerfile");
    expect(diags1).toHaveLength(1);

    const withoutDev = parseDockerfile(`
        FROM node:22 AS builder
        FROM node:22 AS runner
        RUN npm ci --omit=dev
      `);

    const diags2 = avoidDevDependencies.check(withoutDev, "Dockerfile");
    expect(diags2).toHaveLength(0);
  });

  const devDependencyCases = [
    { expected: 1, run: "npm install" },
    { expected: 1, run: "pnpm install" },
    { expected: 1, run: "yarn install" },
    { expected: 0, run: "npm install -g pnpm" },
    { expected: 0, run: "pnpm install --prod" },
    { expected: 0, run: "npm ci --only=production" },
    { expected: 0, run: "NODE_ENV=production npm install" },
    { expected: 0, run: "yarn install --production" },
    { expected: 0, run: "bun install --production" },
    { expected: 0, run: "npm install express" },
    { expected: 0, run: "npm ci && npm run build && npm prune --production" },
    { expected: 0, run: "yarn install --production=true" },
    { expected: 1, run: "yarn install --production=false" },
    // Bun installs devDependencies whatever NODE_ENV says.
    { expected: 1, run: "NODE_ENV=production bun install" },
    { expected: 0, run: "NODE_ENV=production bun install --production" },
    { expected: 0, run: "NODE_ENV=production yarn install" },
    { expected: 1, run: "NODE_ENV=production pnpm install" },
    // npm's own switches, set inline before the command.
    { expected: 0, run: "NPM_CONFIG_PRODUCTION=true npm ci" },
    { expected: 0, run: "npm_config_production=true npm ci" },
    { expected: 0, run: "NPM_CONFIG_OMIT=dev npm ci" },
    { expected: 0, run: "npm_config_omit=dev npm install" },
    { expected: 1, run: "NPM_CONFIG_PRODUCTION=false npm ci" },
    { expected: 1, run: "NPM_CONFIG_OMIT=optional npm ci" },
    { expected: 1, run: "NPM_CONFIG_PRODUCTION=true yarn install" },
    { expected: 1, run: "NPM_CONFIG_OMIT=dev pnpm install" },
    { expected: 1, run: "MY_NPM_CONFIG_OMIT=dev npm ci" },
    // Command-line flags outrank the environment. A type in include is never
    // omitted, and a command-line omit or production replaces the
    // environment's.
    { expected: 1, run: "NPM_CONFIG_OMIT=dev npm ci --include=dev" },
    { expected: 1, run: "npm_config_omit=dev npm ci --include=dev" },
    { expected: 1, run: "NPM_CONFIG_PRODUCTION=true npm ci --include=dev" },
    {
      expected: 1,
      run: "NPM_CONFIG_PRODUCTION=true npm ci --production=false",
    },
    { expected: 1, run: "NPM_CONFIG_OMIT=dev npm ci --omit=optional" },
    { expected: 1, run: "NPM_CONFIG_OMIT=dev NPM_CONFIG_INCLUDE=dev npm ci" },
    { expected: 1, run: "NPM_CONFIG_OMIT=dev npm ci --production=false" },
    { expected: 1, run: "export NPM_CONFIG_OMIT=dev && npm ci --include=dev" },
    { expected: 1, run: "export NODE_ENV=production && npm ci --include=dev" },
    { expected: 1, run: "NODE_ENV=production npm ci --omit=optional" },
    { expected: 1, run: "NODE_ENV=production npm ci --production=false" },
    { expected: 1, run: "npm ci --omit=dev --include=dev" },
    { expected: 1, run: "npm ci --production --include=dev" },
    { expected: 1, run: "npm ci --production=false" },
    { expected: 0, run: "npm ci --omit=dev" },
    { expected: 0, run: "npm ci --omit=optional --omit=dev" },
    { expected: 0, run: "npm ci --production" },
    { expected: 0, run: "npm ci --production=true" },
    { expected: 0, run: "npm ci --only=prod" },
    { expected: 0, run: "NPM_CONFIG_OMIT=dev npm ci --ignore-scripts" },
    { expected: 0, run: "NPM_CONFIG_OMIT=dev npm ci --omit=dev" },
    { expected: 0, run: "NPM_CONFIG_OMIT=optional npm ci --omit=dev" },
    { expected: 0, run: "NPM_CONFIG_PRODUCTION=false npm ci --production" },
    { expected: 0, run: "NPM_CONFIG_PRODUCTION=false npm ci --omit=dev" },
    {
      expected: 0,
      run: "NPM_CONFIG_OMIT=dev npm ci --include=optional --omit=dev",
    },
    { expected: 0, run: "NPM_CONFIG_INCLUDE=dev npm ci --omit=dev" },
    // An export reaches the installs after it, a plain assignment does not.
    { expected: 0, run: "export NODE_ENV=production && npm ci" },
    { expected: 0, run: "export NODE_ENV=production; yarn install" },
    { expected: 0, run: "export NPM_CONFIG_OMIT=dev && npm ci" },
    { expected: 0, run: "export NPM_CONFIG_PRODUCTION=true && npm ci" },
    { expected: 0, run: "export A=1 NODE_ENV=production && npm ci" },
    { expected: 1, run: "export NODE_ENV=production && bun install" },
    { expected: 1, run: "export NODE_ENV=development && npm ci" },
    { expected: 1, run: "npm ci && export NODE_ENV=production" },
    { expected: 1, run: "NODE_ENV=production; npm ci" },
    { expected: 1, run: "export NODE_ENV=production && NODE_ENV=dev npm ci" },
  ];

  test.each(devDependencyCases)(
    "avoid-dev-dependencies: RUN $run reports $expected",
    ({ expected, run }) => {
      const diagnostics = avoidDevDependencies.check(
        parseDockerfile(`FROM node:22-alpine\nRUN ${run}`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  const nodeEnvCases = [
    { dockerfile: "ENV NODE_ENV=production\nRUN npm ci", expected: 0 },
    {
      dockerfile: "ENV NODE_ENV production\nRUN yarn install --frozen-lockfile",
      expected: 0,
    },
    {
      dockerfile: 'ENV PORT=3000 NODE_ENV="production"\nRUN npm install',
      expected: 0,
    },
    // pnpm 10 and later install devDependencies whatever NODE_ENV says.
    { dockerfile: "ENV NODE_ENV=production\nRUN pnpm install", expected: 1 },
    {
      dockerfile: "ENV NODE_ENV=production\nRUN pnpm install --prod",
      expected: 0,
    },
    { dockerfile: "RUN npm ci\nENV NODE_ENV=production", expected: 1 },
    { dockerfile: "ENV NODE_ENV=development\nRUN npm ci", expected: 1 },
    {
      dockerfile:
        "ENV NODE_ENV=production\nENV NODE_ENV=development\nRUN npm ci",
      expected: 1,
    },
    { dockerfile: "ENV MY_NODE_ENV=production\nRUN npm ci", expected: 1 },
    { dockerfile: "ENV NODE_ENV=production\nRUN bun install", expected: 1 },
    { dockerfile: "ENV NPM_CONFIG_PRODUCTION=true\nRUN npm ci", expected: 0 },
    { dockerfile: "ENV npm_config_production=true\nRUN npm ci", expected: 0 },
    { dockerfile: "ENV NPM_CONFIG_OMIT=dev\nRUN npm ci", expected: 0 },
    { dockerfile: "ENV NPM_CONFIG_OMIT dev\nRUN npm install", expected: 0 },
    {
      dockerfile:
        'ENV NPM_CONFIG_LOGLEVEL=warn NPM_CONFIG_PRODUCTION="true"\nRUN npm ci',
      expected: 0,
    },
    {
      dockerfile:
        "ENV NPM_CONFIG_PRODUCTION=true\nENV NPM_CONFIG_PRODUCTION=false\nRUN npm ci",
      expected: 1,
    },
    { dockerfile: "RUN npm ci\nENV NPM_CONFIG_OMIT=dev", expected: 1 },
    // Command-line flags outrank the environment.
    {
      dockerfile: "ENV NPM_CONFIG_OMIT=dev\nRUN npm ci --omit=optional",
      expected: 1,
    },
    {
      dockerfile:
        "ENV NPM_CONFIG_PRODUCTION=true\nRUN npm ci --production=false",
      expected: 1,
    },
    {
      dockerfile: "ENV NPM_CONFIG_PRODUCTION=true\nRUN npm ci --include=dev",
      expected: 1,
    },
    {
      dockerfile: "ENV NPM_CONFIG_OMIT=dev\nRUN npm ci --include=dev",
      expected: 1,
    },
    {
      dockerfile: "ENV NPM_CONFIG_OMIT=dev NPM_CONFIG_INCLUDE=dev\nRUN npm ci",
      expected: 1,
    },
    {
      dockerfile:
        "ENV NPM_CONFIG_OMIT=dev\nENV NPM_CONFIG_INCLUDE=dev\nRUN npm ci",
      expected: 1,
    },
    {
      dockerfile:
        "ENV NPM_CONFIG_OMIT=dev\nENV npm_config_include dev\nRUN npm ci",
      expected: 1,
    },
    {
      dockerfile:
        "ENV NPM_CONFIG_OMIT=dev NPM_CONFIG_INCLUDE=dev\nENV NPM_CONFIG_INCLUDE=optional\nRUN npm ci",
      expected: 0,
    },
    {
      dockerfile: "ENV NODE_ENV=production\nRUN npm ci --include=dev",
      expected: 1,
    },
    {
      dockerfile: "ENV NODE_ENV=production\nRUN npm ci --omit=optional",
      expected: 1,
    },
    {
      dockerfile:
        "ENV NODE_ENV=production\nENV NPM_CONFIG_OMIT=optional\nRUN npm ci",
      expected: 1,
    },
    {
      dockerfile: "ENV NPM_CONFIG_PRODUCTION=true\nRUN npm ci --ignore-scripts",
      expected: 0,
    },
    {
      dockerfile: "ENV NPM_CONFIG_OMIT=dev\nRUN npm ci --omit=dev",
      expected: 0,
    },
    {
      dockerfile: "ENV NPM_CONFIG_OMIT=optional\nRUN npm ci --omit=dev",
      expected: 0,
    },
    {
      dockerfile: "ENV NPM_CONFIG_PRODUCTION=false\nRUN npm ci --production",
      expected: 0,
    },
    {
      dockerfile:
        'ENV NPM_CONFIG_LOGLEVEL=warn NPM_CONFIG_OMIT="dev"\nRUN npm ci',
      expected: 0,
    },
    // A quoted value that mentions a setting does not set it.
    { dockerfile: 'ENV FOO="a npm_config_omit=dev"\nRUN npm ci', expected: 1 },
    {
      dockerfile: "ENV FOO='x NPM_CONFIG_PRODUCTION=true'\nRUN npm ci",
      expected: 1,
    },
    {
      dockerfile: 'ENV FOO="a npm_config_omit=dev" BAR=1\nRUN npm ci',
      expected: 1,
    },
    {
      dockerfile:
        'ENV FOO="a npm_config_omit=dev" NPM_CONFIG_OMIT=dev\nRUN npm ci',
      expected: 0,
    },
    { dockerfile: "ENV NPM_CONFIG_OMIT=dev\nRUN pnpm install", expected: 1 },
    {
      dockerfile: "ENV NPM_CONFIG_PRODUCTION=true\nRUN yarn install",
      expected: 1,
    },
    { dockerfile: "ENV MY_NPM_CONFIG_OMIT=dev\nRUN npm ci", expected: 1 },
    {
      dockerfile: "ENV NODE_ENV=production\nRUN bun install --production",
      expected: 0,
    },
  ];

  test.each(nodeEnvCases)(
    "avoid-dev-dependencies: $dockerfile reports $expected",
    ({ dockerfile, expected }) => {
      const diagnostics = avoidDevDependencies.check(
        parseDockerfile(`FROM node:22-alpine\n${dockerfile}`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  test("avoid-dev-dependencies: ENV NODE_ENV follows the FROM chain", () => {
    const inherited = parseDockerfile(`
      FROM node:22-alpine AS base
      ENV NODE_ENV=production
      FROM base
      RUN npm ci
    `);

    expect(avoidDevDependencies.check(inherited, "Dockerfile")).toHaveLength(0);

    // A fresh base image does not inherit the build stage's ENV.
    const freshBase = parseDockerfile(`
      FROM node:22-alpine AS build
      ENV NODE_ENV=production
      FROM node:22-alpine
      RUN npm ci
    `);

    expect(avoidDevDependencies.check(freshBase, "Dockerfile")).toHaveLength(1);
  });

  const hostileInstallRuns = [
    `ENV ${" ".repeat(200_000)}`,
    `ENV ${"npm_config_omit ".repeat(14_000)}`,
    `ENV ${"npm_config_omit=".repeat(13_000)}`,
    `ENV ${'A="npm_config_omit=dev" '.repeat(8000)}`,
    `RUN npm ci ${"--omit=dev ".repeat(18_000)}`,
    `RUN ${"export ".repeat(28_000)}`,
    `RUN ${"NPM_CONFIG_OMIT=dev ".repeat(10_000)}npm ci`,
  ];

  test.each(hostileInstallRuns)(
    "avoid-dev-dependencies: a 200,000 character hostile instruction is scanned in linear time",
    (line) => {
      const instructions = parseDockerfile(`FROM node:22\n${line}`);

      const milliseconds = leastCpuMilliseconds(() => {
        avoidDevDependencies.check(unread(instructions), "Dockerfile");
      }, RUN_TIME_LIMIT_MS);

      expect(milliseconds).toBeLessThan(RUN_TIME_LIMIT_MS);
    }
  );

  test("avoid-dev-dependencies: ENV NPM_CONFIG_OMIT follows the FROM chain", () => {
    const inherited = parseDockerfile(`
      FROM node:22-alpine AS base
      ENV NPM_CONFIG_OMIT=dev
      FROM base
      RUN npm ci
    `);

    expect(avoidDevDependencies.check(inherited, "Dockerfile")).toHaveLength(0);

    const freshBase = parseDockerfile(`
      FROM node:22-alpine AS build
      ENV NPM_CONFIG_OMIT=dev
      FROM node:22-alpine
      RUN npm ci
    `);

    expect(avoidDevDependencies.check(freshBase, "Dockerfile")).toHaveLength(1);
  });

  // The usual way to copy the build argument into the environment.
  const ENV_FROM_ARG = `ENV NODE_ENV=\${NODE_ENV}`;

  // RUN sees an ARG of its own stage or of a stage it is built FROM. Of an ARG
  // and an ENV with the same name the lower one wins, as `dispatchArg` in
  // BuildKit's convert.go sets the environment too.
  // An ARG before the first FROM only gives the default to an
  // `ARG NODE_ENV` inside a stage.
  const nodeEnvArgCases = [
    {
      dockerfile: `FROM node:22-alpine\nARG NODE_ENV=production\n${ENV_FROM_ARG}\nRUN npm ci`,
      expected: 0,
    },
    {
      dockerfile:
        'FROM node:22-alpine\nARG NODE_ENV="production"\nENV NODE_ENV=$NODE_ENV\nRUN npm ci',
      expected: 0,
    },
    {
      dockerfile: "FROM node:22-alpine\nARG NODE_ENV=production\nRUN npm ci",
      expected: 0,
    },
    {
      dockerfile: `FROM node:22-alpine\nARG NODE_ENV=development\n${ENV_FROM_ARG}\nRUN npm ci`,
      expected: 1,
    },
    {
      dockerfile: `ARG NODE_ENV=production\nFROM node:22-alpine\n${ENV_FROM_ARG}\nRUN npm ci`,
      expected: 1,
    },
    {
      dockerfile: `ARG NODE_ENV=production\nFROM node:22-alpine\nARG NODE_ENV\n${ENV_FROM_ARG}\nRUN npm ci`,
      expected: 0,
    },
    {
      dockerfile: `FROM node:22-alpine AS base\nARG NODE_ENV=production\nFROM base\n${ENV_FROM_ARG}\nRUN npm ci`,
      expected: 0,
    },
    {
      dockerfile: `FROM node:22-alpine AS build\nARG NODE_ENV=production\nFROM node:22-alpine\n${ENV_FROM_ARG}\nRUN npm ci`,
      expected: 1,
    },
    {
      dockerfile:
        "FROM node:22-alpine\nENV NODE_ENV=development\nARG NODE_ENV=production\nRUN npm ci",
      expected: 0,
    },
    {
      dockerfile:
        "FROM node:22-alpine\nENV NODE_ENV=production\nARG NODE_ENV=development\nRUN npm ci",
      expected: 1,
    },
    {
      dockerfile: `FROM oven/bun:1\nARG NODE_ENV=production\n${ENV_FROM_ARG}\nRUN bun install`,
      expected: 1,
    },
  ];

  test.each(nodeEnvArgCases)(
    "avoid-dev-dependencies: $dockerfile reports $expected",
    ({ dockerfile, expected }) => {
      const diagnostics = avoidDevDependencies.check(
        parseDockerfile(dockerfile),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  test("avoid-dev-dependencies audits stages the final image inherits", () => {
    // Issue #90: FROM <previous stage> carries that stage's layers into the
    // final image, so a dev install there ships too.
    const inheritedDev = parseDockerfile(`
      FROM node:22 AS deps
      RUN npm install
      FROM deps AS final
      CMD ["node", "x.js"]
    `);

    const diags = avoidDevDependencies.check(inheritedDev, "Dockerfile");
    expect(diags).toHaveLength(1);
    expect(diags[0].line).toBe(3);

    const inheritedClean = parseDockerfile(`
      FROM node:22 AS deps
      RUN npm ci --omit=dev
      FROM deps AS final
      CMD ["node", "x.js"]
    `);

    expect(
      avoidDevDependencies.check(inheritedClean, "Dockerfile")
    ).toHaveLength(0);

    // A discarded builder stage (not in the final stage's FROM chain) still
    // does not report.
    const discardedBuilder = parseDockerfile(`
      FROM node:22 AS builder
      RUN npm install
      FROM node:22 AS runner
      COPY --from=builder /app/dist ./dist
      RUN npm ci --omit=dev
    `);

    expect(
      avoidDevDependencies.check(discardedBuilder, "Dockerfile")
    ).toHaveLength(0);

    // The default build target is the LAST stage, so a trailing helper stage
    // is what actually ships and its dev install still reports.
    const trailingTestStage = parseDockerfile(`
      FROM node:22 AS build
      RUN npm install
      FROM node:22 AS final
      RUN npm ci --omit=dev
      FROM final AS test
      RUN npm install
    `);

    const trailing = avoidDevDependencies.check(
      trailingTestStage,
      "Dockerfile"
    );

    expect(trailing).toHaveLength(1);
    expect(trailing[0].line).toBe(7);
  });
});

describe("Best Practices Rules", () => {
  test.each(aptOptionCases)(
    "combine-apt-update-install: RUN $run reports $combine",
    ({ run, combine }) => {
      const diagnostics = combineAptUpdateInstall.check(
        parseDockerfile(`RUN ${run}`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(combine);
    }
  );

  test("combine-apt-update-install", () => {
    const uncombinedUpdate = parseDockerfile(`
      RUN apt-get update
    `);

    const diags1 = combineAptUpdateInstall.check(
      uncombinedUpdate,
      "Dockerfile"
    );

    expect(diags1).toHaveLength(1);
    expect(diags1[0].rule).toBe("docker-doctor/combine-apt-update-install");

    const uncombinedInstall = parseDockerfile(`
      RUN apt-get install -y git
    `);

    const diags2 = combineAptUpdateInstall.check(
      uncombinedInstall,
      "Dockerfile"
    );

    expect(diags2).toHaveLength(1);

    const combined = parseDockerfile(`
      RUN apt-get update && apt-get install -y git && rm -rf /var/lib/apt/lists/*
    `);

    const diags3 = combineAptUpdateInstall.check(combined, "Dockerfile");
    expect(diags3).toHaveLength(0);
  });

  // Each case is one Dockerfile and the rules it must report, so a
  // failure names the scenario instead of hiding the cases after it.
  const pipefailCases: {
    dockerfile: string;
    expectedRules: string[];
    name: string;
  }[] = [
    {
      dockerfile: `RUN wget -O - https://some.site | wc -l > /number`,
      expectedRules: ["docker-doctor/use-pipefail"],
      name: "reports pipelines without pipefail",
    },
    {
      dockerfile: `RUN set -o pipefail && wget -O - https://some.site | wc -l > /number`,
      expectedRules: [],
      name: "accepts pipelines with pipefail",
    },
    {
      dockerfile: `RUN echo "hello" > /msg`,
      expectedRules: [],
      name: "ignores commands without a pipeline",
    },
    // Issue #84: the SHELL directive the docs prescribe must clear the
    // warning, but only while it actually enables pipefail.
    {
      dockerfile: `
      FROM debian:bookworm-slim
      SHELL ["/bin/bash", "-o", "pipefail", "-c"]
      RUN curl -fsSL https://bun.sh/install | bash
    `,
      expectedRules: [],
      name: "a SHELL directive enabling pipefail clears the warning",
    },
    {
      dockerfile: `
      FROM debian:bookworm-slim
      SHELL ["/bin/bash", "-c"]
      RUN curl -fsSL https://bun.sh/install | bash
    `,
      expectedRules: ["docker-doctor/use-pipefail"],
      name: "a SHELL directive without pipefail does not",
    },
    // A stage-level SHELL with pipefail carries into a stage that builds
    // FROM the previous one (the image config inherits), but not into a
    // stage that starts from a fresh base image.
    {
      dockerfile: `
      FROM debian:bookworm-slim AS base
      SHELL ["/bin/bash", "-o", "pipefail", "-c"]
      FROM base AS app
      RUN curl -fsSL https://bun.sh/install | bash
    `,
      expectedRules: [],
      name: "a stage built FROM a previous stage inherits its SHELL",
    },
    {
      dockerfile: `
      FROM debian:bookworm-slim AS base
      SHELL ["/bin/bash", "-o", "pipefail", "-c"]
      FROM debian:bookworm-slim AS app
      RUN curl -fsSL https://bun.sh/install | bash
    `,
      expectedRules: ["docker-doctor/use-pipefail"],
      name: "a stage from a fresh base image does not inherit",
    },
    {
      dockerfile: `
      FROM debian:bookworm-slim AS a
      SHELL ["/bin/bash", "-o", "pipefail", "-c"]
      FROM a AS b
      FROM b AS c
      RUN curl -fsSL https://bun.sh/install | bash
    `,
      expectedRules: [],
      name: "stage inheritance chains across two hops",
    },
    {
      dockerfile: `
      FROM debian:bookworm-slim AS base
      SHELL ["/bin/bash", "-o", "pipefail", "-c"]
      FROM base --platform=linux/amd64 AS app
      FROM app AS final
      RUN curl -fsSL https://bun.sh/install | bash
    `,
      expectedRules: [],
      name: "stage inheritance survives a flag written after the base",
    },
    // The opposite direction of the substring bug: a RUN that sets another
    // shell option must not exempt a pipeline that merely mentions the word.
    {
      dockerfile: `
      RUN set -o errexit && cat pipefail | tee log
    `,
      expectedRules: ["docker-doctor/use-pipefail"],
      name: "another shell option does not exempt a bare pipefail mention",
    },
    {
      dockerfile: `
      RUN set -euo pipefail && curl -fsSL https://x.sh | sh
    `,
      expectedRules: [],
      name: "the combined short form counts",
    },
    // Exec-form RUN runs its own argv: SHELL does not apply, the argv
    // itself must configure pipefail.
    {
      dockerfile: `
      RUN ["/bin/bash", "-o", "pipefail", "-c", "curl -fsSL https://x.sh | sh"]
    `,
      expectedRules: [],
      name: "exec-form RUN configuring pipefail in its own argv",
    },
    {
      dockerfile: `
      FROM debian:bookworm-slim
      SHELL ["/bin/bash", "-o", "pipefail", "-c"]
      RUN ["/bin/sh", "-c", "curl -fsSL https://x.sh | sh"]
    `,
      expectedRules: ["docker-doctor/use-pipefail"],
      name: "exec-form RUN does not pick up the stage SHELL",
    },
    {
      dockerfile: `
      RUN set -e; case "$x" in a|b) echo ok;; esac
    `,
      expectedRules: [],
      name: "a case pattern separator is not a pipe",
    },
    {
      dockerfile: `
      RUN case "$(uname -m)" in x86_64|amd64) A=amd64;; aarch64|arm64) A=arm64;; esac && echo $A
    `,
      expectedRules: [],
      name: "case patterns after in and after a terminator",
    },
    {
      dockerfile: `
      RUN case "$ARCH" in \\
            amd64|x86_64) A=x ;; \\
            (arm64|aarch64) A=y ;; \\
          esac
    `,
      expectedRules: [],
      name: "case patterns on continued lines",
    },
    {
      dockerfile: `
      RUN case "$x" in a|b) curl -fsSL https://x.sh | sh ;; esac
    `,
      expectedRules: ["docker-doctor/use-pipefail"],
      name: "a real pipe inside a case body still reports",
    },
    {
      dockerfile: `
      RUN echo $((1|2))
    `,
      expectedRules: [],
      name: "a bitwise or inside arithmetic expansion is not a pipe",
    },
    {
      dockerfile: `
      RUN echo $(( (1|2) + 3 )) && echo $(cat f|sort)
    `,
      expectedRules: ["docker-doctor/use-pipefail"],
      name: "a pipe in command substitution next to arithmetic still reports",
    },
    {
      dockerfile: `
      RUN x=\${y:-a|b}; echo $x
    `,
      expectedRules: [],
      name: "a bar inside a parameter expansion is not a pipe",
    },
    {
      dockerfile: `
      RUN sed -i s/a\\|b/c/ file
    `,
      expectedRules: [],
      name: "an escaped bar is not a pipe",
    },
    {
      dockerfile: `
      RUN sed -i s/a\\|b/c/ file | sort
    `,
      expectedRules: ["docker-doctor/use-pipefail"],
      name: "an escaped bar does not hide a real pipe",
    },
    {
      dockerfile: `
      RUN make 2>&1 |& tee log
    `,
      expectedRules: ["docker-doctor/use-pipefail"],
      name: "a pipe that also carries stderr still reports",
    },
    {
      dockerfile: `
      RUN true || false
    `,
      expectedRules: [],
      name: "a logical or is not a pipe",
    },
    // Interior comment lines (stripped from args) must not flip the verdict.
    {
      dockerfile: `
      RUN apt-get update \\
      # TODO: use set -o pipefail here
      && curl -s https://x.sh | sh
    `,
      expectedRules: ["docker-doctor/use-pipefail"],
      name: "an interior comment mentioning pipefail does not exempt",
    },
    {
      dockerfile: `
      RUN apt-get update \\
      # TODO: avoid curl | sh
      && apt-get install -y curl
    `,
      expectedRules: [],
      name: "an interior comment containing a pipe does not trigger",
    },
    {
      dockerfile: "RUN <<EOF\ncurl -s https://x.sh | sh\nEOF\n",
      expectedRules: ["docker-doctor/use-pipefail"],
      name: "a pipe in a shell heredoc body is reported",
    },
    {
      dockerfile: "RUN <<EOF\n#!/bin/bash\ncurl -s https://x.sh | sh\nEOF\n",
      expectedRules: ["docker-doctor/use-pipefail"],
      name: "a pipe in a heredoc with a bash shebang is reported",
    },
    {
      dockerfile: "RUN <<EOF\n#!/usr/bin/env python3\nprint(1 | 2)\nEOF\n",
      expectedRules: [],
      name: "a heredoc with a python shebang is not shell",
    },
    {
      dockerfile: "RUN <<EOF\n#!/usr/bin/node\nconsole.log(1 | 2)\nEOF\n",
      expectedRules: [],
      name: "a heredoc with a node shebang is not shell",
    },
    {
      dockerfile: "RUN python3 <<EOF\nprint(1 | 2)\nEOF\n",
      expectedRules: [],
      name: "a heredoc fed to python3 is not shell",
    },
    {
      dockerfile:
        "RUN --mount=type=cache,target=/root/.cache perl <<EOF\nprint 1 | 2;\nEOF\n",
      expectedRules: [],
      name: "a heredoc fed to perl after RUN flags is not shell",
    },
    {
      dockerfile: "RUN python3 <<EOF | tee /tmp/log\nprint(1)\nEOF\n",
      expectedRules: ["docker-doctor/use-pipefail"],
      name: "a pipe in the header of a python heredoc is reported",
    },
  ];

  test.each(pipefailCases)(
    "use-pipefail: $name",
    ({ dockerfile, expectedRules }) => {
      const diagnostics = usePipefail.check(
        parseDockerfile(dockerfile),
        "Dockerfile"
      );

      expect(diagnostics.map((diagnostic) => diagnostic.rule)).toEqual(
        expectedRules
      );
    }
  );

  const hostilePipefailRuns = [
    "in a|".repeat(40_000),
    ";;a|".repeat(50_000),
    `in ${"a|".repeat(100_000)}`,
    `\${`.repeat(100_000),
    "$((".repeat(66_000),
    `\${}`.repeat(66_000),
    "\\|".repeat(100_000),
    "case x in a|b) ".repeat(13_000),
  ];

  test.each(hostilePipefailRuns)(
    "use-pipefail: a 200,000 character hostile RUN is scanned in linear time",
    (run) => {
      const instructions = parseDockerfile(`RUN ${run}`);

      const milliseconds = leastCpuMilliseconds(() => {
        usePipefail.check(unread(instructions), "Dockerfile");
      }, RUN_TIME_LIMIT_MS);

      expect(milliseconds).toBeLessThan(RUN_TIME_LIMIT_MS);
    }
  );

  test("use-pipefail flag regex", () => {
    // Direct guard on PIPEFAIL_SETTING_RE: accepts the spellings that set the
    // option, rejects commands that merely mention the word or pass it to a
    // non-shell flag.
    expect(PIPEFAIL_SETTING_RE.test("set -o pipefail && curl | sh")).toBe(true);
    expect(PIPEFAIL_SETTING_RE.test("set -euo pipefail && curl | sh")).toBe(
      true
    );
    expect(PIPEFAIL_SETTING_RE.test("bash -o pipefail -c curl | sh")).toBe(
      true
    );
    expect(
      PIPEFAIL_SETTING_RE.test(
        "ssh -o StrictHostKeyChecking=no h | grep pipefail"
      )
    ).toBe(false);
    expect(
      PIPEFAIL_SETTING_RE.test("set -o errexit && echo pipefail | tee log")
    ).toBe(false);
  });

  test("use-pipefail ignores pipes inside quoted arguments", () => {
    const quotedPipe = parseDockerfile(`
      FROM node:22-alpine
      RUN grep -E "foo|bar" /etc/passwd
    `);

    expect(usePipefail.check(quotedPipe, "Dockerfile")).toHaveLength(0);
  });

  const workdirCases = [
    { expected: 0, workdir: '"/app"' },
    { expected: 0, workdir: "'/my app'" },
    { expected: 1, workdir: '"app"' },
    { expected: 1, workdir: "app" },
  ];

  test.each(workdirCases)(
    "absolute-workdir: WORKDIR $workdir reports $expected",
    ({ expected, workdir }) => {
      const diagnostics = absoluteWorkdir.check(
        parseDockerfile(`WORKDIR ${workdir}`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  test("absolute-workdir", () => {
    const relative = parseDockerfile(`
      WORKDIR app/src
    `);

    const diags1 = absoluteWorkdir.check(relative, "Dockerfile");
    expect(diags1).toHaveLength(1);
    expect(diags1[0].rule).toBe("docker-doctor/absolute-workdir");

    const absolute = parseDockerfile(`
      WORKDIR /usr/src/app
    `);

    const diags2 = absoluteWorkdir.check(absolute, "Dockerfile");
    expect(diags2).toHaveLength(0);

    const variableWorkdir = parseDockerfile(`
      WORKDIR \${APP_HOME}
    `);

    expect(absoluteWorkdir.check(variableWorkdir, "Dockerfile")).toHaveLength(
      0
    );
  });

  test("avoid-run-cd", () => {
    const withCd = parseDockerfile(`
      RUN cd /app && npm run build
    `);

    const diags1 = avoidRunCd.check(withCd, "Dockerfile");
    expect(diags1).toHaveLength(1);
    expect(diags1[0].rule).toBe("docker-doctor/avoid-run-cd");

    const withoutCd = parseDockerfile(`
      WORKDIR /app
      RUN npm run build
    `);

    const diags2 = avoidRunCd.check(withoutCd, "Dockerfile");
    expect(diags2).toHaveLength(0);
  });

  test("avoid-run-cd ignores cd inside paths and strings", () => {
    const pathWithCd = parseDockerfile(`
      FROM node:22-alpine
      RUN mkdir -p /opt/cd && echo abcd
    `);

    expect(avoidRunCd.check(pathWithCd, "Dockerfile")).toHaveLength(0);

    const urlWithCd = parseDockerfile(`
      FROM node:22-alpine
      RUN wget https://example.com/cd.tar.gz
    `);

    expect(avoidRunCd.check(urlWithCd, "Dockerfile")).toHaveLength(0);

    const scriptNamedCd = parseDockerfile(`
      FROM node:22-alpine
      RUN ./scripts/cd-deploy.sh
    `);

    expect(avoidRunCd.check(scriptNamedCd, "Dockerfile")).toHaveLength(0);
  });

  test("avoid-run-cd flags cd in command position", () => {
    const leading = parseDockerfile(`
      FROM node:22-alpine
      RUN cd /app && npm ci
    `);

    expect(avoidRunCd.check(leading, "Dockerfile")).toHaveLength(1);

    const afterSemicolon = parseDockerfile(`
      FROM node:22-alpine
      RUN npm ci; cd /app
    `);

    expect(avoidRunCd.check(afterSemicolon, "Dockerfile")).toHaveLength(1);
  });

  test("sort-multiline-args", () => {
    const unsorted = parseDockerfile(`
      RUN apt-get update && apt-get install -y --no-install-recommends \\
        git \\
        curl \\
        tmux
    `);

    const diags1 = sortMultilineArgs.check(unsorted, "Dockerfile");
    expect(diags1).toHaveLength(1);
    expect(diags1[0].rule).toBe("docker-doctor/sort-multiline-args");

    const sorted = parseDockerfile(`
      RUN apt-get update && apt-get install -y --no-install-recommends \\
        curl \\
        git \\
        tmux
    `);

    const diags2 = sortMultilineArgs.check(sorted, "Dockerfile");
    expect(diags2).toHaveLength(0);
  });

  test("sort-multiline-args: a heredoc body ends the list at the newline", () => {
    const sortedHeredoc = parseDockerfile(
      [
        "RUN <<EOF",
        "apt-get update",
        "apt-get install -y --no-install-recommends \\",
        "    ca-certificates \\",
        "    curl",
        "rm -rf /var/lib/apt/lists/*",
        "EOF",
      ].join("\n")
    );

    expect(sortMultilineArgs.check(sortedHeredoc, "Dockerfile")).toHaveLength(
      0
    );

    const unsortedHeredoc = parseDockerfile(
      [
        "RUN <<EOF",
        "apt-get install -y \\",
        "    curl \\",
        "    ca-certificates",
        "EOF",
      ].join("\n")
    );

    expect(sortMultilineArgs.check(unsortedHeredoc, "Dockerfile")).toHaveLength(
      1
    );
  });

  test("sort-multiline-args ignores comment lines inside the list", () => {
    const sortedWithComment = parseDockerfile(`
      RUN apt-get update && apt-get install -y --no-install-recommends \\
        curl \\
        # version control
        git \\
        tmux
    `);

    expect(
      sortMultilineArgs.check(sortedWithComment, "Dockerfile")
    ).toHaveLength(0);
  });

  const packageListCases = [
    {
      dockerfile: `
      RUN set -eux; \\
        apt-get update; \\
        apt-get install -y --no-install-recommends \\
          ca-certificates \\
          curl \\
        ; \\
        rm -rf /var/lib/apt/lists/*
    `,
      expected: 0,
      name: "commands after a ; separator are not packages",
    },
    {
      dockerfile: `
      RUN apt-get install -y --no-install-recommends \\
        acl \\
        curl
    `,
      expected: 0,
      name: "options on the install line are not packages",
    },
    {
      dockerfile: `
      RUN apt-get install -y \\
        tmux \\
        curl \\
        && rm -rf /var/lib/apt/lists/*
    `,
      expected: 1,
      name: "an unsorted list before && still reports",
    },
    {
      dockerfile: `
      RUN apk add --no-cache \\
        curl \\
        bash
    `,
      expected: 1,
      name: "an unsorted apk list reports",
    },
    {
      dockerfile: `
      RUN apk add --no-cache --virtual mydeps \\
        gcc \\
        musl-dev
    `,
      expected: 0,
      name: "the apk --virtual group name is not a package",
    },
    {
      dockerfile: `
      RUN apk add -t mydeps -X https://dl-cdn.alpinelinux.org/alpine/edge/main \\
        gcc \\
        musl-dev
    `,
      expected: 0,
      name: "apk -t and -X values are not packages",
    },
    {
      dockerfile: `
      RUN apk add --no-cache --virtual .build-deps \\
        musl-dev \\
        gcc
    `,
      expected: 1,
      name: "an unsorted list after an apk --virtual group still reports",
    },
    {
      dockerfile: `
      RUN apt-get install -y -o quiet=2 -t bookworm-backports \\
        curl \\
        git
    `,
      expected: 0,
      name: "apt-get -o and -t values are not packages",
    },
    {
      dockerfile: `
      RUN dnf install -y \\
        tmux \\
        curl
    `,
      expected: 1,
      name: "an unsorted dnf list reports",
    },
  ];

  test.each(packageListCases)(
    "sort-multiline-args: $name",
    ({ dockerfile, expected }) => {
      const diagnostics = sortMultilineArgs.check(
        parseDockerfile(dockerfile),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  const useraddCases = [
    { expected: 1, run: "useradd -m -u 4000000 app" },
    { expected: 1, run: "useradd -u 100000 app" },
    { expected: 1, run: "useradd -u4000000 app" },
    { expected: 1, run: "useradd --uid 4000000 app" },
    { expected: 1, run: "useradd --uid=4000000 app" },
    { expected: 1, run: 'useradd -u "100000" app' },
    { expected: 1, run: "useradd -r -u 1234567 -g app app" },
    { expected: 1, run: "groupadd -r app && useradd -u 100000 -g app app" },
    { expected: 1, run: "useradd -u 100000 app && ls -l /home" },
    { expected: 1, run: "/usr/sbin/useradd -u 100000 app" },
    { expected: 1, run: "sudo useradd -u 100000 app" },
    { expected: 1, run: "HOME=/x useradd -u 100000 app" },
    { expected: 1, run: "--mount=type=cache,target=/x useradd -u 100000 app" },
    { expected: 1, run: "id app || useradd -cl -u 100000 app" },
    { expected: 1, run: '["useradd", "-u", "100000", "app"]' },
    { expected: 1, run: '["/bin/sh", "-c", "useradd -u 100000 app"]' },
    { expected: 0, run: "useradd -l -r -u 1001 app" },
    { expected: 0, run: "useradd -rl -u 100000 app" },
    {
      expected: 0,
      run: "groupadd -r app && useradd --no-log-init -r -u 100000 -g app app",
    },
    { expected: 0, run: "useradd -lu100000 app" },
    { expected: 0, run: "useradd -rlu100000 app" },
    { expected: 0, run: "useradd -lu 100000 app" },
    { expected: 0, run: '["useradd", "-l", "-u", "100000", "app"]' },
    { expected: 0, run: "useradd app" },
    { expected: 0, run: "useradd -r -g app app" },
    { expected: 0, run: "useradd --shell /sbin/nologin --system app" },
    { expected: 0, run: "useradd -m app 2>/dev/null || true" },
    { expected: 0, run: "useradd -u 1000 app" },
    { expected: 0, run: "useradd -u1000 app" },
    { expected: 0, run: "useradd -u 99999 app" },
    { expected: 0, run: "useradd --uid 1000 app" },
    { expected: 0, run: "useradd -u 65532 app" },
    { expected: 0, run: "useradd -u $APP_UID app" },
    { expected: 0, run: `useradd -u "\${APP_UID}" app` },
    { expected: 0, run: "useradd -u $(id -u) app" },
    { expected: 0, run: "useradd -gwheel app" },
    { expected: 0, run: "useradd -c 100000 app" },
    { expected: 0, run: "useradd app # -u 100000" },
    { expected: 0, run: 'echo "useradd -u 100000 app"' },
    { expected: 0, run: "echo 'useradd -u 100000 app'" },
    { expected: 0, run: "printf '%s\\n' useradd -u 100000" },
    { expected: 0, run: "userdel -r app" },
    { expected: 0, run: "apt-get install -y adduser-doc # useradd -u 100000" },
    { expected: 0, run: "grep useradd -u 100000 /etc/passwd" },
  ];

  test.each(useraddCases)(
    "useradd-no-log-init: RUN $run reports $expected",
    ({ expected, run }) => {
      const diagnostics = useraddNoLogInit.check(
        parseDockerfile(`RUN ${run}`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  const useraddCommandPositionCases = [
    { expected: 1, run: "if ! id app; then useradd -u 123456 app; fi" },
    { expected: 1, run: "set -e; if ! id app; then useradd -u 123456 app; fi" },
    {
      expected: 1,
      run: "if ! getent passwd app; then \\\n  useradd -u 123456 app; \\\nfi",
    },
    { expected: 1, run: "if useradd -u 123456 app; then echo ok; fi" },
    { expected: 1, run: "if id app; then :; else useradd -u 123456 app; fi" },
    {
      expected: 1,
      run: "if id a; then :; elif useradd -u 123456 app; then :; fi",
    },
    { expected: 1, run: "{ useradd -u 123456 app; }" },
    { expected: 1, run: "! useradd -u 123456 app" },
    { expected: 1, run: "for u in a b; do useradd -u 123456 $u; done" },
    { expected: 1, run: "while read u; do useradd -u 123456 $u; done" },
    { expected: 1, run: "until useradd -u 123456 app; do sleep 1; done" },
    { expected: 1, run: "exec useradd -u 123456 app" },
    { expected: 1, run: "exec -a name useradd -u 123456 app" },
    { expected: 1, run: "env useradd -u 123456 app" },
    { expected: 1, run: "env NAME=value useradd -u 123456 app" },
    { expected: 1, run: "env -i -u HOME useradd -u 123456 app" },
    { expected: 1, run: "/usr/bin/env useradd -u 123456 app" },
    { expected: 1, run: "command useradd -u 123456 app" },
    { expected: 1, run: "command -p useradd -u 123456 app" },
    { expected: 1, run: "sudo -E useradd -u 123456 app" },
    { expected: 1, run: "sudo -u root useradd -u 123456 app" },
    { expected: 1, run: "sudo -Eu root useradd -u 123456 app" },
    { expected: 1, run: "sudo --user=root useradd -u 123456 app" },
    { expected: 1, run: "sudo --user root -- useradd -u 123456 app" },
    { expected: 1, run: "sudo env NAME=value useradd -u 123456 app" },
    { expected: 1, run: "time useradd -u 123456 app" },
    { expected: 1, run: "time -p useradd -u 123456 app" },
    { expected: 1, run: "time --output /tmp/t useradd -u 123456 app" },
    { expected: 1, run: "nice useradd -u 123456 app" },
    { expected: 1, run: "nice -n 10 useradd -u 123456 app" },
    { expected: 1, run: "nice -10 useradd -u 123456 app" },
    { expected: 1, run: "xargs useradd -u 123456 < /dev/null" },
    { expected: 1, run: "xargs -n1 useradd -u 123456" },
    { expected: 1, run: "xargs -I {} useradd -u 123456 {}" },
    { expected: 0, run: "if ! id app; then useradd -l -u 123456 app; fi" },
    { expected: 0, run: "if ! id app; then useradd -u 1000 app; fi" },
    { expected: 0, run: "{ useradd -u 123456 --no-log-init app; }" },
    { expected: 0, run: "for u in a b; do useradd -l -u 123456 $u; done" },
    { expected: 0, run: "exec useradd -l -u 123456 app" },
    { expected: 0, run: "env NAME=value useradd -l -u 123456 app" },
    { expected: 0, run: "sudo -E useradd -l -u 123456 app" },
    { expected: 0, run: "time useradd -l -u 123456 app" },
    { expected: 0, run: "xargs useradd -l -u 123456" },
    { expected: 0, run: 'echo "useradd -u 123456"' },
    { expected: 0, run: "if true; then echo useradd -u 123456 app; fi" },
    { expected: 0, run: "adduser -u 123456 app" },
    { expected: 0, run: "adduser --uid 123456 app" },
    { expected: 0, run: "command -v useradd" },
    { expected: 0, run: "command -V useradd" },
    { expected: 0, run: "if command -v useradd; then echo yes; fi" },
    { expected: 0, run: "which useradd" },
    { expected: 0, run: "type useradd" },
    { expected: 0, run: "exec echo useradd -u 123456 app" },
    { expected: 0, run: "env NAME=useradd echo -u 123456 app" },
    { expected: 0, run: "sudo -u useradd ls -u 123456" },
    { expected: 0, run: "nice -n 10 echo useradd -u 123456 app" },
    { expected: 0, run: "xargs -I useradd echo -u 123456" },
    { expected: 0, run: "time echo useradd -u 123456 app" },
  ];

  test.each(useraddCommandPositionCases)(
    "useradd-no-log-init: RUN $run reports $expected",
    ({ expected, run }) => {
      const diagnostics = useraddNoLogInit.check(
        parseDockerfile(`RUN ${run}`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  const useraddHeredocCases = [
    {
      expected: 1,
      name: "a plain body line",
      run: ["RUN <<EOF", "set -e", "useradd -u 123456 app", "EOF"],
    },
    {
      expected: 1,
      name: "a body line continued with a backslash",
      run: ["RUN <<EOF", "useradd \\", "  -u 123456 app", "EOF"],
    },
    {
      expected: 1,
      name: "a RUN flag before the opener",
      run: [
        "RUN --mount=type=cache,target=/var/cache <<EOF",
        "useradd -u 123456 app",
        "EOF",
      ],
    },
    {
      expected: 1,
      name: "a quoted delimiter",
      run: ["RUN <<'EOT'", "useradd -u 123456 app", "EOT"],
    },
    {
      expected: 1,
      name: "an indented body with <<-",
      run: ["RUN <<-EOF", "\tuseradd -u 123456 app", "\tEOF"],
    },
    {
      expected: 1,
      name: "a useradd after a command in the same body",
      run: [
        "RUN <<EOF",
        "groupadd -g 123456 app",
        "useradd -u 123456 app",
        "EOF",
      ],
    },
    {
      expected: 1,
      name: "a -l on another body line",
      run: [
        "RUN <<EOF",
        "useradd -l -u 123457 other",
        "useradd -u 123456 app",
        "EOF",
      ],
    },
    {
      expected: 0,
      name: "-l after a backslash continuation",
      run: ["RUN <<EOF", "useradd -l \\", "  -u 123456 app", "EOF"],
    },
    {
      expected: 0,
      name: "--no-log-init in the body",
      run: ["RUN <<EOF", "useradd --no-log-init -u 123456 app", "EOF"],
    },
    {
      expected: 0,
      name: "a small UID",
      run: ["RUN <<EOF", "useradd -u 1000 app", "EOF"],
    },
    {
      expected: 0,
      name: "no -u",
      run: ["RUN <<EOF", "set -e", "useradd app", "EOF"],
    },
    {
      expected: 0,
      name: "useradd named in an echo",
      run: ["RUN <<EOF", 'echo "useradd -u 123456 app"', "EOF"],
    },
    {
      expected: 0,
      name: "a comment line",
      run: ["RUN <<EOF", "# useradd -u 123456 app", "EOF"],
    },
    {
      expected: 0,
      name: "a heredoc that feeds a file, not the shell",
      run: ["RUN cat <<EOF > /etc/motd", "useradd -u 123456 app", "EOF"],
    },
  ];

  test.each(useraddHeredocCases)(
    "useradd-no-log-init: heredoc RUN with $name reports $expected",
    ({ expected, run }) => {
      const diagnostics = useraddNoLogInit.check(
        parseDockerfile(["FROM debian:12", ...run].join("\n")),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  test("useradd-no-log-init: a heredoc body reports the line of its RUN", () => {
    const diagnostics = useraddNoLogInit.check(
      parseDockerfile(
        ["FROM debian:12", "RUN <<EOF", "useradd -u 123456 app", "EOF"].join(
          "\n"
        )
      ),
      "Dockerfile"
    );

    expect(diagnostics.map((d) => d.line)).toEqual([2]);
  });

  test("useradd-no-log-init: a useradd inside a multi-line RUN is found", () => {
    const withoutFlag = parseDockerfile(`
      RUN set -eux; \\
        groupadd --gid 100000 app; \\
        useradd --uid 100000 --gid app app
    `);

    const diags = useraddNoLogInit.check(withoutFlag, "Dockerfile");
    expect(diags).toHaveLength(1);
    expect(diags[0].rule).toBe("docker-doctor/useradd-no-log-init");
    expect(diags[0].message).toContain("a large UID");

    const withFlag = parseDockerfile(`
      RUN groupadd --gid 100000 app && \\
        useradd --no-log-init --uid 100000 --gid app app
    `);

    expect(useraddNoLogInit.check(withFlag, "Dockerfile")).toHaveLength(0);
  });

  const hostileUseraddRuns = [
    `${"a ".repeat(50_000)}useradd -u 100000 ${"'\\\\ ".repeat(20_000)}`,
    "useradd ".repeat(25_000),
    "useradd;".repeat(25_000),
    `useradd ${"$(".repeat(100_000)}`,
  ];

  test.each(hostileUseraddRuns)(
    "useradd-no-log-init: a 200,000 character hostile RUN is scanned in linear time",
    (run) => {
      const instructions = parseDockerfile(`RUN ${run}`);

      const milliseconds = leastCpuMilliseconds(() => {
        useraddNoLogInit.check(unread(instructions), "Dockerfile");
      }, RUN_TIME_LIMIT_MS);

      expect(milliseconds).toBeLessThan(RUN_TIME_LIMIT_MS);
    }
  );

  test("useradd-no-log-init: a 200,000 character heredoc body is scanned in linear time", () => {
    const body = "echo useradd -u 12345\n".repeat(9000);
    const instructions = parseDockerfile(`RUN <<EOF\n${body}EOF`);

    const milliseconds = leastCpuMilliseconds(() => {
      useraddNoLogInit.check(unread(instructions), "Dockerfile");
    }, RUN_TIME_LIMIT_MS);

    expect(milliseconds).toBeLessThan(RUN_TIME_LIMIT_MS);
  });

  test("require-healthcheck", () => {
    const withoutHealth = parseDockerfile(`
        FROM node:22-alpine
        EXPOSE 3000
      `);

    const diags1 = requireHealthcheck.check(withoutHealth, "Dockerfile");
    expect(diags1).toHaveLength(1);

    const withHealth = parseDockerfile(`
        FROM node:22-alpine
        HEALTHCHECK --interval=30s --timeout=3s CMD curl -f http://localhost/ || exit 1
      `);

    const diags2 = requireHealthcheck.check(withHealth, "Dockerfile");
    expect(diags2).toHaveLength(0);

    const multiStageWithHealth = parseDockerfile(`
      FROM node:22-alpine AS build
      RUN npm run build
      FROM node:22-alpine
      COPY --from=build /app/dist ./dist
      EXPOSE 3000
      HEALTHCHECK --interval=30s --timeout=3s CMD curl -f http://localhost:3000/health || exit 1
      CMD ["node", "dist/index.js"]
    `);

    expect(
      requireHealthcheck.check(multiStageWithHealth, "Dockerfile")
    ).toHaveLength(0);
  });

  test("prefer-copy-over-add", () => {
    const addFile = parseDockerfile(`
        ADD file.txt /app/file.txt
      `);

    const diags1 = preferCopyOverAdd.check(addFile, "Dockerfile");
    expect(diags1).toHaveLength(1);

    const addArchive = parseDockerfile(`
        ADD archive.tar.gz /app/
      `);

    const diags2 = preferCopyOverAdd.check(addArchive, "Dockerfile");
    expect(diags2).toHaveLength(0);

    const addArchiveWithChown = parseDockerfile(`
      ADD --chown=node:node archive.tar.gz /app/
    `);

    expect(
      preferCopyOverAdd.check(addArchiveWithChown, "Dockerfile")
    ).toHaveLength(0);
  });

  const addSourceCases = [
    { args: "rootfs.tar.xz /", expected: 0 },
    { args: "base.tar.bz2 /", expected: 0 },
    { args: "app.tgz /app", expected: 0 },
    { args: "archive.tar.zst /opt/", expected: 0 },
    { args: "archive.tzst /opt/", expected: 0 },
    {
      args: '--chown=node:node ["git@github.com:moby/buildkit.git#v0.14.1:docs", "/src/"]',
      expected: 0,
    },
    {
      args: '"git@github.com:moby/buildkit.git#v0.14.1:docs" /src/',
      expected: 0,
    },
    { args: "ssh://github.com/moby/buildkit.git /src/", expected: 0 },
    { args: "git://github.com/moby/buildkit.git /src/", expected: 0 },
    { args: "repo.git /src/", expected: 1 },
    { args: "foo@bar.txt /tmp/", expected: 1 },
    { args: "file.zst /tmp/", expected: 1 },
    { args: "app.zip /app", expected: 1 },
    { args: "config.json /etc/", expected: 1 },
  ];

  test.each(addSourceCases)(
    "prefer-copy-over-add: ADD $args reports $expected",
    ({ args, expected }) => {
      const diagnostics = preferCopyOverAdd.check(
        parseDockerfile(`ADD ${args}`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  test("use-exec-form", () => {
    const shellForm = parseDockerfile(`
        CMD node index.js
      `);

    const diags1 = useExecForm.check(shellForm, "Dockerfile");
    expect(diags1).toHaveLength(1);

    const execForm = parseDockerfile(`
        CMD ["node", "index.js"]
      `);

    const diags2 = useExecForm.check(execForm, "Dockerfile");
    expect(diags2).toHaveLength(0);

    const entrypointExecForm = parseDockerfile(`
      ENTRYPOINT ["docker-entrypoint.sh"]
    `);

    expect(useExecForm.check(entrypointExecForm, "Dockerfile")).toHaveLength(0);

    // Bracket-wrapped but not a JSON array: Docker runs these through
    // /bin/sh -c, so they are shell form and must be reported.
    const unquotedTokens = parseDockerfile(`
      CMD [node, index.js]
    `);

    expect(useExecForm.check(unquotedTokens, "Dockerfile")).toHaveLength(1);

    const singleQuoted = parseDockerfile(`
      ENTRYPOINT ['docker-entrypoint.sh']
    `);

    expect(useExecForm.check(singleQuoted, "Dockerfile")).toHaveLength(1);

    const trailingComma = parseDockerfile(`
      CMD ["node", "index.js",]
    `);

    expect(useExecForm.check(trailingComma, "Dockerfile")).toHaveLength(1);
  });

  test("require-labels", () => {
    const withoutLabels = parseDockerfile(`
        FROM node:22-alpine
      `);

    const diags1 = requireLabels.check(withoutLabels, "Dockerfile");
    expect(diags1).toHaveLength(1);

    const withLabels = parseDockerfile(`
        LABEL maintainer="me"
      `);

    const diags2 = requireLabels.check(withLabels, "Dockerfile");
    expect(diags2).toHaveLength(0);

    const withOciLabels = parseDockerfile(`
      LABEL org.opencontainers.image.authors="team@example.com" org.opencontainers.image.version="1.0.0"
    `);

    expect(requireLabels.check(withOciLabels, "Dockerfile")).toHaveLength(0);
  });

  test("require-labels ignores labels copied from a discarded build stage", () => {
    const code = [
      "ARG TAG=3.21",
      "FROM node:22 AS build",
      "LABEL team=red",
      "FROM alpine:$TAG",
      "COPY --from=build /app /app",
    ].join("\r\n");

    expect(
      requireLabels.check(parseDockerfile(code), "Dockerfile")
    ).toMatchObject([{ line: 4, severity: "info" }]);
  });

  test("require-labels follows named parents but not their other children", () => {
    const base = "FROM node:22 AS Base\nFROM base AS sibling\nLABEL team=red\n";

    const lines = (target: string) =>
      requireLabels
        .check(
          parseDockerfile(
            `${base}FROM --platform=linux/amd64 ${target} AS mid\nFROM mid`
          ),
          "Dockerfile"
        )
        .map(({ line }) => line);

    expect(lines("SIBLING")).toEqual([]);
    expect(lines("base")).toEqual([5]);
    expect(lines("sibling:3")).toEqual([5]);
  });

  test("require-labels inherits only when a build argument selects a labeled parent", () => {
    for (const { target, expected } of [
      { expected: [], target: "build" },
      { expected: [4], target: "build:3.21" },
    ]) {
      const code = [
        `ARG TARGET=${target}`,
        "FROM alpine:3.21 AS build",
        "LABEL team=red",
        `FROM \${TARGET}`,
      ].join("\n");

      expect(
        requireLabels
          .check(parseDockerfile(code), "Dockerfile")
          .map(({ line }) => line)
      ).toEqual(expected);
    }
  });

  test("require-labels locates the first stage after directives and ARG", () => {
    expect(
      requireLabels.check(
        parseDockerfile(
          "# syntax=docker/dockerfile:1\nARG TAG=3.21\nFROM alpine:$TAG"
        ),
        "Dockerfile"
      )
    ).toMatchObject([{ line: 3 }]);
  });
});

describe("BuildKit RUN flags", () => {
  const CACHE_MOUNT = "--mount=type=cache,target=/root/.npm";

  const devInstallCases = [
    { expected: 1, run: `${CACHE_MOUNT} npm ci` },
    { expected: 0, run: `${CACHE_MOUNT} npm ci --omit=dev` },
    {
      expected: 1,
      run: "--mount=type=cache,target=/pnpm/store --network=default pnpm install --frozen-lockfile",
    },
  ];

  test.each(devInstallCases)(
    "avoid-dev-dependencies: RUN $run reports $expected",
    ({ expected, run }) => {
      const diagnostics = avoidDevDependencies.check(
        parseDockerfile(`FROM node:22-alpine\nRUN ${run}`),
        "Dockerfile"
      );

      expect(diagnostics).toHaveLength(expected);
    }
  );

  test("avoid-run-cd sees the command behind a RUN flag", () => {
    const withMount = parseDockerfile(`RUN ${CACHE_MOUNT} cd /app && npm ci`);
    expect(avoidRunCd.check(withMount, "Dockerfile")).toHaveLength(1);

    const noCd = parseDockerfile(`RUN ${CACHE_MOUNT} npm ci`);
    expect(avoidRunCd.check(noCd, "Dockerfile")).toHaveLength(0);
  });

  test("use-multi-stage sees a build step behind a RUN flag", () => {
    const withMount = parseDockerfile(`
      FROM gcc:14
      RUN --mount=type=cache,target=/ccache make all
    `);

    expect(useMultiStage.check(withMount, "Dockerfile")).toHaveLength(1);

    // Installing the tool is still not a build step.
    const installsMake = parseDockerfile(`
      FROM alpine:3.20
      RUN --mount=type=cache,target=/var/cache/apk apk add make
    `);

    expect(useMultiStage.check(installsMake, "Dockerfile")).toHaveLength(0);
  });
});
