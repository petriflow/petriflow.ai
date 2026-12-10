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
      instructions: "",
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
