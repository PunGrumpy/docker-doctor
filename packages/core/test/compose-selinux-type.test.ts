import { expect, test } from "bun:test";

import { noWeakenedConfinement } from "../src/rules/compose-security";

const FILE = "compose.yaml";

const findings = (option: string): number =>
  noWeakenedConfinement.check(
    { services: { app: { security_opt: [option] } } },
    FILE
  ).length;

test.each([
  "label=type:spc_t",
  "label:type:spc_t",
  " label=type:spc_t ",
  `label=type:\${TYPE:-spc_t}`,
])("%p leaves the container unconfined by SELinux", (option) => {
  expect(findings(option)).toBe(1);
});

test.each([
  "label=type:container_t",
  "label=type:svirt_apache_t",
  "label=type:spc_tools_t",
  "label=user:spc_t",
  "label=level:s0:c100,c200",
  `label=type:\${TYPE}`,
])("%p keeps a confined type or says nothing", (option) => {
  expect(findings(option)).toBe(0);
});
