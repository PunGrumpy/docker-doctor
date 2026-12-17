import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  parseCompose,
} from "../src/parsers/compose-parser";
import { noExposedUnauthenticatedService } from "../src/rules/compose-ports";

const FILE = "compose.yaml";

const check = (source: string) =>
  noExposedUnauthenticatedService.check(parseCompose(source, FILE), FILE, {
    locate: createComposeLocator(source),
  });

const withEnvironment = (environment: string, port = '"3000:8080"') =>
  check(`services:
  open-webui:
    image: ghcr.io/open-webui/open-webui:main
    ports:
      - ${port}
${environment}`);

describe("no-exposed-unauthenticated-service and Open WebUI", () => {
  test("reports Docker's Model Runner example with WEBUI_AUTH=false", () => {
    const diags = check(`services:
  open-webui:
    image: ghcr.io/open-webui/open-webui:main
    ports:
      - "3000:8080"
    environment:
      - OLLAMA_BASE_URL=http://host.docker.internal:12434
      - WEBUI_AUTH=false
    extra_hosts:
      - "host.docker.internal:host-gateway"
    volumes:
      - open-webui:/app/backend/data

volumes:
  open-webui:
`);

    expect(diags).toHaveLength(1);
    expect(diags[0].message).toBe(
      "Service 'open-webui' publishes Open WebUI on all interfaces, and Open WebUI has no authentication here. Anyone who can reach this host can use it."
    );
    expect(diags[0].line).toBe(5);
  });

  test("reports the mapping form, a YAML boolean and other casing", () => {
    for (const value of ["false", '"False"', "FALSE", "0", '"no"', '""']) {
      expect(
        withEnvironment(`    environment:\n      WEBUI_AUTH: ${value}\n`)
      ).toHaveLength(1);
    }
  });

  test("reports an interpolation whose default turns authentication off", () => {
    const diags = withEnvironment(
      `    environment:\n      - WEBUI_AUTH=\${WEBUI_AUTH:-false}\n`
    );

    expect(diags).toHaveLength(1);
  });

  test("does not report authentication left on or unknown", () => {
    for (const environment of [
      "",
      "    environment:\n      - WEBUI_AUTH=true\n",
      "    environment:\n      WEBUI_AUTH: True\n",
      "    environment:\n      - WEBUI_AUTH\n",
      "    environment:\n      WEBUI_AUTH:\n",
      `    environment:\n      - WEBUI_AUTH=\${WEBUI_AUTH}\n`,
      `    environment:\n      - WEBUI_AUTH=\${WEBUI_AUTH:-true}\n`,
      "    env_file: .env\n",
    ]) {
      expect(withEnvironment(environment)).toHaveLength(0);
    }
  });

  test("does not report Open WebUI without authentication on loopback", () => {
    const diags = withEnvironment(
      "    environment:\n      - WEBUI_AUTH=false\n",
      '"127.0.0.1:3000:8080"'
    );

    expect(diags).toHaveLength(0);
  });
});
