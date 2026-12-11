import {z} from "zod";
import {InferSchema} from "xmcp";
import petriflowDataService from "../services/petriflow/petriflow-data.service";
import {readOnlyTool} from "../services/core/tool-metadata";

export const schema = {
  version: z.string().describe("Version of the schema"),
};

export const outputSchema = {
  examples: z.array(z.object({
    name: z.string().describe("Name of the example"),
    app: z.string().describe("Name of the app"),
    description: z.string().describe("Description of the example"),
  })).describe("List of examples"),
};

export const metadata = readOnlyTool("list_examples", "List examples of Petriflow language", "List all examples in Petriflow language");

export default async function listExamples({version}: InferSchema<typeof schema>) {
  const examples = petriflowDataService.listExamples(version);
  return {structuredContent: {examples}};
}
