import {InferSchema} from "xmcp";
import {z} from "zod";
import petriflowDataService from "../../../../../../services/petriflow/petriflow-data.service";
import {textResource, type TextResourceResult} from "../../../../../../services/mcp/resource-content";
import versionCompletions from "../../../../../../services/petriflow/version-completions.service";

export const schema = {
  version: z.string().describe("Petriflow language version"),
  element: z.string().describe("Name of the element"),
};

export const complete = versionCompletions;

export const metadata = {
  name: "petriflow-element",
  title: "Petriflow element XSD",
  description: "Get the XSD definition of a Petriflow element",
  mimeType: "application/xml",
};

export default function getElement({version, element}: InferSchema<typeof schema>): TextResourceResult {
  return textResource(`petriflow://versions/${version}/elements/${element}`, metadata, petriflowDataService.getElement(version, element));
}
