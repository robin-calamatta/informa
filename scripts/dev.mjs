#!/usr/bin/env node
// Runs the app on this computer at http://localhost:8788, using your real Supabase project.
// Without setup it opens straight into demo mode (sample data, nothing saved).
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const configured = /supabaseUrl:\s*"https:/.test(readFileSync(join(ROOT, "public/config.js"), "utf8")) || /"supabaseUrl": "https:/.test(readFileSync(join(ROOT, "public/config.js"), "utf8"));
console.log(`\n  Informa is running at \x1b[1mhttp://localhost:8788${configured ? "" : "/?demo"}\x1b[0m${configured ? "" : "  (demo mode: run `npm run setup` to connect a database)"}`);
console.log("  Other devices on your Wi-Fi can use this computer's IP address instead of localhost.\n  Press Ctrl+C to stop.\n");
spawn("npx", ["--yes", "wrangler", "pages", "dev", "public", "--port", "8788", "--ip", "0.0.0.0"], { cwd: ROOT, stdio: "inherit", shell: process.platform === "win32" })
  .on("close", (code) => process.exit(code ?? 0));
