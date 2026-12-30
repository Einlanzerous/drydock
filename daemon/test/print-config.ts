// Prints what config.ts made of this process's environment, for config.test.ts.
import { CONFIG, CONFIG_ERRORS } from "../src/config.js";

process.stdout.write(JSON.stringify({ CONFIG, CONFIG_ERRORS }));
