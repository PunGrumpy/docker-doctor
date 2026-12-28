import { spawnSync } from "node:child_process";
import fs from "node:fs";

// The state is a letter. The name before it can hold spaces and brackets.
const PROCESS_STAT =
  /\) \S (?<parent>-?\d+) (?<group>-?\d+) (?<session>-?\d+) (?<tty>-?\d+) (?<foreground>-?\d+) /u;

// The last bracket ends the name.
const readFields = (stat: string) =>
  PROCESS_STAT.exec(stat.slice(stat.lastIndexOf(")")))?.groups;

const NO_FOREGROUND_GROUP = "-1";

/**
 * Whether `/proc/<pid>/stat` shows a process that may use its terminal, or
 * null when the text is something else. A process without a controlling
 * terminal has no job control that could stop it.
 */
export const isForegroundInStat = (stat: string): boolean | null => {
  const groups = readFields(stat);

  if (groups === undefined) {
    return null;
  }

  return (
    groups.foreground === NO_FOREGROUND_GROUP ||
    groups.foreground === groups.group
  );
};

const NO_TERMINAL = /^\?+$|^-$/u;

/** The same from what `ps -o stat=,tty=` prints. */
export const isForegroundInPs = (output: string): boolean | null => {
  const [state, tty] = output.trim().split(/\s+/u);

  if (state === undefined || tty === undefined) {
    return null;
  }

  return state.includes("+") || NO_TERMINAL.test(tty);
};

const readStat = (): string => {
  try {
    return fs.readFileSync("/proc/self/stat", "utf-8");
  } catch {
    return "";
  }
};

const askPs = (): string =>
  spawnSync("/bin/ps", ["-o", "stat=,tty=", "-p", String(process.pid)], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
  }).stdout ?? "";

/**
 * Whether this process may read its terminal and change its mode. The kernel
 * stops a background process that tries, and a signal handler cannot prevent
 * it. When nothing can tell, the answer is no.
 */
export const isInForeground = (): boolean =>
  process.platform === "win32" ||
  (isForegroundInStat(readStat()) ?? isForegroundInPs(askPs()) ?? false);

const deviceAt = (file: string): number | null => {
  try {
    return fs.statSync(file).rdev;
  } catch {
    return null;
  }
};

const controllingDevice = (): number | null => {
  const tty = readFields(readStat())?.tty;

  if (tty !== undefined) {
    return Number(tty);
  }

  const [, name] = askPs().trim().split(/\s+/u);

  return name === undefined ? null : deviceAt(`/dev/${name}`);
};

/**
 * Whether stdin and stdout are the terminal whose keys can send this process a
 * signal. A terminal signals only the session that it controls, and a program
 * can start this one on a terminal that controls none.
 */
export const isAtControllingTerminal = (): boolean => {
  if (process.platform === "win32") {
    return false;
  }

  const devices = new Set([controllingDevice(), deviceAt("/dev/tty")]);

  return [0, 1].every((fd) => devices.has(fs.fstatSync(fd).rdev));
};
