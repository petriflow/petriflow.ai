import {z} from "zod";
import {InferSchema} from "xmcp";
import {generateAppManifest} from "../services/packaging/app-manifest.service";
import {SAFE_SEGMENT_PATTERN} from "../services/core/process-identifier";
import {readOnlyTool} from "../services/core/tool-metadata";

export const schema = {
  appId: z.string().trim().min(1)
    .regex(SAFE_SEGMENT_PATTERN, "Application id must match [A-Za-z0-9][A-Za-z0-9._-]*")
    .describe("Unique application identifier (app_id); also the processes/ subfolder name"),
  name: z.string().trim().min(1).describe("Application display name"),
  version: z.string().trim().min(1).describe("Application version, for example 1.0.0"),
  processes: z.array(z.string().trim().min(1)).min(1)
    .describe("Process ids in the form <appId>/<processId>; the prefix must match appId"),
  description: z.string().trim().optional().describe("Application description; omitted when empty"),
  author: z.string().trim().optional().describe("Application author; omitted when empty"),
  title: z.string().trim().optional().describe("Case title; defaults to name"),
};

export const metadata = readOnlyTool("generate_app_manifest", "Generate application manifest", "Generate manifest.xml for a Petriflow application bundle deployed to cloud NAE");

export default async function generateAppManifestTool(input: InferSchema<typeof schema>) {
  return generateAppManifest(input);
}
