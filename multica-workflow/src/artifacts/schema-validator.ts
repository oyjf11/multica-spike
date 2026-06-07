// src/artifacts/schema-validator.ts
import { readFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { Ajv } from "ajv";
import type { GateResult } from "../multica/types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(
  readFileSync(join(__dirname, "../../schemas/result.schema.json"), "utf8")
);

const ajv = new Ajv();
const validateSchema = ajv.compile(schema);

export class SchemaValidator {
  async validate(workDir: string): Promise<GateResult> {
    const resultPath = join(workDir, "result.json");

    if (!existsSync(resultPath)) {
      return { passed: false, reason: "result.json not found in work_dir" };
    }

    let data: unknown;
    try {
      data = JSON.parse(readFileSync(resultPath, "utf8"));
    } catch {
      return { passed: false, reason: "Failed to parse result.json" };
    }

    if (!validateSchema(data)) {
      const msg = ajv.errorsText(validateSchema.errors);
      return { passed: false, reason: `Schema validation failed: ${msg}` };
    }

    const result = data as { checks: Array<{ exit_code: number; name: string }> };
    const failing = result.checks.filter((c) => c.exit_code !== 0);
    if (failing.length > 0) {
      return {
        passed: false,
        reason: `Checks with non-zero exit_code: ${failing.map((c) => c.name).join(", ")}`,
      };
    }

    return { passed: true, reason: null };
  }
}
