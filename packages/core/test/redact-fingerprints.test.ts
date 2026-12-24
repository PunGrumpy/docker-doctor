import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { fingerprintDiagnostics } from "../src/runners/fingerprint";
import { createRandom } from "./random";

const FAKE_VALUE = "Fk3v4lu3Zq9Xw7";

const fingerprintAt = (
  place: { file: string; line: number; rule: string },
  content: string
): string | undefined =>
  fingerprintDiagnostics(
    [{ ...place, help: "", message: "", severity: "info" }],
    { [place.file]: content }
  ).at(0)?.fingerprint;

const fingerprintOf = (instruction: string): string | undefined =>
  fingerprintAt(
    { file: "Dockerfile", line: 2, rule: "docker-doctor/avoid-run-cd" },
    `FROM alpine:3.21\n${instruction}\n`
  );

// Version 0.13.0 gives these fingerprints, so the baselines it saved hold them. Its mask
// hides the text behind some of the secrets too, and it leaves some secrets visible.
test.each([
  [
    `RUN curl "https://h.example/x?token=${FAKE_VALUE}" -o x`,
    "a7690eee4f38b470",
  ],
  [
    `RUN curl 'https://h.example/x?a=1&password=${FAKE_VALUE}' -o x`,
    "060873412b104fb9",
  ],
  [
    `RUN curl -H "Cookie: a=b; token=${FAKE_VALUE}" https://h.example/x`,
    "aaceb096f8547393",
  ],
  [
    `RUN curl -H "Authorization: OAuth a=b, oauth_token=${FAKE_VALUE}" https://h.example/x`,
    "2194800f6b98e107",
  ],
  [
    `RUN curl -H "X-Trace: token=${FAKE_VALUE}" https://h.example/x`,
    "f79f9a7e8c2acffb",
  ],
  [
    `RUN curl -d "a=b&token=${FAKE_VALUE}" https://h.example/x`,
    "d635028a50b92128",
  ],
  [`RUN deploy "--token=${FAKE_VALUE}" && ls`, "4637e05ede0b0c71"],
  [`RUN deploy '--password ${FAKE_VALUE}' && ls`, "95029b8cd6114be4"],
  [`RUN ["deploy", "--token=${FAKE_VALUE}", "--now"]`, "2247152beaab66b0"],
  [
    `RUN ["env","API_TOKEN=${FAKE_VALUE}","MODE=prod","deploy"]`,
    "4f01f29dac8a810f",
  ],
  [`RUN export DSN="host=db password=${FAKE_VALUE}" && ls`, "df260aea8b461dc6"],
  [
    `RUN sh -c "curl -u me:${FAKE_VALUE} https://h.example/x" && ls`,
    "247dc012cda0ff12",
  ],
  [`LABEL note="token=${FAKE_VALUE}" a=b`, "689fff2a58eebccb"],
  [`ENV DB_PASSWORD="${FAKE_VALUE}" MODE=prod`, "3daa09bc922b6ff2"],
  [`CMD ["serve", "--api-key=${FAKE_VALUE}", "--port=80"]`, "f82a981c6dcd8c90"],
  [`RUN S=$(deploy --token "${FAKE_VALUE}") && ls`, "3a2b3346b65ffae6"],
  [`RUN S="$(deploy --token "${FAKE_VALUE}")" && ls`, "951d308d1e9b608b"],
  [`RUN (deploy --token "${FAKE_VALUE}") && ls`, "a4a1b08c983304db"],
  [`RUN S=\`deploy --token "${FAKE_VALUE}"\` && ls`, "ba98ae63155d916a"],
  [`RUN sh -c "deploy --token '${FAKE_VALUE}'" && ls`, "cccca7ca6bcd5fa8"],
  [`RUN sh -c 'deploy --token "${FAKE_VALUE}"'`, "35b7924c16d789ee"],
  [`RUN deploy --token "${FAKE_VALUE}" && ls`, "d1863cea6719b289"],
  [`RUN S=$(S="$(deploy --password=${FAKE_VALUE})")`, "6aef54cf5e9a8df6"],
  [
    `RUN S=$(S="$(deploy --token="${FAKE_VALUE}" go)") && ls`,
    "92ecf28252b36c08",
  ],
  [
    `RUN S="$(curl "https://h.example/x?token=${FAKE_VALUE}" -o x)" && ls`,
    "32dbed9b7b9c564d",
  ],
  [`RUN S="$(echo "root:${FAKE_VALUE}" | chpasswd)" && ls`, "da78fd36920e9557"],
  [
    `RUN echo "a $(curl "https://h.example/x?token=${FAKE_VALUE}" -o x) b" "c d"`,
    "6e1856f7760f8e5c",
  ],
  [
    String.raw`RUN sh -c "S=$(su app -c 'curl \"https://h.example/x?token=${FAKE_VALUE}\" -o y')"`,
    "7f8d57f257e575e2",
  ],
  [
    String.raw`RUN sh -c "sh -c \"deploy --password='${FAKE_VALUE}'\""`,
    "c2bbc09ecb016fb1",
  ],
  [
    String.raw`RUN sh -c "S=$(docker run -e \"API_TOKEN='${FAKE_VALUE}'\" app)"`,
    "136a8a207afb2921",
  ],
  [
    String.raw`RUN sh -c "S=$(echo \"root:'${FAKE_VALUE}'\" | chpasswd)"`,
    "8a5bbaa6377777cd",
  ],
  [
    String.raw`CMD ["sh","-c","sh -c \"curl -u 'me:${FAKE_VALUE}'\""]`,
    "039ad4519a243c52",
  ],
  [
    String.raw`RUN sh -c "sh -c \"sh -c \\\"deploy --password='${FAKE_VALUE}'\\\"\""`,
    "33d584cc8cb50dda",
  ],
  [
    String.raw`RUN sh -c "[\"sh\",\"-c\",\"deploy --password='${FAKE_VALUE}'\",\"--flag\"]"`,
    "8e794d119bde6e61",
  ],
  [
    String.raw`RUN sh -c "sh -c \"npm config set //r.test/:_authToken '${FAKE_VALUE}'\""`,
    "f238ab240356d520",
  ],
  ["RUN mount -o user=me,token=,uid=1 //nas/a /mnt", "8fdce8adb2eaac4b"],
  [
    `RUN if [ "$ARCH" = "arm64" ]; then sh -c "API_KEY=${FAKE_VALUE} ./build --mode prod"; fi`,
    "23ae64be1043b2bd",
  ],
  [
    'RUN [ "$CI" = "true" ] && ARGS="--with-credentials" ./configure --prefix=/usr',
    "9600eb2a0c4d77fd",
  ],
  [
    `RUN [ "$(API_TOKEN=${FAKE_VALUE} curl -s https://h.example/a)" = "ok" ] && ls`,
    "8611c24b56a937bb",
  ],
  [
    `RUN [ "$(cut -d "," -f 1 a | deploy --token=${FAKE_VALUE} go)" ] && ls`,
    "dd83734baeed8c9a",
  ],
  [
    `RUN sh -c '[ "\`deploy --token=${FAKE_VALUE} go\`" = ok ]'`,
    "3a106bd3cc1ad6bc",
  ],
  [
    String.raw`CMD ["sh", "-c", "[ \"$(deploy --token=${FAKE_VALUE} go)\" = ok ]"]`,
    "8b5ed48da6bcd8d0",
  ],
  [
    String.raw`RUN sh -c "S=\"\$(curl \"https://h.example/x?token=${FAKE_VALUE}\" -o y)\" && ls"`,
    "069afb3fe1304548",
  ],
  [
    `RUN sh -c "S=\\"\\\`deploy \\"--token=${FAKE_VALUE}\\" go\\\`\\" && ls"`,
    "623a93152d6d4aaa",
  ],
  [
    `RUN sh -c "S=\\\`deploy --token='${FAKE_VALUE}'\\\` && ls"`,
    "29969d2fdaed9c7d",
  ],
  [
    `RUN echo "don't change 'https://h.example/x?sig=${FAKE_VALUE}' because the vendor's API needs it"`,
    "cd0da2804a8f6dd8",
  ],
  [
    `RUN echo "don't run 'deploy --token ${FAKE_VALUE}' now, it's old" && ls`,
    "a7a95add7a5e6771",
  ],
  [
    String.raw`RUN cd "C:\temp\"; curl.exe "https://h.example/x?token=${FAKE_VALUE}" -o a.zip; tar "a.zip"`,
    "96ea16ec4ab1a99a",
  ],
  [`RUN echo 'root:'"$PW" | chpasswd`, "b82bbc6ba6670de3"],
  [`RUN echo "root:""$PW" | chpasswd`, "6861c8c754b5f257"],
  [
    `RUN npm config set _authToken a "npm config set _authToken ${FAKE_VALUE}"/x`,
    "eea4b106d158839b",
  ],
  [String.raw`RUN sh -c "echo root:\"\$PW\" | chpasswd"`, "0974064732f685b8"],
  [String.raw`RUN sh -c "echo 'root:'\"\$PW\" | chpasswd"`, "68b60f46787ca0b5"],
  [
    String.raw`RUN sh -c 'echo '\''root:'\''"$PW" | chpasswd'`,
    "7c9a62cbcf96f03f",
  ],
])("%s keeps its fingerprint", (instruction, fingerprint) => {
  expect(fingerprintOf(instruction)).toBe(fingerprint);
});

