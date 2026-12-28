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
    'bash -c "cd /src && make"',
    "(cd /src && make) && cd /app",
    "cd /src && make && cd /app",
    "cd ..",
    "--mount=type=cache,target=/root/.cache cd /app && make",
  ])("RUN %s is reported", (run) => {
    expect(runCdLines(`RUN ${run}`)).toEqual([2]);
  });

  test.each([
    "(cd /src && make)",
    "sh -c '(cd /src && make)'",
    "echo $(cd /src && pwd)",
    "cd src && make && cd ..",
    "cd src/lib && make && cd ../.. && rm -rf src",
    "cd /src && make; cd -",
    "cd /src && make; cd",
    "cd /src && make && cd / && rm -rf /src",
    'cd /src && make && cd "$OLDPWD"',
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

const ruleIds = (run: string) =>
  [avoidRunCd, useMultiStage].flatMap((rule) =>
    rule
      .check(
        parseDockerfile(`FROM gcc:14\nRUN ${run}\ncd /srv\nmake\nEOF`),
        "Dockerfile"
      )
      .map(({ rule: id }) => id)
  );

const BOTH = ["docker-doctor/avoid-run-cd", "docker-doctor/use-multi-stage"];

describe("a heredoc body with cd and make", () => {
  test.each(["<<EOF", "<<EOF sh", "<<EOF su app", "3<<EOF sh /dev/fd/3"])(
    "run as a script by RUN %s is reported",
    (run) => {
      expect(ruleIds(run)).toEqual(BOTH);
    }
  );

  test.each([
    "<<EOF cat > s.sh",
    "<<EOF su -c 'cat' app",
    "3<<EOF sh -s /dev/fd/3",
  ])("read as data by RUN %s is not reported", (run) => {
    expect(ruleIds(run)).toEqual([]);
  });
});
