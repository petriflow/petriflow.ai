import {expect, test} from "vitest";
import {textResource} from "../../src/ts/services/mcp/resource-content";

test("a text resource carries the uri, the metadata mimeType and the text", () => {
  expect(textResource("petriflow://versions/latest/schema", {mimeType: "application/xml"}, "<xs:schema/>")).toEqual({
    contents: [{uri: "petriflow://versions/latest/schema", mimeType: "application/xml", text: "<xs:schema/>"}],
  });
});
