import { expect, test } from "bun:test";

import { parseDockerfile } from "../src/index";
import { cleanPackageCache } from "../src/rules/image-size";

const lines = (...instructions: string[]): (number | undefined)[] =>
  cleanPackageCache
    .check(
      parseDockerfile(["FROM python:3.13-slim", ...instructions].join("\n")),
      "Dockerfile"
    )
    .map(({ line }) => line);

const INSTALLS = [
  "pip install flask",
  "pip3 install -r requirements.txt",
  "pip3.13 install .",
  "/venv/bin/pip install flask",
  "python -m pip install flask",
  "python3 -m pip --quiet install flask",
];

test.each(INSTALLS)("%s leaves a cache in every form of a RUN", (install) => {
  expect(lines(`RUN ${install}`)).toEqual([2]);
  expect(lines(`RUN ${JSON.stringify(install.split(" "))}`)).toEqual([2]);
  expect(lines(`RUN sh -c "${install}"`)).toEqual([2]);
  expect(lines(`RUN rm -rf /root/.cache && ${install}`)).toEqual([2]);
  expect(lines(`RUN echo "${install}"`)).toEqual([]);
});

test.each(INSTALLS)("%s without a cache has no finding", (install) => {
  for (const run of [
    `RUN ${install} --no-cache-dir`,
    `RUN ${install} --no-cache`,
    `RUN ${install} --no-index`,
    `RUN PIP_NO_CACHE_DIR=1 ${install}`,
    `RUN export PIP_NO_CACHE_DIR=1 && ${install}`,
    `RUN ${install} && rm -rf /root/.cache`,
    `RUN ${install} && rm -rf ~/.cache/pip`,
    `RUN ${install} && pip cache purge`,
    `RUN ${install} && rm -rf "$(pip cache dir)"`,
    `RUN CACHE=$(python3 -m pip cache dir) && ${install} && rm -rf "$CACHE"`,
    `RUN ${install} && find /root/.cache -mindepth 1 -delete`,
    `RUN ${install} && find ~/.cache/pip -type f -exec rm {} +`,
    `RUN ${install} && find /home/app/.cache -delete`,
    `RUN --mount=type=cache,target=/root/.cache/pip ${install}`,
    `RUN --mount=type=cache,target=/root/.cache ${install}`,
    `RUN --mount=type=cache,target=/root ${install}`,
    `ARG PIP_CACHE=/root/.cache/pip\nRUN --mount=type=cache,target=\${PIP_CACHE} ${install}`,
    `ENV PIP_NO_CACHE_DIR=1\nRUN ${install}`,
    `ARG PIP_NO_CACHE_DIR=1\nRUN ${install}`,
    `ENV PIP_CACHE_DIR=/tmp/pip\nRUN ${install}`,
    `COPY pip.conf /etc/pip.conf\nRUN ${install}`,
    `RUN pip config set global.no-cache-dir true\nRUN ${install}`,
    `RUN ${install}\nFROM alpine`,
  ]) {
    expect(lines(run)).toEqual([]);
  }
});

test.each([
  "find /root/.cache -name '*.log' -delete",
  "find /root/.cache -type f",
  "find /var/cache -mindepth 1 -delete",
  'rm -rf "$(pip show flask)"',
])("%s leaves the cache of pip", (command) => {
  expect(lines(`RUN pip install flask && ${command}`)).toEqual([2]);
});

test.each(["pip --version", "pip download flask", "uv pip install flask"])(
  "%s is no install by pip",
  (command) => {
    expect(lines(`RUN ${command}`)).toEqual([]);
  }
);
