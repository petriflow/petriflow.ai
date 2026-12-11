import {z} from "zod";
import {InferSchema} from "xmcp";
import petriflowDataService from "../services/petriflow/petriflow-data.service";
import {readOnlyTool} from "../services/core/tool-metadata";

export const schema = {
  version: z.string().describe("Version of the schema"),
};

export const metadata = readOnlyTool("get_overview", "Overview of Petriflow language", "Show overview of Petriflow language");

export default async function getOverview({version}: InferSchema<typeof schema>) {
  return petriflowDataService.getOverview(version);
}
