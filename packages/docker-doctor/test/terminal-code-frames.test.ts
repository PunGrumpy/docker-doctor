import { describe, expect, spyOn, test } from "bun:test";

import type { Diagnostic, ProjectInfo } from "@docker-doctor/core";

import { maskFiles } from "../src/formatters/mask-files";
import { formatTerminal } from "../src/formatters/terminal";

const SCORE = 50;

// What a scan does with the files and findings before it prints them.
const printVerbose = async (
  diagnostics: Diagnostic[],
  project: ProjectInfo,
  fileContents: Record<string, string>
): Promise<void> => {
  await formatTerminal(
    diagnostics,
    SCORE,
    "Needs work",
    project,
    true,
    maskFiles(fileContents, diagnostics, project)
  );
};

const LINE_COUNT = 20_000;
const FINDING_COUNT = 5000;
const FINDING_SPACING = LINE_COUNT / FINDING_COUNT;

// Splitting the file again for every finding takes more than 4 seconds on this
// input. One split per file takes 0.5 to 1.2 seconds, most of it for the mask.
// It counts processor time, because the clock also counts the other jobs of the
// machine. That includes the threads that compile the code of the first run.
const VERBOSE_BUDGET_MS = 2500;

describe("verbose code frames", () => {
  test("a long file with many findings prints without re-reading it per finding", async () => {
    const file = "Dockerfile";

    const content = Array.from(
      { length: LINE_COUNT },
      (_, index) => `RUN echo step-${index + 1}`
    ).join("\n");

    const diagnostics: Diagnostic[] = Array.from(
      { length: FINDING_COUNT },
      (_, index) => ({
        file,
        help: "Combine the steps.",
        line: (index + 1) * FINDING_SPACING,
        message: "Too many layers.",
        rule: "docker-doctor/minimize-layers",
        severity: "warning",
      })
    );

    const printed: string[] = [];

    const log = spyOn(console, "log").mockImplementation((text?: string) => {
      printed.push(text ?? "");
    });

    const startedAt = process.cpuUsage();

    try {
      await printVerbose(
        diagnostics,
        { composeFiles: [], dockerfiles: [file] },
        { [file]: content }
      );
    } finally {
      log.mockRestore();
    }

    const { system, user } = process.cpuUsage(startedAt);

    expect(printed.some((text) => text.includes("RUN echo step-20000"))).toBe(
      true
    );
    expect((system + user) / 1000).toBeLessThan(VERBOSE_BUDGET_MS);
  });

  test("a code frame masks a Cookie header and an attached -u password", async () => {
    const file = "Dockerfile";
    const cookieValue = "abcdef0123456789";
    const password = "s3cr3tpass";

    const content = [
      "FROM alpine:3.20",
      `RUN curl -H "Cookie: session=${cookieValue}" -uadmin:${password} https://example.com/x.sh -o /x.sh && apk add curl`,
    ].join("\n");

    const printed: string[] = [];

    const log = spyOn(console, "log").mockImplementation((text?: string) => {
      printed.push(text ?? "");
    });

    try {
      await printVerbose(
        [
          {
            file,
            help: "Pin the version.",
            line: 2,
            message: "Package is not pinned.",
            rule: "docker-doctor/pin-package-versions",
            severity: "warning",
          },
        ],
        { composeFiles: [], dockerfiles: [file] },
        { [file]: content }
      );
    } finally {
      log.mockRestore();
    }

    const output = printed.join("\n");

    expect(output).toContain("RUN curl");
    expect(output).not.toContain(cookieValue);
    expect(output).not.toContain(password);
  });

  test("a code frame shows the env command of a Compose script as it is", async () => {
    const file = "compose.yaml";
    const command = "env --unset API_TOKEN /usr/local/bin/app";

    const content = [
      "services:",
      "  app:",
      "    command: |",
      `      ${command}`,
      "    privileged: true",
    ].join("\n");

    const printed: string[] = [];

    const log = spyOn(console, "log").mockImplementation((text?: string) => {
      printed.push(text ?? "");
    });

    try {
      await printVerbose(
        [
          {
            file,
            help: "Drop it.",
            line: 5,
            message: "Service is privileged.",
            rule: "docker-doctor/no-privileged-service",
            severity: "error",
          },
        ],
        { composeFiles: [file], dockerfiles: [] },
        { [file]: content }
      );
    } finally {
      log.mockRestore();
    }

    expect(printed.join("\n")).toContain(command);
  });

  test.each([
    {
      content: [
        "services:",
        "  app:",
        "    environment:",
        "      API_TOKEN: >-",
        "        FAKEtokenvalue123456",
        "      LOG_LEVEL: debug",
      ].join("\n"),
      file: "compose.yaml",
      line: 4,
      secret: "FAKEtokenvalue123456",
    },
    {
      content: [
        "services:",
        "  app:",
        "    environment:",
        '      "API_TOKEN":',
        '        "FAKEtokenvalue123456"',
      ].join("\n"),
      file: "compose.yaml",
      line: 4,
      secret: "FAKEtokenvalue123456",
    },
    {
      content: [
        "services:",
        "  app:",
        "    environment:",
        "      - >-",
        "        API_TOKEN=first",
        "        FAKEtokenvalue123456",
      ].join("\n"),
      file: "compose.yaml",
      line: 5,
      secret: "FAKEtokenvalue123456",
    },
    {
      content: [
        "services:",
        "  app:",
        "    image: redis",
        "    command:",
        "      - --requirepass",
        "      - FAKEpass123",
      ].join("\n"),
      file: "compose.yaml",
      line: 5,
      secret: "FAKEpass123",
    },
    {
      content: [
        "FROM alpine:3.20",
        "RUN login --password \\",
        "    FAKEpass123 && true",
      ].join("\n"),
      file: "Dockerfile",
      line: 2,
      secret: "FAKEpass123",
    },
    {
      content: [
        "FROM node:20-alpine",
        "RUN npm config set \\",
        "    _authToken FAKEtokenvalue123456 && npm install",
      ].join("\n"),
      file: "Dockerfile",
      line: 2,
      secret: "FAKEtokenvalue123456",
    },
  ])(
    "a code frame masks a secret that continues onto the next line in $file",
    async ({ content, file, line, secret }) => {
      const printed: string[] = [];

      const log = spyOn(console, "log").mockImplementation((text?: string) => {
        printed.push(text ?? "");
      });

      try {
        await printVerbose(
          [
            {
              file,
              help: "Move the value out of the file.",
              line,
              message: "Potential secret.",
              rule: "docker-doctor/no-plaintext-secrets",
              severity: "warning",
            },
          ],
          { composeFiles: ["compose.yaml"], dockerfiles: ["Dockerfile"] },
          { [file]: content }
        );
      } finally {
        log.mockRestore();
      }

      const output = printed.join("\n");

      expect(output).toContain("***");
      expect(output).not.toContain(secret);
    }
  );
});
