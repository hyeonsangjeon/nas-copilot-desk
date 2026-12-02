import { redactJsonForClient } from "@nas-copilot-desk/core";

export interface Logger {
  info(record: Record<string, unknown>): void;
  warn(record: Record<string, unknown>): void;
  error(record: Record<string, unknown>): void;
}

export function createLogger(name = "desk-server"): Logger {
  function write(level: string, record: Record<string, unknown>): void {
    const safe = redactJsonForClient({ name, level, time: new Date().toISOString(), ...record });
    console.log(JSON.stringify(safe));
  }
  return {
    info: (record) => write("info", record),
    warn: (record) => write("warn", record),
    error: (record) => write("error", record),
  };
}

