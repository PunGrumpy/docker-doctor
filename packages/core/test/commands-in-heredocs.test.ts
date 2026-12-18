import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { avoidRunCd } from "../src/rules/best-practices";
import { useMultiStage } from "../src/rules/performance";

const runCdLines = (...lines: string[]) =>
  avoidRunCd
    .check(
      parseDockerfile(["FROM alpine:3.20", ...lines].join("\n")),
      "Dockerfile"
    )
    .map(({ line }) => line);

const multiStage = (...lines: string[]) =>
  useMultiStage.check(
    parseDockerfile(["FROM gcc:14", ...lines].join("\n")),
    "Dockerfile"
  );

describe("avoid-run-cd", () => {
  test.each([
    "<<EOF\nset -e\ncd /tmp\nmake\nEOF",
    "<<EOF\n  cd /tmp\nEOF",
    "bash <<EOF\ncd /tmp && make\nEOF",
    "if [ -d /x ]; then cd /x; fi",
    "for d in a b; do cd /$d; done",
    "cd /app && npm ci",
    "npm ci; cd /app",
    "(cd /src && make)",
    "echo $(cd /src && pwd)",
    "--mount=type=cache,target=/root/.cache cd /app && make",
  ])("RUN %s is reported", (run) => {
    expect(runCdLines(`RUN ${run}`)).toEqual([2]);
  });

  test.each([
    "apk add cd-tool",
    'echo "cd /x"',
    "echo cd",
    "mkdir -p /opt/cd && ./scripts/cd-deploy.sh",
    '["sh", "-c", "cd /x && make"]',
    '["cd", "/x"]',
    "cat <<EOF > s.sh\ncd /x\nmake\nEOF",
    "cat > s.sh <<EOF\ncd /x\nEOF",
    "<<EOF\n# cd /x\nmake\nEOF",
  ])("RUN %s is not reported", (run) => {
    expect(runCdLines(`RUN ${run}`)).toEqual([]);
  });

  test("CMD and ENTRYPOINT are not RUN", () => {
    expect(
      runCdLines("CMD cd /app && ./start", 'ENTRYPOINT ["sh", "-c", "cd /x"]')
    ).toEqual([]);
  });
});

describe("use-multi-stage", () => {
  test.each([
    "<<EOF\n./configure\nmake\nmake install\nEOF",
    "<<EOF\nset -e\ncmake --build .\nEOF",
    "if [ -f Makefile ]; then make; fi",
    "./configure && make",
  ])("one stage with RUN %s is reported", (run) => {
    expect(multiStage(`RUN ${run}`)).toHaveLength(1);
  });

  test.each([
    "apk add make",
    "apk add --no-cache make cmake g++",
    'echo "make it so"',
    '["make"]',
    '["sh", "-c", "cd /x && make"]',
    "cat <<EOF > build.sh\nmake\nEOF",
  ])("one stage with RUN %s is not reported", (run) => {
    expect(multiStage(`RUN ${run}`)).toHaveLength(0);
  });

  test("two stages with a heredoc make are not reported", () => {
    expect(
      multiStage(
        "RUN <<EOF",
        "make",
        "EOF",
        "FROM alpine:3.20",
        "COPY --from=0 /app /app"
      )
    ).toHaveLength(0);
  });
});
