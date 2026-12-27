// Sandbox entrypoint for predicted-perps-week-01 (Node 22, no dependencies).
// The live bot runs on the entrant's own machine (bot.mjs); inside the
// network-isolated grading sandbox this program only copies PREDICTED.json
// from the repository root (/bot) to /output/PREDICTED.json, byte for byte.

import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const botDir = process.env.MAKEFUN_BOT_DIR ?? "/bot";
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

mkdirSync(outputDir, { recursive: true });
copyFileSync(join(botDir, "PREDICTED.json"), join(outputDir, "PREDICTED.json"));
console.log("PREDICTED.json copied to /output");
