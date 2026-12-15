/** A `resources/read` result with one text item (services must not import xmcp's own types). */
export interface TextResourceResult {
  contents: [{uri: string; mimeType: string; text: string}];
}

/**
 * The answer of a resource handler. xmcp turns a plain string into `{uri, text}` and drops the `mimeType` of the
 * resource's metadata, so a client reading a resource could not tell XML from JSON; handlers return this instead.
 * `uri` is the requested URI: handlers rebuild it from their parameters, which xmcp passes without decoding.
 */
export function textResource(uri: string, metadata: {mimeType: string}, text: string): TextResourceResult {
  return {contents: [{uri, mimeType: metadata.mimeType, text}]};
}
