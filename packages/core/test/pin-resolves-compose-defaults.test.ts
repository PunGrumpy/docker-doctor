import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  parseCompose,
} from "../src/parsers/compose-parser";
import { pinServiceImage } from "../src/rules/compose";
import { pinModelVersion } from "../src/rules/compose-models";

const checkImage = (image: string) => {
  const source = `services:\n  app:\n    image: "${image}"\n`;

  return pinServiceImage.check(
    parseCompose(source, "compose.yml"),
    "compose.yml",
    {
      locate: createComposeLocator(source),
    }
  );
};

const checkModel = (model: string) => {
  const source = `models:\n  llm:\n    model: "${model}"\n`;

  return pinModelVersion.check(
    parseCompose(source, "compose.yml"),
    "compose.yml",
    {
      locate: createComposeLocator(source),
    }
  );
};

describe("pin-service-image with an interpolation default", () => {
  test("reports a tag whose default is latest, naming both forms", () => {
    const diagnostics = checkImage(`redis:\${REDIS_TAG:-latest}`);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].line).toBe(3);
    expect(diagnostics[0].message).toContain(`'redis:\${REDIS_TAG:-latest}'`);
    expect(diagnostics[0].message).toContain("'redis:latest'");
  });

  test("reports an image that has no tag once the default is applied", () => {
    const diagnostics = checkImage(`\${REGISTRY:-ghcr.io}/acme/api`);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("'ghcr.io/acme/api'");
    expect(diagnostics[0].message).toContain("does not specify a tag");
  });

  test("reports a nested default", () => {
    const diagnostics = checkImage(`redis:\${REDIS_TAG:-\${TAG:-latest}}`);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("'redis:latest'");
  });

  test("reports a default written without a colon", () => {
    const diagnostics = checkImage(`redis:\${REDIS_TAG-latest}`);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("'redis:latest'");
  });

  test("skips an empty default, which leaves no tag to judge", () => {
    expect(checkImage(`redis:\${REDIS_TAG:-}`)).toHaveLength(0);
  });

  test("skips an empty default, which leaves no digest to judge", () => {
    expect(checkImage(`redis@\${D:-}`)).toHaveLength(0);
  });

  test("still reports a literal image that ends in a colon", () => {
    const diagnostics = checkImage("redis:");

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain(
      "image 'redis:' does not specify a tag"
    );
  });

  test("accepts a tag whose default is pinned", () => {
    expect(checkImage(`redis:\${REDIS_TAG:-7.4.1}`)).toHaveLength(0);
  });

  test.each([`redis:\${REDIS_TAG}`, `redis:\${REDIS_TAG:?set me}`])(
    "skips %s, which has no default",
    (image) => {
      expect(checkImage(image)).toHaveLength(0);
    }
  );

  test("skips a reference that still depends on a variable", () => {
    expect(checkImage(`\${REGISTRY}/acme/api:\${TAG:-latest}`)).toHaveLength(0);
  });
});

describe("pin-model-version with an interpolation default", () => {
  test("reports a model whose default tag is latest", () => {
    const diagnostics = checkModel(`ai/smollm2:\${TAG:-latest}`);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("'ai/smollm2:latest'");
  });

  test("skips an empty default, which leaves no tag to judge", () => {
    expect(checkModel(`ai/smollm2:\${TAG:-}`)).toHaveLength(0);
  });

  test("skips a model tag with no default", () => {
    expect(checkModel(`ai/smollm2:\${TAG}`)).toHaveLength(0);
  });
});
