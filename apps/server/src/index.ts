import { loadConfig } from "./config.js";
import { createDeskServer } from "./http.js";
import { createLogger } from "./logger.js";

const logger = createLogger();
const config = loadConfig();
const desk = createDeskServer(config, logger);

await desk.listen();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void desk.close().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
  });
}

