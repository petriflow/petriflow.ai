# Petriflow

Design, write and validate [Petriflow](https://github.com/petriflow/petriflow) processes for the Netgrif Application
Engine with Claude. The plugin gives Claude the public Petriflow MCP connector and three skills that guide it from a
business requirement to validated process XML. How to add it is described at https://ai.petriflow.org/#claude-plugin.

## What you get

- **The Petriflow MCP connector** (`https://ai.petriflow.org/mcp`): tools for the Petriflow language and its validators.
  Claude looks up language versions, the overview, the XSD schema, elements, examples, form components and the Action
  API, reads the modeling principles, validates whole processes and single actions (including their Groovy code), and
  generates an application `manifest.xml`.
- **Skill `create-process`**: turns a requirement into one or more processes. Claude analyses it, proposes an
  architecture and waits for your approval, then writes and validates the XML and keeps an application README with a
  process map.
- **Skill `create-action`**: writes and validates the Groovy code of one action inside a process.
- **Skill `verify-process`**: validates a process and proposes fixes for what the validator reports.

## Where it works

- **Claude Code and Cowork:** the connector loads with the plugin, and the skills work in your project folder.
- **claude.ai chat and the Claude desktop app:** the connector is listed under **Connectors** on the plugin's page and needs
  no account or sign-in. Without a project folder, Claude gives every process as a complete XML block for you to save.

## Use it

Ask in your own words, for example:

- "Create a leave request process: employees request leave, their manager approves it, HR records it."
- "Add an action that computes the total when the price or the quantity changes."
- "Validate this process and fix what is wrong."

The plugin writes and validates process files. It does not deploy them: Claude ends with the steps to upload the files to
your Netgrif Application Engine.

## Data and privacy

The same statement is published at [ai.petriflow.org](https://ai.petriflow.org/#privacy).

- **What is sent:** the plugin sends what Claude needs for your request to `ai.petriflow.org`: lookups in the Petriflow
  language data, and the process XML, action code or application files you ask it to validate or package. Do not put
  secrets into processes you validate.
- **Who runs the server:** NETGRIF, s.r.o., on servers in a data centre in Lithuania (provider Time4VPS), reached
  through an ingress.
- **What is stored:** nothing, except application packaging batches, which are temporary and deleted automatically when
  they expire.
- **Logs and telemetry** stay on the server and are kept for 30 days. Logs contain the client IP address; the content you
  send is never written to the logs.
- **Use:** the data is not given to third parties, not used for marketing and not used by Netgrif for any other purpose.

## License and support

Apache License 2.0. Source, documentation and issues:
[github.com/petriflow/petriflow.ai](https://github.com/petriflow/petriflow.ai).
