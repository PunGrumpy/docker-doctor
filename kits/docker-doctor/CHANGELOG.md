# docker-doctor-kit

## 0.2.3

### Patch Changes

- 627c870: Only documentation and a descriptor comment changed. The kit docs no longer list by date which agents declare a skills directory, and say instead that the skill is exposed in every skills directory an agent's kit declares, and named by path for an agent whose kit declares none.
- Updated dependencies [797922e]
- Updated dependencies [ae11d37]
- Updated dependencies [b90adb5]
- Updated dependencies [28e76e3]
- Updated dependencies [b90adb5]
- Updated dependencies [c337d52]
- Updated dependencies [690c848]
- Updated dependencies [4b9d62d]
- Updated dependencies [65d0fd4]
- Updated dependencies [627c870]
- Updated dependencies [a286450]
- Updated dependencies [a286450]
- Updated dependencies [482997a]
- Updated dependencies [79c15d2]
- Updated dependencies [079391b]
- Updated dependencies [89e01f7]
- Updated dependencies [79c15d2]
- Updated dependencies [65d0fd4]
- Updated dependencies [079391b]
  - @docker-doctor/cli@0.11.2

## 0.2.2

### Patch Changes

- Updated dependencies [e115553]
- Updated dependencies [d900fe1]
- Updated dependencies [8314c29]
- Updated dependencies [cb1e768]
- Updated dependencies [d900fe1]
- Updated dependencies [d900fe1]
- Updated dependencies [fd5b15f]
- Updated dependencies [e115553]
  - @docker-doctor/cli@0.11.1

## 0.2.1

### Patch Changes

- Updated dependencies [d9284c3]
- Updated dependencies [bb488c8]
- Updated dependencies [b2bbda5]
- Updated dependencies [b2bbda5]
- Updated dependencies [858e10e]
- Updated dependencies [3b9a31f]
- Updated dependencies [0fe184e]
- Updated dependencies [b1c034f]
- Updated dependencies [4b79237]
- Updated dependencies [4b79237]
- Updated dependencies [4b79237]
- Updated dependencies [2886837]
- Updated dependencies [b772915]
- Updated dependencies [91164dd]
- Updated dependencies [1c126e6]
- Updated dependencies [b2bbda5]
- Updated dependencies [7da50a3]
- Updated dependencies [b2bbda5]
- Updated dependencies [2bb31b6]
- Updated dependencies [4b79237]
- Updated dependencies [b2bbda5]
- Updated dependencies [4b79237]
  - @docker-doctor/cli@0.11.0

## 0.2.0

### Minor Changes

- 5470203: The kit now publishes as a Kit Specification v3 image, so it composes with the built-in agents of Docker Sandboxes 0.51 and later. It ships the pinned CLI with its own Node runtime, so the base image no longer needs Node and sandbox creation no longer reaches npm. Docker Sandboxes now places the bundled skill for the agents whose kits declare a skills directory, which today means Claude Code and Codex. Other agents are pointed at the skill's file. On sbx older than 0.51, use `docker.io/pungrumpy/docker-doctor-kit:0.1.14`.

### Patch Changes

- Updated dependencies [a554274]
- Updated dependencies [53e911e]
- Updated dependencies [dd5a33a]
- Updated dependencies [af17870]
- Updated dependencies [2f9659d]
- Updated dependencies [e4c5ca7]
- Updated dependencies [45dd097]
- Updated dependencies [d69e199]
- Updated dependencies [09721ae]
- Updated dependencies [0d1831c]
  - @docker-doctor/cli@0.10.0

## 0.1.14

### Patch Changes

- Updated dependencies [e76b2ea]
- Updated dependencies [935de53]
- Updated dependencies [e76b2ea]
- Updated dependencies [562f174]
- Updated dependencies [d112e09]
  - @docker-doctor/cli@0.9.1

## 0.1.13

### Patch Changes

- Updated dependencies [dd6fd5a]
  - @docker-doctor/cli@0.9.0

## 0.1.12

### Patch Changes

- Updated dependencies [0e6fbc9]
- Updated dependencies [497266c]
- Updated dependencies [d9b100b]
- Updated dependencies [c76f7f3]
- Updated dependencies [eb5d0c0]
- Updated dependencies [497266c]
- Updated dependencies [475045e]
  - @docker-doctor/cli@0.8.0

## 0.1.11

### Patch Changes

- Updated dependencies [c752e18]
  - @docker-doctor/cli@0.7.0

## 0.1.10

### Patch Changes

- Updated dependencies [d3ffd60]
- Updated dependencies [9f98188]
- Updated dependencies [1adb12a]
- Updated dependencies [9d5a558]
- Updated dependencies [2930957]
- Updated dependencies [d35a759]
  - @docker-doctor/cli@0.6.1

## 0.1.9

### Patch Changes

- Updated dependencies [23deed0]
- Updated dependencies [478cc64]
- Updated dependencies [f3a15f8]
- Updated dependencies [632961c]
  - @docker-doctor/cli@0.6.0

## 0.1.8

### Patch Changes

- Updated dependencies [f538085]
  - @docker-doctor/cli@0.5.3

## 0.1.7

### Patch Changes

- Updated dependencies [590ea75]
- Updated dependencies [66816aa]
- Updated dependencies [5b03d3d]
- Updated dependencies [61264f3]
- Updated dependencies [d9b9a43]
- Updated dependencies [c30dd7f]
  - @docker-doctor/cli@0.5.2

## 0.1.6

### Patch Changes

- Updated dependencies [8bded00]
- Updated dependencies [fed7f98]
  - @docker-doctor/cli@0.5.1
