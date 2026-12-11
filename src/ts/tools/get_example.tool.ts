import {z} from "zod";
import {InferSchema} from "xmcp";
import petriflowDataService from "../services/petriflow/petriflow-data.service";
import {readOnlyTool} from "../services/core/tool-metadata";

export const schema = {
  version: z.string().describe("Version of the example"),
  app: z.string().describe("Name of the app"),
  example: z.string().describe("Name of the example"),
};

export const metadata = readOnlyTool("get_example", "Get the content of an example process", "Get the content of an example process");

export default async function getExample({version, app, example}: InferSchema<typeof schema>) {
  return petriflowDataService.getExample(version, app, example);
}
