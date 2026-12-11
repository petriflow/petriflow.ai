/** Lets other requests run: a turn of the event loop. Used between the heavy synchronous steps of a long job. */
export const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
