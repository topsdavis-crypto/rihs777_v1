#!/usr/bin/env node
/**
 * CLI entry point for the refactored coding agent.
 * Uses main.ts with AgentSession and new mode modules.
 *
 * Test with: npx tsx src/cli-new.ts [args...]
 */
process.title = "pi";
const suppressProcessWarning = (() => {}) as typeof process.emitWarning;
process.emitWarning = suppressProcessWarning;

import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";
import { main } from "./main.js";

function configureHttpProxyDispatcher(): void {
	setGlobalDispatcher(new EnvHttpProxyAgent());
}

function runCli(): void {
	void main(process.argv.slice(2));
}

configureHttpProxyDispatcher();
runCli();
