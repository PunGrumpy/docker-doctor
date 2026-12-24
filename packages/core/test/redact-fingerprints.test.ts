import { expect, test } from "bun:test";

import { fingerprintDiagnostics } from "../src/runners/fingerprint";

const FAKE_VALUE = "Fk3v4lu3Zq9Xw7";

const fingerprintOf = (instruction: string): string | undefined =>
  fingerprintDiagnostics(
    [
      {
        file: "Dockerfile",
        help: "",
        line: 2,
        message: "",
        rule: "docker-doctor/avoid-run-cd",
        severity: "info",
      },
    ],
    { Dockerfile: `FROM alpine:3.21\n${instruction}\n` }
  ).at(0)?.fingerprint;

// Version 0.13.0 gives these fingerprints. It hides each of the secrets, and the
// text behind some of them too, so the baselines it saved hold these.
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
  [`RUN S="$(echo "root:${FAKE_VALUE}" | chpasswd)" && ls`, "b9796a3d0caeb25d"],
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
    "29a66765c537db36",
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
  [String.raw`RUN sh -c "echo root:\"\$PW\" | chpasswd"`, "0974064732f685b8"],
  [String.raw`RUN sh -c "echo 'root:'\"\$PW\" | chpasswd"`, "68b60f46787ca0b5"],
  [
    String.raw`RUN sh -c 'echo '\''root:'\''"$PW" | chpasswd'`,
    "7c9a62cbcf96f03f",
  ],
])("%s keeps its fingerprint", (instruction, fingerprint) => {
  expect(fingerprintOf(instruction)).toBe(fingerprint);
});
