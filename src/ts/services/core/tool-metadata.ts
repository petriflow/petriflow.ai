import {withToolFeatureFlag} from "./feature-flags.service";

/** MCP tool annotations as xmcp publishes them in `tools/list` (services must not import xmcp's own type). */
export interface ToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/**
 * The shape xmcp reads from a tool's `metadata` export. xmcp reads `annotations` and silently drops any other key, so the
 * return type is declared: a misspelled key is then a compile error instead of a tool published without hints.
 */
export interface ReadOnlyToolMetadata {
  name: string;
  description: string;
  annotations: ToolAnnotations;
  enabled: boolean;
}

/**
 * The metadata of a tool that only reads: every tool of this server is one, so the annotations are the same for all of them.
 * `openWorld` is for a tool whose answer can depend on something outside the server (the version list and the schema).
 */
export function readOnlyTool(name: string, title: string, description: string, options: {openWorld?: boolean} = {}): ReadOnlyToolMetadata {
  return withToolFeatureFlag({
    name,
    description,
    annotations: {
      title,
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: options.openWorld ?? false,
    },
  });
}
