import { expect, test } from "bun:test";

import { parseDockerfile } from "../src/index";
import { absoluteWorkdir } from "../src/rules/best-practices";

const messages = (...lines: string[]): string[] =>
  absoluteWorkdir
    .check(parseDockerfile(lines.join("\n")), "Dockerfile")
    .map(({ message }) => message);

test.each([
  [["FROM a", "WORKDIR /app"]],
  [["FROM a", 'WORKDIR "/opt"/app']],
  [["FROM a", "WORKDIR '/opt'/my\\ app"]],
  [["FROM a", "ENV HOME_DIR=/opt", `WORKDIR "\${HOME_DIR}"/data`]],
  [["FROM a", `WORKDIR \${APP:-/opt/app}`]],
  [["ARG APP=/app", "FROM a", "ARG APP", "WORKDIR $APP"]],
  [["FROM a AS b", "ENV APP=/app", "FROM b", "WORKDIR $APP"]],
  // Nothing in the file says what they hold.
  [["FROM a", "WORKDIR $APP"]],
  [["FROM a", "ARG APP", "WORKDIR $APP/src"]],
  [["ARG APP=app", "FROM a", "WORKDIR $APP"]],
  [["FROM a", `WORKDIR \${APP:-}`]],
  [["FROM a", `WORKDIR \${APP:+app}`]],
  [["FROM a", "WORKDIR C:\\app"]],
  [["FROM a", 'WORKDIR "C:/app"']],
  [["FROM a", "WORKDIR \\app"]],
])("an absolute or unknown path has no finding: %j", (lines) => {
  expect(messages(...lines)).toEqual([]);
});

test.each([
  ["app", ["WORKDIR app"]],
  ["app", ['WORKDIR "app"']],
  ['"app"/src', ['WORKDIR "app"/src']],
  ["~/app", ["WORKDIR ~/app"]],
  [`\${APP:-app}`, [`WORKDIR \${APP:-app}`]],
  ["$APP", ["ENV APP=app", "WORKDIR $APP"]],
  ["$APP/src", ["ARG APP=app", "WORKDIR $APP/src"]],
  ["$B", ["ENV A=app", "ENV B=$A/src", "WORKDIR $B"]],
  ["$APP", ["ENV APP=app", "FROM b", "WORKDIR $APP"]],
])("a relative path is shown as it is written: %s", (path, lines) => {
  expect(messages("FROM a AS b", ...lines)).toEqual([
    `WORKDIR specifies a relative path '${path}'. For clarity and reliability, always use absolute paths.`,
  ]);
});

test("the findings follow the file, not the tree of stages", () => {
  const lines = absoluteWorkdir
    .check(
      parseDockerfile(
        "FROM a AS a\nWORKDIR a\nFROM b\nWORKDIR b\nFROM a\nWORKDIR c"
      ),
      "Dockerfile"
    )
    .map(({ line }) => line);

  expect(lines).toEqual([2, 4, 6]);
});

test("a long chain of stages and variables is read in linear time", () => {
  const start = performance.now();

  messages(
    "FROM a AS s0",
    ...Array.from(
      { length: 5000 },
      (_, index) =>
        `FROM s${index} AS s${index + 1}\nENV A${index}=$A${index - 1}$A${index - 2}x\nWORKDIR $NONE$A${index}`
    )
  );

  expect(performance.now() - start).toBeLessThan(5000);
});
