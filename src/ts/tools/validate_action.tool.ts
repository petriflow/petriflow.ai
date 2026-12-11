import {z} from "zod";
import {InferSchema} from "xmcp";
import {currentSignal, noteOutcome} from "../services/core/request-scope.service";
import actionValidationService from "../services/validation/action-validation.service";
import {readOnlyTool} from "../services/core/tool-metadata";
import {getConfig} from "../services/core/config.service";
import {isValidationUnavailableError, unavailableOutcome, unavailableToolResult} from "../services/validation/validation-errors";

export const schema = {
  definition: z.string().max(getConfig().groovy.maxActionChars)
    .describe("The Petriflow action definition (Groovy code) to validate"),
};

export const outputSchema = {
  valid: z.boolean().describe("Whether the action definition compiles"),
  issues: z.array(z.object({
    rule: z.string().describe("Identifier of the check that produced the issue"),
    severity: z.enum(["error", "warning"]).describe("Severity of the issue"),
    message: z.string().describe("Detailed description of the issue"),
    line: z.number().optional().describe("1-based line number in the action source"),
    column: z.number().optional().describe("1-based column number in the action source"),
  })).describe("List of validation issues"),
};

export const metadata = readOnlyTool("validate_action", "Validate a Petriflow action", "Validate a Petriflow action definition (Groovy code) by compiling it against the Petriflow DSL");

export default async function validateAction({definition}: InferSchema<typeof schema>) {
  let result;
  try {
    result = await actionValidationService.validate(definition, {source: "mcp", signal: currentSignal()});
  } catch (err) {
    if (isValidationUnavailableError(err)) {
      noteOutcome(unavailableOutcome(err));
      return unavailableToolResult();
    }
    throw err;
  }

  return {structuredContent: result};
}
