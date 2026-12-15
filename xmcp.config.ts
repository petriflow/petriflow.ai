import {type XmcpConfig} from "xmcp";

const config: XmcpConfig = {
    http: true,
    paths: {
      tools: "./src/ts/tools",
      prompts: false,
      resources:"./src/ts/resources",
    },
    template: {
      name: "Petriflow MCP",
      description: "MCP server for Petriflow, exposing Petriflow tools and resources to MCP-compatible AI clients.",
      // Sent to every client at connect time; it must name only tools this server has (integration test checks it).
      instructions: "Tools and resources for Petriflow, the process language of the Netgrif Application Engine. "
        + "Never write Petriflow XML or actions from memory: call list_versions and get_overview first, and look up "
        + "the schema, elements, components and action functions (get_schema, get_element, list_components, list_actions) "
        + "for the version you use. Before designing a process, read get_modeling_principles. Validate every process "
        + "with validate_process (pass appId when process ids are <appId>/<processId>) and every action with "
        + "validate_action, and fix what they report. All tools only read or validate: nothing is deployed or stored. "
        + "When the skills create-process, create-action and verify-process are available, follow them.",
      icons: [{src: "src/public/assets/logo.png", mimeType: "image/png"}],
    },
    experimental: {
      adapter: "fastify"
    },
    bundler: (config:any) => {
      const configuredExternals = config.externals;
      const externals = Array.isArray(configuredExternals)
        ? configuredExternals
        : configuredExternals
          ? [configuredExternals]
          : [];

      return {
        ...config,
        externals: [
          ...externals,
          {libxmljs5: "commonjs libxmljs5"},
          // One copy of pino/semver in the process: the xmcp adapter graph must not bundle its own.
          // zod stays bundled because xmcp relies on its own copy.
          ({request}: {request?: string}, callback: (error?: Error, result?: string) => void) =>
            request && ["pino", "semver"].includes(request.split("/")[0])
              ? callback(undefined, `commonjs ${request}`)
              : callback(),
        ]
      };
    }
  };

export default config;
