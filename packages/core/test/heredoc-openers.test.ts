import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";

// The body line looks like an instruction, so it only stays out of the
// instruction list when the opener starts a heredoc that ends at `closer`.
const instructionsAround = (opener: string, closer = "EOF") =>
  parseDockerfile(
    [
      "FROM alpine:3.21",
      `RUN cat ${opener}`,
      "FROM flask",
      closer,
      "USER app",
    ].join("\n")
  ).map(({ instruction }) => instruction);

// validHeredocs, invalidHeredocs and notHeredocs of BuildKit's
// parser_heredoc_test.go, as words on a RUN line.
describe("heredoc openers BuildKit accepts", () => {
  test.each([
    "<<EOF",
    "<<'EOF'",
    '<<"EOF"',
    "<<-EOF",
    "<<-'EOF'",
    '<<-"EOF"',
    '<<EO"F"',
    "<< EOF",
    "<< EOF > app.py",
    "<<\tEOF",
    "<< 'EOF'",
  ])("%s ends at EOF", (opener) => {
    expect(instructionsAround(opener)).toEqual(["FROM", "RUN", "USER"]);
  });

  test("<< -EOF ends at -EOF", () => {
    expect(instructionsAround("<< -EOF", "-EOF")).toEqual([
      "FROM",
      "RUN",
      "USER",
    ]);
  });
});

describe("text BuildKit does not read as a heredoc opener", () => {
  // BuildKit rejects the four unbalanced quotes. `<<- EOF` is a heredoc to
  // its word parser, but its line lexer splits `<<-` from `EOF`, so a real
  // build reads the next line as an instruction.
  test.each([
    "<<",
    "<<-",
    "<EOF",
    "<<<EOF",
    "<<'EOF",
    '<<"EOF',
    "<<EOF'",
    '<<EOF"',
    "<<- EOF",
  ])("%s", (opener) => {
    expect(instructionsAround(opener, "# no heredoc to end")).toEqual([
      "FROM",
      "RUN",
      "FROM",
      "USER",
    ]);
  });
});
