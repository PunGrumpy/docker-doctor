import { readFileSync } from "node:fs";
import path from "node:path";

import type { InputKind } from "./scan";

export type Corpus = Readonly<Record<InputKind, readonly string[]>>;

const readSeeds = (name: string): string[] =>
  readFileSync(path.join(import.meta.dirname, name), "utf-8").split("=====\n");

/** Small files that together reach every rule and most branches of a parser. */
export const SEEDS: Corpus = {
  compose: readSeeds("compose-files.txt"),
  dockerfile: readSeeds("dockerfiles.txt"),
};

const words = (text: string): string[] => text.trim().split(/\s+/u);

const COMMON_WORDS = [
  ...words(`
    \${VAR:-default} \${VAR-} \${A:-\${B:-c}} $HOME $$ "" '' " ' # 0 é 😀
    __proto__ constructor toString root latest :latest @sha256:abc
    /var/run/docker.sock DB_PASSWORD=<SECRET> API_TOKEN="<SECRET>"
  `),
  " # note",
  "\u0000",
];

/** What a mutation may put anywhere in a line. */
export const WORDS: Corpus = {
  compose: [
    ...COMMON_WORDS,
    ...words("*a null ~ true yes 0x50 1e3 2026-01-01 {} [] { } [ ] , host ALL"),
    ...words("!reset !override !!str !!binary !!set !!omap &a - ? :").map(
      (word) => `${word} `
    ),
    "<<: *a",
    "|\n",
    ">-\n",
    "---\n",
    "...\n",
    "%YAML 1.2\n",
  ],
  dockerfile: [
    ...COMMON_WORDS,
    ...words("\\ ` | && || ; & > < ( ) $( |& -- --from= <<EOF <<-'EOF' 3<<EOF"),
    ...words("--mount=type=cache,target=/x --network=host exec sudo cd").map(
      (word) => `${word} `
    ),
    '<<"E F"',
    '["sh", "-c", "cd /x | y"]',
    "ONBUILD ",
    "AS ",
    "{{ .X }}",
    "\\\n",
    " \\\n  # note\n",
    " \\\n\n",
    "\nEOF\n",
  ],
};

const lines = (text: string): string[] => text.split("\n").slice(1);

export const LINES: Corpus = {
  compose: lines(`
# docker-doctor-ignore pin-service-image -- why
# docker-doctor-ignore-file no-privileged-service
# note

  \t
---
...
    privileged: true
    image: nginx
    <<: *a
    environment: {API_TOKEN: <SECRET>}
    ports: [80, 80]`),
  dockerfile: lines(`
# docker-doctor-ignore no-root-user -- why
# docker-doctor-ignore-file use-pipefail
# note
# escape=\`
#syntax=x/y

  \t
\\
FROM debian
FRMO debian
USER root
CMD x
RUN <<EOF
EOF
RUN apt-get install -y b a
RUN cd /x
ENV API_TOKEN <SECRET>`),
};
