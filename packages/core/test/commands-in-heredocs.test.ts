import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { avoidRunCd } from "../src/rules/best-practices";

const runCdLines = (...lines: string[]) =>
  avoidRunCd
    .check(
      parseDockerfile(["FROM alpine:3.20", ...lines].join("\n")),
      "Dockerfile"
    )
    .map(({ line }) => line);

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
