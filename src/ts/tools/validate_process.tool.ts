import {z} from "zod";
import {InferSchema} from "xmcp";
import {currentSignal, noteOutcome} from "../services/request-scope.service";
import validationService from "../services/validation.service";
import {SAFE_SEGMENT_PATTERN} from "../services/process-identifier";
import {withToolFeatureFlag} from "../services/feature-flags.service";
import {isValidationUnavailableError, unavailableOutcome, unavailableToolResult} from "../services/validation-errors";

export const schema = {
  version: z.string().describe("Version of the Petriflow language. Use 'latest' to resolve the cached latest version"),
  // 1 MiB, the same as the HTTP body limit.
  xml: z.string().max(1_048_576).describe("The Petriflow process XML to validate"),
  appId: z.string().trim().min(1)
    .regex(SAFE_SEGMENT_PATTERN, "Application id must match [A-Za-z0-9][A-Za-z0-9._-]*")
    .optional()
    .describe("Application id; when set, the process id must be <appId>/<processId>"),
};

export const outputSchema = {
  valid: z.boolean().describe("Whether the process XML is valid"),
  issues: z.array(z.object({
    rule: z.string().describe("Identifier of the rule (or 'xsd'/'xml') that produced the issue"),
    severity: z.enum(["error", "warning"]).describe("Severity of the issue"),
    message: z.string().describe("Detailed description of the issue"),
    path: z.string().optional().describe("XPath-like location of the offending element"),
    line: z.number().optional().describe("1-based line number in the XML"),
    column: z.number().optional().describe("1-based column number in the XML"),
  })).describe("List of validation issues"),
};

export const metadata = withToolFeatureFlag({
  name: "validate_process",
  description: "Validate a Petriflow process XML against its schema and semantic rules",
  annotation: {
    title: "Validate a Petriflow process XML",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
  }
});

export default async function validateProcess({version, xml, appId}: InferSchema<typeof schema>) {
  let result;
  try {
    result = await validationService.validate(xml, version, {appId, source: "mcp", signal: currentSignal()});
  } catch (err) {
    if (isValidationUnavailableError(err)) {
      noteOutcome(unavailableOutcome(err));
      return unavailableToolResult();
    }
    throw err;
  }

  return {structuredContent: result};
}
