import {InferSchema} from "xmcp";
import {z} from "zod";
import petriflowDataService from "../../../../../../services/petriflow/petriflow-data.service";
import {textResource, type TextResourceResult} from "../../../../../../services/mcp/resource-content";
import versionCompletions from "../../../../../../services/petriflow/version-completions.service";

export const schema = {
  version: z.string().describe("Petriflow language version"),
  action: z.string().describe("Name of the action: the base name or an entry from list_actions such as choose-0"),
};

export const complete = versionCompletions;

export const metadata = {
  name: "petriflow-action",
  title: "Petriflow action definition",
  description: "Get the complete definition of a Petriflow action",
  mimeType: "application/json",
};

export default function getAction({version, action}: InferSchema<typeof schema>): TextResourceResult {
  return textResource(`petriflow://versions/${version}/actions/${action}`, metadata, JSON.stringify({action: petriflowDataService.getAction(version, action)}, null, 2));
}
