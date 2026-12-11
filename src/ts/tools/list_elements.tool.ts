import {z} from "zod";
import {InferSchema} from "xmcp";
import petriflowDataService from "../services/petriflow/petriflow-data.service";
import {readOnlyTool} from "../services/core/tool-metadata";

export const schema = {
  version: z.string().describe("Version of the schema"),
};

export const outputSchema = {
  elements: z.array(z.object({
    name: z.string().describe("Name of the element"),
    description: z.string().describe("Description of the element"),
  })).describe("List of elements"),
};

export const metadata = readOnlyTool("list_elements", "List elements of Petriflow language", "List all elements of Petriflow language");

export default async function listElements({version}: InferSchema<typeof schema>) {
  const elements = petriflowDataService.listElements(version);
  return {structuredContent: {elements}};
}
