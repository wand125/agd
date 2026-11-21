import { appendFileSync, closeSync, constants, fchmodSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

export type AuditEvent = {
  event: string;
  client?: string;
  ip?: string;
  method?: string;
  route?: string;
  tool?: string;
  session?: string;
  text?: string;
  result?: string | number;
  before?: unknown;
  after?: unknown;
};
export type Audit = (event: AuditEvent) => void;

// Only explicitly selected fields reach this sink: never pass HTTP headers,
// OAuth bodies, authorization codes, passphrases or token responses here.
export function createAudit(path: string): Audit {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return event => {
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      fchmodSync(fd, 0o600);
      appendFileSync(fd, JSON.stringify({ at: new Date().toISOString(), ...event,
        ...(event.text === undefined ? {} : { text: event.text.slice(0, 200) }) }) + "\n");
    } finally { closeSync(fd); }
  };
}