// The pieces of provider tokens, which can start inside of each other.
const TOKEN_PIECES = [
  ["sk-", "hf_", "ghp_", "gho_", "github_pat_", "npm_", "AKIA", "ASIA"],
  ["aB3dE6gH9", "0123456789", "ABCDEFGH12", "EXAMPLE", "x", "_", "-", " ", "/"],
  ["aB3dE6gH9".repeat(4), "A1B2".repeat(4), "a1".repeat(18)],
].flat();

// What the mask of 0.13.0 looks for, and what can stand around it.
const PIECES = [
  " =:;&|,\"'`$()[]{}#-/@?%.é\u00A0\t".split(""),
  ["  ", "a", "me", "abc", "=", "-- ", " #", "true", "0", "a=b", "1000:1000"],
  ["token", "password", "API_KEY", "PATH", "x=y ", "/run/secrets/x", "$PW"],
  ["--token", "--token ", "--api-key=", "foo--token ", "--a--token ", "-u "],
  ["-u", "--user ", "--user=", "-u=", "--proxy-user ", "me:", "-password "],
  ["Authorization: ", "Cookie: ", "X-Api-Key: ", "Bearer ", "password: "],
  ["npm set ", "npm config set ", "aws configure set ", "//h/:_authToken "],
  ["https://", "h.test/x?", "https://me:pw@h.test/", "?token=", "&a=b", "://"],
  ["docker login -p ", "mysql -p", "echo root:", " | chpasswd", "sh -c "],
  ["$(cat f)", `\${PW:-dev}`, FAKE_VALUE, `ghp_${"aB3dE6gH9".repeat(4)}`],
  ['-u "1:2" ', '"Authorization:a"', "npm set a b c d e f token ", "token -- "],
].flat();

