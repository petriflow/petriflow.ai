import {z} from "zod";
import {InferSchema} from "xmcp";
import petriflowDataService from "../services/petriflow/petriflow-data.service";
import {readOnlyTool} from "../services/core/tool-metadata";

export const schema = {
  version: z.string().describe("Version of the schema"),
};

export const metadata = readOnlyTool("get_schema", "Get XSD schema of Petriflow language", "Get complete XSD schema of Petriflow language", {openWorld: true});

export default async function getSchema({version}: InferSchema<typeof schema>) {
  return petriflowDataService.getSchemaXsd(version);
}
