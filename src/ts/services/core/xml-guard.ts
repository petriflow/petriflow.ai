import {parseXml} from "libxmljs5";

/**
 * Cheap checks run on untrusted XML before libxml2 sees it. libxml2 parses a start tag with N attributes in O(N^2)
 * (measured with libxmljs5: 12.8k attributes 1 s, 100k attributes 30 s), and libxmljs5 parses synchronously on the
 * event loop, so one request of under 1 MiB would freeze the server. Everything else measured (namespaces, entity
 * references, long names or values, many elements) stays linear within 1 MiB.
 */

/** Explicit parse options for every untrusted document: no entity substitution, no DTD loading, no network. */
export const PARSE_XML_OPTIONS = {noent: false, dtdload: false, nonet: true} as const;

/** Petriflow elements carry a handful of attributes; 256 leaves room for namespace declarations. */
export const MAX_ATTRIBUTES_PER_ELEMENT = 256;

export interface XmlGuardLimits {
  maxAttributesPerElement?: number;
}

/** The input is refused before parsing. `message` never echoes the input, so it is safe to show to the client. */
export class XmlGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XmlGuardError";
  }
}

export function isXmlGuardError(err: unknown): err is XmlGuardError {
  return err instanceof Error && err.name === "XmlGuardError";
}

// Encodings whose bytes keep `<`, quotes and `>` as themselves, so the scan sees what libxml2 will see.
const SCANNABLE_ENCODING = /^(utf-?8|us-ascii|ascii|latin1|iso-8859-\d{1,2}|windows-125\d)$/i;
const ENCODING_DECLARATION = /^﻿?\s*<\?xml[^>]{0,200}?\bencoding\s*=\s*["']([^"']+)["']/;

const isSpace = (code: number) => code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;

function toScannable(xml: string | Buffer): string {
  let text: string;
  if (typeof xml === "string") {
    text = xml;
  } else {
    // UTF-16/32 (a BOM, or NUL bytes up front) hides every `<` from a byte scan.
    const head = xml.subarray(0, 4);
    if (head.includes(0) || (head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff)) {
      throw new XmlGuardError("UTF-16 and UTF-32 encoded XML is not supported; use UTF-8");
    }
    text = xml.toString("latin1");
  }
  const encoding = ENCODING_DECLARATION.exec(text.slice(0, 300))?.[1];
  if (encoding !== undefined && !SCANNABLE_ENCODING.test(encoding)) {
    throw new XmlGuardError(`The XML encoding "${encoding.slice(0, 40)}" is not supported; use UTF-8`);
  }
  return text;
}

/** Index just past `terminator`, or the end of the text when it never comes (libxml2 reports that itself). */
function after(text: string, terminator: string, from: number): number {
  const at = text.indexOf(terminator, from);
  return at === -1 ? text.length : at + terminator.length;
}

/**
 * One forward pass over `<...>` constructs: comments, CDATA and processing instructions are skipped whole, a start tag
 * is walked attribute by attribute with quoted values skipped whole. Every step moves forward, so the cost is linear.
 * Throws {@link XmlGuardError} for a DOCTYPE or a start tag with too many attributes (namespace declarations included).
 */
export function assertSafeXml(xml: string | Buffer, limits: XmlGuardLimits = {}): void {
  const max = limits.maxAttributesPerElement ?? MAX_ATTRIBUTES_PER_ELEMENT;
  const text = toScannable(xml);
  const end = text.length;
  const tooMany = (at: number) => {
    let line = 1;
    for (let k = text.indexOf("\n"); k !== -1 && k < at; k = text.indexOf("\n", k + 1)) line++;
    return new XmlGuardError(`An element near line ${line} has more than ${max} attributes; the limit is ${max} per element`);
  };

  let i = 0;
  while ((i = text.indexOf("<", i)) !== -1) {
    const next = text.charCodeAt(i + 1);
    if (next === 0x21) { // <!
      if (text.startsWith("<!--", i)) i = after(text, "-->", i + 4);
      else if (text.startsWith("<![CDATA[", i)) i = after(text, "]]>", i + 9);
      else if (text.startsWith("<!DOCTYPE", i)) throw new XmlGuardError("DOCTYPE declarations are not allowed in Petriflow XML");
      else i += 2;
    } else if (next === 0x3f) { // <?
      i = after(text, "?>", i + 2);
    } else if (next === 0x2f) { // </
      i += 2;
    } else {
      // Start tag: skip the element name, then count attribute names; quoted values (which may hold `>`) are skipped.
      const tagStart = i;
      let count = 0;
      let j = i + 1;
      while (j < end) {
        const code = text.charCodeAt(j);
        if (code === 0x3e) { j++; break; } // >
        if (isSpace(code) || code === 0x2f || code === 0x3d) { j++; continue; } // whitespace, "/", "="
        if (code === 0x22 || code === 0x27) { // a quoted value
          j = after(text, text[j], j + 1);
          continue;
        }
        const nameStart = j;
        while (j < end) {
          const c = text.charCodeAt(j);
          if (isSpace(c) || c === 0x2f || c === 0x3d || c === 0x3e || c === 0x22 || c === 0x27) break;
          j++;
        }
        // The first name is the element's own.
        if (nameStart !== tagStart + 1 && ++count > max) throw tooMany(tagStart);
      }
      i = j;
    }
  }
}

/** Guards, then parses with {@link PARSE_XML_OPTIONS}. Throws {@link XmlGuardError} or libxml2's own parse error. */
export function parseXmlSafely(xml: string | Buffer): ReturnType<typeof parseXml> {
  assertSafeXml(xml);
  return parseXml(typeof xml === "string" ? xml : xml.toString("utf8"), PARSE_XML_OPTIONS);
}
