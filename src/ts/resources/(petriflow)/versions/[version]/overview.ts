import {InferSchema} from "xmcp";
import petriflowDataService from "../../../../services/petriflow/petriflow-data.service";
import {textResource, type TextResourceResult} from "../../../../services/mcp/resource-content";
import versionCompletions from "../../../../services/petriflow/version-completions.service";
import {z} from "zod";

export const schema = {
  version: z.string().describe("Version of the schema"),
};

export const complete = versionCompletions;

export const metadata = {
  name: "overview",
  title: "Petriflow Overview",
  description: "Show overview of Petriflow language",
  mimeType: "text/markdown",
};

export default function getOverview({version}: InferSchema<typeof schema>): TextResourceResult {
  return textResource(`petriflow://versions/${version}/overview`, metadata, petriflowDataService.getOverview(version));
}
