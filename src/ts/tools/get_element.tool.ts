import {z} from "zod";
import {InferSchema} from "xmcp";
import petriflowDataService from "../services/petriflow/petriflow-data.service";
import {readOnlyTool} from "../services/core/tool-metadata";

export const schema = {
  version: z.string().describe("Version of the schema"),
  name: z.string().describe("Name of the element"),
};

export const metadata = readOnlyTool("get_element", "Get the XSD schema of a Petriflow element", "Get the XSD schema of a Petriflow element");

export default async function getElement({version, name}: InferSchema<typeof schema>) {
  return petriflowDataService.getElement(version, name);
}
