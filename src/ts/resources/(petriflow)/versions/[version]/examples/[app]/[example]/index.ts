import {InferSchema} from "xmcp";
import {z} from "zod";
import petriflowDataService from "../../../../../../../services/petriflow/petriflow-data.service";
import {textResource, type TextResourceResult} from "../../../../../../../services/mcp/resource-content";
import versionCompletions from "../../../../../../../services/petriflow/version-completions.service";

export const schema = {
  version: z.string().describe("Petriflow language version"),
  app: z.string().describe("Name of the app"),
  example: z.string().describe("Name of the example"),
};

export const complete = versionCompletions;

export const metadata = {
  name: "petriflow-example",
  title: "Petriflow process example",
  description: "Get the XML content of a Petriflow process example",
  mimeType: "application/xml",
};

export default function getExample({version, app, example}: InferSchema<typeof schema>): TextResourceResult {
  return textResource(`petriflow://versions/${version}/examples/${app}/${example}`, metadata, petriflowDataService.getExample(version, app, example));
}