// The item of a Compose list can hold these, an instruction cannot.
const LINES = [
  ["\n", "\r\n", "\n  ", "\u2028", "\\\n", "\\ \n", "\\\r\n", "\nENV "],
  ["\npassword: ", "\n- token: ", "\n  api-key: ", "\nonbuild env "],
  ["\\\\\n", 'token="a\nb"', "-u 'me:a\r\nb'", "\ntoken: $PW #\u2028a"],
].flat();

const createText = (random: () => number, pieces: readonly string[]): string =>
  Array.from(
    { length: 1 + Math.floor(random() * 14) },
    () => pieces[Math.floor(random() * pieces.length)]
  ).join("");

const digestOf = (fingerprints: readonly (string | undefined)[]): string =>
  createHash("sha256")
    .update(fingerprints.join(","))
    .digest("hex")
    .slice(0, 16);

// The digests are those of version 0.13.0.
test.each([
  ["RUN", "98d76018874f3f40"],
  ["ENV", "c2f429f3a9f6856b"],
  ["ONBUILD ENV", "6cd0a32730fc9edd"],
  ["LABEL", "31f0cd23adba4bdc"],
  ["CMD", "f493be410d9ed2c7"],
  ["#", "f2c1fe54de41e095"],
])(
  "5,000 random texts behind %s keep their fingerprints",
  (keyword, digest) => {
    const random = createRandom(1);

    const fingerprints = Array.from({ length: 5000 }, () =>
      fingerprintOf(`${keyword} ${createText(random, PIECES)}.`)
    );

    expect(digestOf(fingerprints)).toBe(digest);
  }
);

test("5,000 random runs of provider tokens keep their fingerprints", () => {
  const random = createRandom(1);

  const fingerprints = Array.from({ length: 5000 }, () =>
    fingerprintOf(`RUN echo ${createText(random, TOKEN_PIECES)}.`)
  );

  expect(digestOf(fingerprints)).toBe("09c976eed8c4b26c");
});

test("5,000 random items of a Compose list keep their fingerprints", () => {
  const random = createRandom(1);
  const pieces = [PIECES, LINES, LINES, LINES].flat();

  const fingerprints = Array.from({ length: 5000 }, () => {
    const item = JSON.stringify(createText(random, pieces));

    return fingerprintAt(
      { file: "a.yaml", line: 4, rule: "docker-doctor/no-broad-bind-mount" },
      `services:\n  app:\n    volumes:\n      - ${item}\n`
    );
  });

  expect(digestOf(fingerprints)).toBe("37aa25d81dc560ca");
});
