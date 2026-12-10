import type {FastifyInstance, FastifyListenOptions} from "fastify";

/**
 * `app.listen` that does not log Fastify's unstructured "Server listening at <address>" line, once per interface (it
 * carries no `event`, which breaks the log taxonomy); index.ts logs the one structured `app.start` line instead.
 * Fastify writes it through `app.log.info`, so the logger is swapped for one without `info` for the duration of the call.
 */
export async function listenQuietly(app: FastifyInstance, options: FastifyListenOptions): Promise<string> {
  const original = app.log;
  app.log = Object.create(original, {info: {value: () => {}}});
  try {
    return await app.listen(options);
  } finally {
    app.log = original;
  }
}
