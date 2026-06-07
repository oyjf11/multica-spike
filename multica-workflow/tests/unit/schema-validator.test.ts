// tests/unit/schema-validator.test.ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeFileSync, mkdirSync, rmSync } from "fs";
import { join } from "path";
import { SchemaValidator } from "../../src/artifacts/schema-validator.js";

const TMP = "/tmp/multica-test-workdir";

beforeEach(() => mkdirSync(TMP, { recursive: true }));
afterEach(() => rmSync(TMP, { recursive: true, force: true }));

const validResult = {
  schema_version: "1.0",
  workflow_run_id: "wf_001",
  stage: "test",
  status: "passed",
  commit_sha: "abc1234",
  artifacts: [],
  checks: [{ name: "unit", status: "passed", command: "pnpm test", exit_code: 0 }],
  blockers: [],
};

describe("SchemaValidator", () => {
  it("passes when result.json is valid and all checks exit_code 0", async () => {
    writeFileSync(join(TMP, "result.json"), JSON.stringify(validResult));
    const v = new SchemaValidator();
    const result = await v.validate(TMP);
    expect(result.passed).toBe(true);
    expect(result.reason).toBeNull();
  });

  it("fails when result.json is missing", async () => {
    const v = new SchemaValidator();
    const result = await v.validate(TMP);
    expect(result.passed).toBe(false);
    expect(result.reason).toMatch(/not found/i);
  });

  it("fails when result.json is invalid JSON", async () => {
    writeFileSync(join(TMP, "result.json"), "not json");
    const v = new SchemaValidator();
    const result = await v.validate(TMP);
    expect(result.passed).toBe(false);
    expect(result.reason).toMatch(/parse/i);
  });

  it("fails when schema validation fails (missing required field)", async () => {
    const bad = { ...validResult };
    delete (bad as Record<string, unknown>)["checks"];
    writeFileSync(join(TMP, "result.json"), JSON.stringify(bad));
    const v = new SchemaValidator();
    const result = await v.validate(TMP);
    expect(result.passed).toBe(false);
    expect(result.reason).toMatch(/schema/i);
  });

  it("fails when any check has non-zero exit_code", async () => {
    const bad = {
      ...validResult,
      checks: [{ name: "unit", status: "failed", command: "pnpm test", exit_code: 1 }],
    };
    writeFileSync(join(TMP, "result.json"), JSON.stringify(bad));
    const v = new SchemaValidator();
    const result = await v.validate(TMP);
    expect(result.passed).toBe(false);
    expect(result.reason).toMatch(/exit_code/i);
  });
});
