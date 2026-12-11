import {z} from "zod";
import petriflowVersionService from "../services/petriflow/petriflow-version.service";
import {readOnlyTool} from "../services/core/tool-metadata";

export const outputSchema = {
  versions: z.array(z.object({
    version: z.string(),
    releaseDate: z.string(),
    prerelease: z.boolean(),
    latest: z.boolean()
  }))
}

export const metadata = readOnlyTool("list_versions", "List versions of Petriflow language", "List all versions of Petriflow language", {openWorld: true});

export default async function getVersions() {
  return {structuredContent: {versions: petriflowVersionService.listVersions()}};
}
