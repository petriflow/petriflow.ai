# Resources

The language data that the [tools](using/tools.md) return is also available as MCP resources. Clients can attach them to a
conversation or read them directly. URIs use the `petriflow://` scheme and mirror the layout of a Petriflow release.

## Endpoints

| URI | MIME type | Content |
|---|---|---|
| `petriflow://versions` | `application/json` | Release list with dates and the `latest` flag |
| `petriflow://versions/{version}/schema` | `application/xml` | Complete XSD schema |
| `petriflow://versions/{version}/overview` | `text/markdown` | Language overview |
| `petriflow://versions/{version}/elements` | `application/json` | Element names and descriptions |
| `petriflow://versions/{version}/elements/{element}` | `application/xml` | One element's XSD |
| `petriflow://versions/{version}/actions` | `application/json` | Action functions |
| `petriflow://versions/{version}/actions/{action}` | `application/json` | One action definition |
| `petriflow://versions/{version}/components` | `application/json` | Field components |
| `petriflow://versions/{version}/components/{component}` | `application/json` | One component definition |
| `petriflow://versions/{version}/examples` | `application/json` | Example processes |
| `petriflow://versions/{version}/examples/{app}/{example}` | `application/xml` | One example process |
| `petriflow://modeling-principles` | `text/markdown` | Principles for designing processes and applications |

`petriflow://modeling-principles` does not depend on the Petriflow version, so it has no `{version}` placeholder. It is
the same text as the `get_modeling_principles` tool and the reference file of the `create-process`
[skill](using/skills.md).

Structured payloads are JSON text rather than binary blobs, so a client can render or diff them. XSD and XML resources
are returned as text with the matching MIME type.

## Version placeholders

Every `{version}` placeholder accepts a concrete SemVer or `latest`. Your client can suggest versions from the active
catalog: the synchronized catalog in `REMOTE` mode, the single bundled version in `LOCAL` mode. These suggestions come
from the server's own catalog and never trigger a GitHub request.

## Resources or tools?

Both return the same data, so choose by how your client works:

- **Tools** are chosen by the model and return structured content the client can validate against a schema. They suit
  tool-using agents best.
- **Resources** are attached or browsed by the user and returned as text. They suit reading a schema into context,
  comparing two releases, or keeping a reference open while modelling.

Reading a resource for a version whose files are missing fails the same way the equivalent tool does; see
[Troubleshooting](using/troubleshooting.md).
