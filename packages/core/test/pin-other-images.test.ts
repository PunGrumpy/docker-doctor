import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { pinServiceImage } from "../src/rules/compose";
import { runComposeFiles } from "../src/runners/compose-runner";
import type { Diagnostic } from "../src/types/index";

const FILE = "compose.yaml";
const DIGEST = `sha256:${"a".repeat(64)}`;

const findings = (files: Record<string, string>): Diagnostic[] =>
  [
    ...runComposeFiles(
      Object.entries(files).map(([file, yaml]) => ({
        compose: readComposeFile(yaml, file),
        file,
        locate: createComposeLocator(yaml),
      }))
    ).values(),
  ]
    .flat()
    .filter(({ rule }) => rule === pinServiceImage.key);

const places = (files: Record<string, string>): string[] =>
  findings(files).map(({ file, line }) => `${file}:${line}`);

const context = (value: string): string => `services:
  web:
    build:
      context: .
      additional_contexts:
        base: ${value}
`;

const volume = (source: string, settings = ""): string => `services:
  web:
    image: nginx:1.27
    volumes:
      - type: image
        source: ${source}
        target: /data
${settings}`;

// An image, and whether another pull of it can bring other content.
const IMAGES: [image: string, isMutable: boolean][] = [
  ["node", true],
  ["node:latest", true],
  ["ghcr.io/acme/base", true],
  ["registry.test:5000/base:latest", true],
  [`node:\${TAG:-latest}`, true],
  [`\${IMAGE:-node}`, true],
  ["node:22.2.0-alpine", false],
  [`node@${DIGEST}`, false],
  [`node:\${TAG}`, false],
  [`\${IMAGE}`, false],
  [`node:\${TAG:-22}`, false],
];

describe("pin-service-image", () => {
  test.each(IMAGES)("judges a build context from the image %p", (image, is) => {
    expect(places({ [FILE]: context(`docker-image://${image}`) })).toEqual(
      is ? [`${FILE}:6`] : []
    );
  });

  test.each(IMAGES)("judges a volume from the image %p", (image, is) => {
    expect(places({ [FILE]: volume(image) })).toEqual(is ? [`${FILE}:6`] : []);
  });

  test("names what uses the image", () => {
    const [inContext] = findings({
      [FILE]: context("docker-image://node:latest"),
    });

    const [inVolume] = findings({ [FILE]: volume("node") });

    expect(inContext?.message).toStartWith(
      "Service 'web' build context 'base' image 'node:latest' uses the mutable 'latest' tag."
    );
    expect(inVolume?.message).toStartWith(
      "Service 'web' volume image 'node' does not specify a tag."
    );
  });

  test("reads the list form of additional_contexts", () => {
    const yaml = `services:
  web:
    build:
      context: .
      additional_contexts:
        - lib=./lib
        - base=docker-image://node
`;

    expect(places({ [FILE]: yaml })).toEqual([`${FILE}:7`]);
  });

  test.each([
    "./node",
    "../latest",
    "docker-image:node",
    "docker-image://scratch",
    "https://example.com/node.git",
    "oci-layout://node",
    "service:db",
    `\${CONTEXT}`,
    "",
  ])("finds no image in the build context %p", (value) => {
    expect(places({ [FILE]: context(value) })).toEqual([]);
  });

  test.each([
    "services:\n  web:\n    image: a:1\n    volumes: [node:/data, data:/x]\n",
    "services:\n  web:\n    image: a:1\n    volumes:\n      - { type: volume, source: node, target: /x }\n",
    "services:\n  web:\n    image: a:1\n    volumes:\n      - { type: image, target: /x }\n",
    volume("db", "  db:\n    image: postgres:17\n"),
    volume("acme/db", "  db:\n    build: ./db\n    image: acme/db\n"),
    volume("node", "    pull_policy: never\n"),
  ])("finds no image to pull in %p", (yaml) => {
    expect(places({ [FILE]: yaml })).toEqual([]);
  });

  test("reports the image of a service and of its volume once", () => {
    const yaml = volume("nginx").replace("nginx:1.27", "nginx");

    expect(places({ [FILE]: yaml })).toEqual([`${FILE}:3`]);
  });

  test("reports a setting that services share once", () => {
    const yaml = `services:
  a:
    build: &build
      context: .
      additional_contexts:
        base: docker-image://node
    volumes: &volumes
      - type: image
        source: python
        target: /data
  b:
    build: *build
    volumes: *volumes
  c:
    extends: a
`;

    expect(places({ [FILE]: yaml })).toEqual([`${FILE}:9`, `${FILE}:6`]);
  });

  test("reports two images on one line", () => {
    const yaml = `services:
  web: { build: { context: ., additional_contexts: [a=docker-image://a, b=docker-image://b] } }
`;

    expect(places({ [FILE]: yaml })).toEqual([`${FILE}:2`, `${FILE}:2`]);
  });

  test("knows the services and the builds of the other file", () => {
    const db = "services:\n  db:\n    build: ./db\n    image: acme/db\n";

    for (const source of ["db", "acme/db"]) {
      expect(
        places({ [FILE]: db, "compose.override.yaml": volume(source) })
      ).toEqual([]);
    }
  });
});
