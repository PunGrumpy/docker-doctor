// What the homepage demo shows. scripts/homepage-demo.test.ts runs the rules
// on both files and compares the result with the rest of this module.

export const DOCKERFILE_BEFORE = [
  "FROM node",
  'LABEL org.opencontainers.image.title="web"',
  "WORKDIR /app",
  "COPY . .",
  "HEALTHCHECK CMD wget -q --spider http://localhost:3000",
  'CMD ["node", "server.js"]',
] as const;

export const DOCKERFILE_AFTER = [
  "FROM node:22.2.0-alpine",
  'LABEL org.opencontainers.image.title="web"',
  "WORKDIR /app",
  "COPY . .",
  "HEALTHCHECK CMD wget -q --spider http://localhost:3000",
  "USER node",
  'CMD ["node", "server.js"]',
] as const;

// The finding the card opens up, with the text the CLI prints for it.
export const SHOWN_FINDING = {
  help: "Specify a concrete tag instead of `latest` or no tag (e.g., `node:22.2.0-alpine` instead of `node`).",
  line: 1,
  message:
    "Base image 'node' does not specify a tag. This makes builds non-deterministic.",
  rule: "docker-doctor/pin-image-version",
} as const;

// Every finding in DOCKERFILE_BEFORE is a warning in this category.
export const FINDING_CATEGORY = "Security";
export const WARNING_COUNT = 2;

export const SCORE_BEFORE = 89;
export const SCORE_AFTER = 100;
