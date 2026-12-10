import {Writable} from "node:stream";

/** A pino destination that keeps every line, for asserting on what a request logged. */
export class LogCapture extends Writable {
  readonly raw: string[] = [];

  override _write(chunk: Buffer, _encoding: string, done: () => void): void {
    for (const line of chunk.toString("utf8").split("\n")) if (line) this.raw.push(line);
    done();
  }

  get lines(): Array<Record<string, any>> {
    return this.raw.map((line) => JSON.parse(line));
  }

  events(event: string): Array<Record<string, any>> {
    return this.lines.filter((line) => line.event === event);
  }

  clear(): void {
    this.raw.length = 0;
  }
}
