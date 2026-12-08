/** Application and process ids double as safe directory and file names inside a package. */
export const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface ProcessIdentifier {
  appId: string;
  processId: string;
}

export type ClassifiedProcessIdentifier =
  | {kind: "plain"; processId: string}
  | ({kind: "scoped"} & ProcessIdentifier);

/** An application id or a standalone process id is a safe file-name segment. */
export function isValidSegment(value: string): boolean {
  return SAFE_SEGMENT_PATTERN.test(value);
}

/** Parses an application-scoped process id of the form `appId/processId`. */
export function parseProcessIdentifier(value: string): ProcessIdentifier | null {
  const parts = value.split("/");
  if (parts.length !== 2) {
    return null;
  }

  const [appId, processId] = parts;
  if (!isValidSegment(appId) || !isValidSegment(processId)) {
    return null;
  }

  return {appId, processId};
}

/** Classifies an id as plain or application-scoped, or returns null when malformed. */
export function classifyProcessIdentifier(value: string): ClassifiedProcessIdentifier | null {
  if (value.includes("/")) {
    const parsed = parseProcessIdentifier(value);
    return parsed ? {kind: "scoped", ...parsed} : null;
  }

  return isValidSegment(value) ? {kind: "plain", processId: value} : null;
}
