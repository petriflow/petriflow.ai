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
  name: "petriflow-components",
  title: "Petriflow components",
  description: "List available Petriflow field components",
  mimeType: "application/json",
};

export default function listComponents({version}: InferSchema<typeof schema>): TextResourceResult {
  return textResource(`petriflow://versions/${version}/components`, metadata, JSON.stringify({components: petriflowDataService.listComponents(version)}, null, 2));
}
