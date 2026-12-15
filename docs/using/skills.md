# Skills

Besides tools and resources, the server offers **skills**: step-by-step playbooks that tell an AI agent how to design,
write and check Petriflow processes with this server's tools. A skill is a `SKILL.md` file, optionally with reference
files, served through the MCP Skills extension (`io.modelcontextprotocol/skills`).

The skills need nothing but this server and, ideally, a workspace for the process files. They do not deploy processes or
run them on a Netgrif Application Engine; they end with instructions for the user to do that.

The same skills are also delivered by the [Claude plugin](getting-started/connect-a-client.md#claude-plugin), together
with a connection to the public server.

## Without a workspace

In a client that cannot read or write files, such as a plain chat, every skill keeps its method and works on XML in the
conversation: processes and application READMEs are given as complete blocks headed with the path to save them under,
existing processes are pasted by the user, and the XML is validated exactly as it is handed over. The git-based check for
files edited elsewhere is skipped.

## The skills

| Skill | Use it to |
|---|---|
| `create-process` | Turn a business requirement into one or more Petriflow processes: analyse it, decide the architecture with the user, write and validate the XML, keep an application README |
| `create-action` | Write and validate the Groovy code of one action inside a process, using the Action API |
| `verify-process` | Validate a process with `validate_process` and fix what it reports |

`create-process` works with these conventions, which the other two follow:

- An application is a folder `processes/<app_name>/` with process XMLs and a `README.md` (process table, global roles,
  process map, channels, dependencies, dependency order).
- A process id is `<app_name>/<process_name>`, both snake_case, unique across the whole engine deployment, in the file
  `processes/<app_name>/<process_name>.xml`. `validate_process` is called with `appId` set to `<app_name>`.
- No XML is written before the user approved the architecture, and every process change is validated.

## How a client reads them

| Request or URI | Returns |
|---|---|
| `skills/list` | Every skill with the URI of its `SKILL.md` and its frontmatter (`name`, `description`, `compatibility`, `metadata.version`) |
| `skills/get` | One skill with all its files |
| `skill://create-process/SKILL.md` | The skill itself, as an MCP resource (`text/markdown`) |
| `skill://create-process/references/modeling-principles.md` | A reference file of the skill |

The skill files are also listed by `resources/list`, so a client that knows resources but not skills can still read them.

## Clients without skills support

A client that does not support skills can use the same knowledge through tools: `get_overview` for the language and
`get_modeling_principles` (or the resource `petriflow://modeling-principles`) for the design principles that
`create-process` relies on.
