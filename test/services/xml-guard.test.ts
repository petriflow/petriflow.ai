import {describe, expect, test} from "vitest";
import {
  assertSafeXml, MAX_ATTRIBUTES_PER_ELEMENT, parseXmlSafely, PARSE_XML_OPTIONS, XmlGuardError,
} from "../../src/ts/services/core/xml-guard";

const attrs = (n: number, prefix = "a") => Array.from({length: n}, (_, i) => `${prefix}${i}=''`).join(" ");
const guardError = (xml: string | Buffer, limits?: Parameters<typeof assertSafeXml>[1]) => {
  try {
    assertSafeXml(xml, limits);
  } catch (err) {
    return err as Error;
  }
  return undefined;
};

describe("assertSafeXml", () => {
  test("exports the explicit shared parse options", () => {
    expect(PARSE_XML_OPTIONS).toEqual({noent: false, dtdload: false, nonet: true});
  });

  test("accepts a normal document and the exact attribute limit, rejects one more", () => {
    expect(guardError(`<document a='1'><x b="2"/><!-- c --></document>`)).toBeUndefined();
    expect(guardError(`<d ${attrs(MAX_ATTRIBUTES_PER_ELEMENT)}/>`)).toBeUndefined();
    const error = guardError(`<d ${attrs(MAX_ATTRIBUTES_PER_ELEMENT + 1)}/>`);
    expect(error).toBeInstanceOf(XmlGuardError);
    expect(error!.name).toBe("XmlGuardError");
    expect(error!.message).toContain(String(MAX_ATTRIBUTES_PER_ELEMENT));
    expect(error!.message).not.toContain("a0"); // names nothing from the input
  });

  test("honours a custom limit", () => {
    expect(guardError("<d a='1' b='2' c='3'/>", {maxAttributesPerElement: 2})).toBeInstanceOf(XmlGuardError);
    expect(guardError("<d a='1' b='2'/>", {maxAttributesPerElement: 2})).toBeUndefined();
  });

  test("counts namespace declarations and prefixed attributes", () => {
    expect(guardError(`<d ${attrs(MAX_ATTRIBUTES_PER_ELEMENT + 1, "xmlns:p")}/>`)).toBeInstanceOf(XmlGuardError);
    expect(guardError(`<d xmlns:p='u' ${attrs(MAX_ATTRIBUTES_PER_ELEMENT, "p:a")}/>`)).toBeInstanceOf(XmlGuardError);
  });

  test("counts per element, in any element, not across the document", () => {
    const element = `<e ${attrs(200)}/>`;
    expect(guardError(`<d>${element.repeat(50)}</d>`)).toBeUndefined();
    expect(guardError(`<d><e/><e/><x>${`<f ${attrs(MAX_ATTRIBUTES_PER_ELEMENT + 1)}>`}</f></x></d>`)).toBeInstanceOf(XmlGuardError);
  });

  test("is not fooled by markup-like text in comments, CDATA, processing instructions and attribute values", () => {
    const decoy = `<d ${attrs(MAX_ATTRIBUTES_PER_ELEMENT + 1)}>`;
    expect(guardError(`<d><!-- ${decoy} --><![CDATA[ ${decoy} ]]><?pi ${decoy} ?></d>`)).toBeUndefined();
    expect(guardError(`<d a=">" b="${decoy.replace(/</g, "&lt;")}" c='/>'></d>`)).toBeUndefined();
    // ... and the real attributes after such decoys are still counted.
    expect(guardError(`<!-- > --><?pi > ?><d a='>' ${attrs(MAX_ATTRIBUTES_PER_ELEMENT + 1)}/>`)).toBeInstanceOf(XmlGuardError);
  });

  test("rejects DOCTYPE declarations (no Petriflow document has one; ATTLIST defaults are quadratic in libxml2)", () => {
    expect(guardError(`<?xml version="1.0"?><!DOCTYPE d [<!ENTITY x SYSTEM "file:///etc/passwd">]><d>&x;</d>`)).toBeInstanceOf(XmlGuardError);
    expect(guardError(`<!DOCTYPE d [<!ATTLIST d ${Array.from({length: 40_000}, (_, i) => `a${i} CDATA "v"`).join(" ")}>]><d/>`)).toBeInstanceOf(XmlGuardError);
  });

  test("scans a Buffer, and refuses encodings its scan cannot read", () => {
    expect(guardError(Buffer.from(`<d ${attrs(MAX_ATTRIBUTES_PER_ELEMENT + 1)}/>`))).toBeInstanceOf(XmlGuardError);
    expect(guardError(Buffer.from("<d a='1'/>"))).toBeUndefined();
    expect(guardError(Buffer.from("<d a='1'/>", "utf16le"))).toBeInstanceOf(XmlGuardError);
    expect(guardError(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("<d/>")]))).toBeInstanceOf(XmlGuardError);
    expect(guardError(`<?xml version="1.0" encoding="IBM037"?><d/>`)).toBeInstanceOf(XmlGuardError);
    expect(guardError(`<?xml version="1.0" encoding="UTF-16"?><d/>`)).toBeInstanceOf(XmlGuardError);
    expect(guardError(`<?xml version='1.0' encoding='utf-8'?><d/>`)).toBeUndefined();
    expect(guardError(`<?xml version="1.0" encoding="ISO-8859-2"?><d/>`)).toBeUndefined();
  });

  test("the R1 reproduction (100k distinct attributes, 30 s in libxml2) is refused in milliseconds", () => {
    const xml = `<document ${attrs(100_000)}/>`;
    expect(xml.length).toBeGreaterThan(800_000);
    const started = Date.now();
    expect(guardError(xml)).toBeInstanceOf(XmlGuardError);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("stays linear on hostile shapes within 1 MiB", () => {
    const shapes: Array<[string, string]> = [
      ["unterminated comment", "<d>" + "<!--".repeat(250_000)],
      ["unterminated quote", `<d a="${"b".repeat(1_000_000)}`],
      ["many lone <", "<".repeat(1_000_000)],
      ["many <! and <?", "<!<?".repeat(250_000)],
      ["many tiny tags", "<d>" + "<e a='1'/>".repeat(100_000) + "</d>"],
      ["quotes everywhere", "<d " + "'\"=/".repeat(250_000)],
      ["long name", `<${"a".repeat(1_000_000)}/>`],
    ];
    for (const [name, xml] of shapes) {
      const started = Date.now();
      guardError(xml);
      expect(Date.now() - started, name).toBeLessThan(2000);
    }
  });
});

describe("parseXmlSafely", () => {
  test("guards, then parses with the shared options", () => {
    expect(parseXmlSafely("<d a='1'><e/></d>").root()!.name()).toBe("d");
    expect(() => parseXmlSafely(`<d ${attrs(MAX_ATTRIBUTES_PER_ELEMENT + 1)}/>`)).toThrow(XmlGuardError);
    expect(() => parseXmlSafely("<d>")).toThrow();
  });
});
