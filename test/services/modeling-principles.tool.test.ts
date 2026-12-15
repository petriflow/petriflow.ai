import {expect, test} from "vitest";
import getModelingPrinciples, {metadata as toolMetadata} from "../../src/ts/tools/get_modeling_principles.tool";
import readModelingPrinciples, {metadata as resourceMetadata} from "../../src/ts/resources/(petriflow)/modeling-principles";

test("the tool returns the modeling principles as Markdown", async () => {
  expect(toolMetadata.name).toBe("get_modeling_principles");
  expect((await getModelingPrinciples()).startsWith("# Petriflow modeling principles")).toBe(true);
});

test("the resource returns the same text as the tool", async () => {
  expect(resourceMetadata).toMatchObject({name: "modeling-principles", mimeType: "text/markdown"});
  expect(readModelingPrinciples()).toEqual({contents: [{
    uri: "petriflow://modeling-principles", mimeType: "text/markdown", text: await getModelingPrinciples(),
  }]});
});
