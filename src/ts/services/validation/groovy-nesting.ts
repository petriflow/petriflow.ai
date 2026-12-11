/**
 * Nesting depth pre-check for Groovy source. A 60 KB snippet of nested brackets, blocks or generics costs the Groovy
 * parser 8 to 15 seconds and then an OutOfMemoryError or StackOverflowError that kills the daemon, so such input is
 * refused here, before it is dispatched. A linear scan; it only has to be precise enough that real Petriflow code
 * (a few levels deep) is never refused.
 */
export const MAX_NESTING_DEPTH = 128;

const isWordChar = (ch: string) => /[\w$]/.test(ch);
// What follows the `<` of a type argument list: a type name, then another `<`, a `>`, `,`, `[`, `?` or a bound.
const TYPE_ARGUMENT = /(?:[A-Za-z_@][\w.$]*|\?)\s*(?:[<>,\[?]|extends\b|super\b)|>/y;

/**
 * True when brackets (`(`, `[`, `{`), GString expressions (`"${`) and generic type arguments (`Map<`) nest deeper than
 * `limit`. Strings and comments are skipped. Slashy strings are not recognised (a regex with an unbalanced bracket
 * counts one level, which is harmless), and `<` counts as a generic only straight after a word and before a type name,
 * so `a<b` comparisons do not.
 */
export function exceedsNesting(source: string, limit = MAX_NESTING_DEPTH): boolean {
  // "(", "[", "{", or "$" + string delimiter for a `${` that resumes that string when its `}` comes.
  const stack: string[] = [];
  let str: string | null = null;
  let angle = 0;
  const n = source.length;
  let i = 0;

  while (i < n) {
    const ch = source[i];
    if (str !== null) {
      if (ch === "\\") {
        i += 2;
      } else if (source.startsWith(str, i)) {
        i += str.length;
        str = null;
      } else if (ch === "$" && source[i + 1] === "{" && str[0] === "\"") {
        stack.push(`$${str}`);
        if (stack.length + angle > limit) return true;
        str = null;
        i += 2;
      } else {
        if (ch === "\n" && str.length === 1) str = null; // single-line strings do not span lines
        i++;
      }
      continue;
    }

    switch (ch) {
      case "/": {
        const next = source[i + 1];
        if (next === "/") {
          const eol = source.indexOf("\n", i);
          i = eol === -1 ? n : eol;
        } else if (next === "*") {
          const close = source.indexOf("*/", i + 2);
          i = close === -1 ? n : close + 2;
        } else {
          i++;
        }
        break;
      }
      case "\"":
      case "'":
        str = source.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
        i += str.length;
        break;
      case "(": case "[": case "{":
        if (ch !== "[") angle = 0;
        stack.push(ch);
        if (stack.length + angle > limit) return true;
        i++;
        break;
      case ")": case "]": case "}": {
        if (ch !== "]") angle = 0;
        const opened = stack.pop();
        if (opened !== undefined && opened[0] === "$") str = opened.slice(1);
        i++;
        break;
      }
      case ";":
        angle = 0;
        i++;
        break;
      case "<":
        TYPE_ARGUMENT.lastIndex = i + 1;
        if (i > 0 && isWordChar(source[i - 1]) && TYPE_ARGUMENT.test(source)) {
          angle++;
          if (stack.length + angle > limit) return true;
        }
        i++;
        break;
      case ">":
        if (angle > 0 && source[i - 1] !== "-" && source[i - 1] !== "=") angle--;
        i++;
        break;
      default:
        i++;
    }
  }
  return false;
}
