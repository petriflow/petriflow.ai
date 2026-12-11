import {createHash} from "node:crypto";

/**
 * Short, stable names for batches and clients in admin responses. A batch id is a bearer capability and a client key is an
 * IP address (personal data), so neither is ever shown to an operator or logged: only the first 8 hex digits of their
 * SHA-256. shortcut: unsalted, so a reference stays the same on every instance and across restarts; a hash of an IPv4
 * address can be brute-forced, which is why the documentation treats client references as personal data.
 */
const digest = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 8);

export const batchRef = (id: string): string => digest(id);
export const clientRef = (clientKey: string): string => `c-${digest(clientKey)}`;

const BATCH_REF = /^[0-9a-f]{8}$/;
const CLIENT_REF = /^c-[0-9a-f]{8}$/;

export const isBatchRef = (value: string): boolean => BATCH_REF.test(value);
export const isClientRef = (value: string): boolean => CLIENT_REF.test(value);
