#!/usr/bin/env node
/**
 * Entry point for the container HEALTHCHECK: exit code 0 when healthy, 1 otherwise.
 * All logic lives in `healthcheck.ts`; this file only binds it to the process.
 */
import { httpProbe, runHealthcheck } from "./healthcheck.js";

const result = await runHealthcheck(process.env, httpProbe);
process.stdout.write(`${result.detail}\n`);
process.exitCode = result.healthy ? 0 : 1;
