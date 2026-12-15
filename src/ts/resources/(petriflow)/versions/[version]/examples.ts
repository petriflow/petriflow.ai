import {InferSchema} from "xmcp";
import {z} from "zod";
import petriflowDataService from "../../../../services/petriflow/petriflow-data.service";
import {textResource, type TextResourceResult} from "../../../../services/mcp/resource-content";
import versionCompletions from "../../../../services/petriflow/version-completions.service";

export const schema = {
  version: z.string().describe("Petriflow language version"),
};

export const complete = versionCompletions;

export const metadata = {
  name: "petriflow-examples",
  title: "Petriflow examples",
  description: "List available Petriflow process examples",
  mimeType: "application/json",
};

export default function listExamples({version}: InferSchema<typeof schema>): TextResourceResult {
  return textResource(`petriflow://versions/${version}/examples`, metadata, JSON.stringify({examples: petriflowDataService.listExamples(version)}, null, 2));
}
