import {withToolFeatureFlag} from "./feature-flags.service";

/**
 * The metadata of a tool that only reads: every tool of this server is one, so the annotation is the same for all of them.
 * `openWorld` is for a tool whose answer can depend on something outside the server (the version list and the schema).
 */
export function readOnlyTool(name: string, title: string, description: string, options: {openWorld?: boolean} = {}) {
  return withToolFeatureFlag({
    name,
    description,
    annotation: {
      title,
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: options.openWorld ?? false,
    },
  });
}
