/**
 * Main entry point for the coding agent CLI.
 *
 * This file handles CLI argument parsing and translates them into
 * createAgentSession() options. The SDK does the heavy lifting.
 */

import { resolve } from "node:path";
import { type ImageContent, modelsAreEqual, supportsXhigh } from "@mariozechner/pi-ai";
import chalk from "chalk";
import { createInterface } from "readline";
import { type Args, parseArgs, printHelp } from "./cli/args.js";
import { selectConfig } from "./cli/config-selector.js";
import { processFileArguments } from "./cli/file-processor.js";
import { buildInitialMessage } from "./cli/initial-message.js";
import { listModels } from "./cli/list-models.js";
import { selectSession } from "./cli/session-picker.js";
import { APP_NAME, getAgentDir, getModelsPath, VERSION } from "./config.js";
import {
	type AgentSessionRuntimeBootstrap,
	AgentSessionRuntimeHost,
	createAgentSessionRuntime,
} from "./core/agent-session-runtime.js";
import { AuthStorage } from "./core/auth-storage.js";
import { exportFromFile } from "./core/export-html/index.js";
import type { LoadExtensionsResult } from "./core/extensions/index.js";
import { migrateKeybindingsConfigFile } from "./core/keybindings.js";
import { ModelRegistry } from "./core/model-registry.js";
import { resolveCliModel, resolveModelScope, type ScopedModel } from "./core/model-resolver.js";
import { restoreStdout, takeOverStdout } from "./core/output-guard.js";
import { DefaultPackageManager } from "./core/package-manager.js";
import { DefaultResourceLoader } from "./core/resource-loader.js";
import type { CreateAgentSessionOptions } from "./core/sdk.js";
import { SessionManager } from "./core/session-manager.js";
import { SettingsManager } from "./core/settings-manager.js";
import { printTimings, resetTimings, time } from "./core/timings.js";
import { allTools } from "./core/tools/index.js";
import { runMigrations, showDeprecationWarnings } from "./migrations.js";
import { InteractiveMode, runPrintMode, runRpcMode } from "./modes/index.js";
import { initTheme, stopThemeWatcher } from "./modes/interactive/theme/theme.js";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";

/**
 * Read all content from piped stdin.
 * Returns undefined if stdin is a TTY (interactive terminal).
 */
async function readPipedStdin(): Promise<string | undefined> {
	// If stdin is a TTY, we're running interactively - don't read stdin
	if (process.stdin.isTTY) {
		return undefined;
	}

	return new Promise((resolve) => {
		let data = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			data += chunk;
		});
		process.stdin.on("end", () => {
			resolve(data.trim() || undefined);
		});
		process.stdin.resume();
	});
}

function reportSettingsErrors(settingsManager: SettingsManager, context: string): void {
	const errors = settingsManager.drainErrors();
	for (const { scope, error } of errors) {
		console.error(chalk.yellow(`Warning (${context}, ${scope} settings): ${error.message}`));
		if (error.stack) {
			console.error(chalk.dim(error.stack));
		}
	}
}

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) return false;
	const normalized = value.toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes";
}

function setOfflineEnvFlags(): void {
	process.env.PI_OFFLINE = "1";
	process.env.PI_SKIP_VERSION_CHECK = "1";
}

type PackageCommand = "install" | "remove" | "update" | "list";

interface PackageCommandOptions {
	command: PackageCommand;
	source?: string;
	local: boolean;
	help: boolean;
	invalidOption?: string;
}

function getPackageCommandUsage(command: PackageCommand): string {
	switch (command) {
		case "install":
			return `${APP_NAME} install <source> [-l]`;
		case "remove":
			return `${APP_NAME} remove <source> [-l]`;
		case "update":
			return `${APP_NAME} update [source]`;
		case "list":
			return `${APP_NAME} list`;
	}
}

function printPackageCommandHelp(command: PackageCommand): void {
	switch (command) {
		case "install":
			console.log(`${chalk.bold("Usage:")}
  ${getPackageCommandUsage("install")}

Install a package and add it to settings.

Options:
  -l, --local    Install project-locally (.pi/settings.json)

Examples:
  ${APP_NAME} install npm:@foo/bar
  ${APP_NAME} install git:github.com/user/repo
  ${APP_NAME} install git:git@github.com:user/repo
  ${APP_NAME} install https://github.com/user/repo
  ${APP_NAME} install ssh://git@github.com/user/repo
  ${APP_NAME} install ./local/path
`);
			return;

		case "remove":
			console.log(`${chalk.bold("Usage:")}
  ${getPackageCommandUsage("remove")}

Remove a package and its source from settings.
Alias: ${APP_NAME} uninstall <source> [-l]

Options:
  -l, --local    Remove from project settings (.pi/settings.json)

Examples:
  ${APP_NAME} remove npm:@foo/bar
  ${APP_NAME} uninstall npm:@foo/bar
`);
			return;

		case "update":
			console.log(`${chalk.bold("Usage:")}
  ${getPackageCommandUsage("update")}

Update installed packages.
If <source> is provided, only that package is updated.
`);
			return;

		case "list":
			console.log(`${chalk.bold("Usage:")}
  ${getPackageCommandUsage("list")}

List installed packages from user and project settings.
`);
			return;
	}
}

function parsePackageCommand(args: string[]): PackageCommandOptions | undefined {
	const [rawCommand, ...rest] = args;
	let command: PackageCommand | undefined;
	if (rawCommand === "uninstall") {
		command = "remove";
	} else if (rawCommand === "install" || rawCommand === "remove" || rawCommand === "update" || rawCommand === "list") {
		command = rawCommand;
	}
	if (!command) {
		return undefined;
	}

	let local = false;
	let help = false;
	let invalidOption: string | undefined;
	let source: string | undefined;

	for (const arg of rest) {
		if (arg === "-h" || arg === "--help") {
			help = true;
			continue;
		}

		if (arg === "-l" || arg === "--local") {
			if (command === "install" || command === "remove") {
				local = true;
			} else {
				invalidOption = invalidOption ?? arg;
			}
			continue;
		}

		if (arg.startsWith("-")) {
			invalidOption = invalidOption ?? arg;
			continue;
		}

		if (!source) {
			source = arg;
		}
	}

	return { command, source, local, help, invalidOption };
}

async function handlePackageCommand(args: string[]): Promise<boolean> {
	const options = parsePackageCommand(args);
	if (!options) {
		return false;
	}

	if (options.help) {
		printPackageCommandHelp(options.command);
		return true;
	}

	if (options.invalidOption) {
		console.error(chalk.red(`Unknown option ${options.invalidOption} for "${options.command}".`));
		console.error(chalk.dim(`Use "${APP_NAME} --help" or "${getPackageCommandUsage(options.command)}".`));
		process.exitCode = 1;
		return true;
	}

	const source = options.source;
	if ((options.command === "install" || options.command === "remove") && !source) {
		console.error(chalk.red(`Missing ${options.command} source.`));
		console.error(chalk.dim(`Usage: ${getPackageCommandUsage(options.command)}`));
		process.exitCode = 1;
		return true;
	}

	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.create(cwd, agentDir);
	reportSettingsErrors(settingsManager, "package command");
	const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });

	packageManager.setProgressCallback((event) => {
		if (event.type === "start") {
			process.stdout.write(chalk.dim(`${event.message}\n`));
		}
	});

	try {
		switch (options.command) {
			case "install":
				await packageManager.install(source!, { local: options.local });
				packageManager.addSourceToSettings(source!, { local: options.local });
				console.log(chalk.green(`Installed ${source}`));
				return true;

			case "remove": {
				await packageManager.remove(source!, { local: options.local });
				const removed = packageManager.removeSourceFromSettings(source!, { local: options.local });
				if (!removed) {
					console.error(chalk.red(`No matching package found for ${source}`));
					process.exitCode = 1;
					return true;
				}
				console.log(chalk.green(`Removed ${source}`));
				return true;
			}

			case "list": {
				const globalSettings = settingsManager.getGlobalSettings();
				const projectSettings = settingsManager.getProjectSettings();
				const globalPackages = globalSettings.packages ?? [];
				const projectPackages = projectSettings.packages ?? [];

				if (globalPackages.length === 0 && projectPackages.length === 0) {
					console.log(chalk.dim("No packages installed."));
					return true;
				}

				const formatPackage = (pkg: (typeof globalPackages)[number], scope: "user" | "project") => {
					const source = typeof pkg === "string" ? pkg : pkg.source;
					const filtered = typeof pkg === "object";
					const display = filtered ? `${source} (filtered)` : source;
					console.log(`  ${display}`);
					const path = packageManager.getInstalledPath(source, scope);
					if (path) {
						console.log(chalk.dim(`    ${path}`));
					}
				};

				if (globalPackages.length > 0) {
					console.log(chalk.bold("User packages:"));
					for (const pkg of globalPackages) {
						formatPackage(pkg, "user");
					}
				}

				if (projectPackages.length > 0) {
					if (globalPackages.length > 0) console.log();
					console.log(chalk.bold("Project packages:"));
					for (const pkg of projectPackages) {
						formatPackage(pkg, "project");
					}
				}

				return true;
			}

			case "update":
				await packageManager.update(source);
				if (source) {
					console.log(chalk.green(`Updated ${source}`));
				} else {
					console.log(chalk.green("Updated packages"));
				}
				return true;
		}
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : "Unknown package command error";
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = 1;
		return true;
	}
}

async function prepareInitialMessage(
	parsed: Args,
	autoResizeImages: boolean,
	stdinContent?: string,
): Promise<{
	initialMessage?: string;
	initialImages?: ImageContent[];
}> {
	if (parsed.fileArgs.length === 0) {
		return buildInitialMessage({ parsed, stdinContent });
	}

	const { text, images } = await processFileArguments(parsed.fileArgs, { autoResizeImages });
	return buildInitialMessage({
		parsed,
		fileText: text,
		fileImages: images,
		stdinContent,
	});
}

/** Result from resolving a session argument */
type ResolvedSession =
	| { type: "path"; path: string } // Direct file path
	| { type: "local"; path: string } // Found in current project
	| { type: "global"; path: string; cwd: string } // Found in different project
	| { type: "not_found"; arg: string }; // Not found anywhere

/**
 * Resolve a session argument to a file path.
 * If it looks like a path, use as-is. Otherwise try to match as session ID prefix.
 */
async function resolveSessionPath(sessionArg: string, cwd: string, sessionDir?: string): Promise<ResolvedSession> {
	// If it looks like a file path, use as-is
	if (sessionArg.includes("/") || sessionArg.includes("\\") || sessionArg.endsWith(".jsonl")) {
		return { type: "path", path: sessionArg };
	}

	// Try to match as session ID in current project first
	const localSessions = await SessionManager.list(cwd, sessionDir);
	const localMatches = localSessions.filter((s) => s.id.startsWith(sessionArg));

	if (localMatches.length >= 1) {
		return { type: "local", path: localMatches[0].path };
	}

	// Try global search across all projects
	const allSessions = await SessionManager.listAll();
	const globalMatches = allSessions.filter((s) => s.id.startsWith(sessionArg));

	if (globalMatches.length >= 1) {
		const match = globalMatches[0];
		return { type: "global", path: match.path, cwd: match.cwd };
	}

	// Not found anywhere
	return { type: "not_found", arg: sessionArg };
}

/** Prompt user for yes/no confirmation */
async function promptConfirm(message: string): Promise<boolean> {
	return new Promise((resolve) => {
		const rl = createInterface({
			input: process.stdin,
			output: process.stdout,
		});
		rl.question(`${message} [y/N] `, (answer) => {
			rl.close();
			resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
		});
	});
}

/** Helper to call CLI-only session_directory handlers before the initial session manager is created */
async function callSessionDirectoryHook(extensions: LoadExtensionsResult, cwd: string): Promise<string | undefined> {
	let customSessionDir: string | undefined;

	for (const ext of extensions.extensions) {
		const handlers = ext.handlers.get("session_directory");
		if (!handlers || handlers.length === 0) continue;

		for (const handler of handlers) {
			try {
				const event = { type: "session_directory" as const, cwd };
				const result = (await handler(event)) as { sessionDir?: string } | undefined;

				if (result?.sessionDir) {
					customSessionDir = result.sessionDir;
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				console.error(chalk.red(`Extension "${ext.path}" session_directory handler failed: ${message}`));
			}
		}
	}

	return customSessionDir;
}

function validateForkFlags(parsed: Args): void {
	if (!parsed.fork) return;

	const conflictingFlags = [
		parsed.session ? "--session" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
		parsed.noSession ? "--no-session" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --fork cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}
}

function forkSessionOrExit(sourcePath: string, cwd: string, sessionDir?: string): SessionManager {
	try {
		return SessionManager.forkFrom(sourcePath, cwd, sessionDir);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

async function createSessionManager(
	parsed: Args,
	cwd: string,
	extensions: LoadExtensionsResult,
	settingsManager: SettingsManager,
): Promise<SessionManager | undefined> {
	if (parsed.noSession) {
		return SessionManager.inMemory();
	}

	// Priority: CLI flag > settings.json > extension hook
	const effectiveSessionDir =
		parsed.sessionDir ?? settingsManager.getSessionDir() ?? (await callSessionDirectoryHook(extensions, cwd));

	if (parsed.fork) {
		const resolved = await resolveSessionPath(parsed.fork, cwd, effectiveSessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
			case "global":
				return forkSessionOrExit(resolved.path, cwd, effectiveSessionDir);

			case "not_found":
				console.error(chalk.red(`No session found matching '${resolved.arg}'`));
				process.exit(1);
		}
	}

	if (parsed.session) {
		const resolved = await resolveSessionPath(parsed.session, cwd, effectiveSessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
				return SessionManager.open(resolved.path, effectiveSessionDir);

			case "global": {
				// Session found in different project - ask user if they want to fork
				console.log(chalk.yellow(`Session found in different project: ${resolved.cwd}`));
				const shouldFork = await promptConfirm("Fork this session into current directory?");
				if (!shouldFork) {
					console.log(chalk.dim("Aborted."));
					process.exit(0);
				}
				return forkSessionOrExit(resolved.path, cwd, effectiveSessionDir);
			}

			case "not_found":
				console.error(chalk.red(`No session found matching '${resolved.arg}'`));
				process.exit(1);
		}
	}
	if (parsed.continue) {
		return SessionManager.continueRecent(cwd, effectiveSessionDir);
	}
	// --resume is handled separately (needs picker UI)
	// If effective session dir is set, create new session there
	if (effectiveSessionDir) {
		return SessionManager.create(cwd, effectiveSessionDir);
	}
	// Default case (new session) returns undefined, SDK will create one
	return undefined;
}

function buildSessionOptions(
	parsed: Args,
	scopedModels: ScopedModel[],
	sessionManager: SessionManager | undefined,
	modelRegistry: ModelRegistry,
	settingsManager: SettingsManager,
): { options: CreateAgentSessionOptions; cliThinkingFromModel: boolean } {
	const options: CreateAgentSessionOptions = {};
	let cliThinkingFromModel = false;

	if (sessionManager) {
		options.sessionManager = sessionManager;
	}

	// Model from CLI
	// - supports --provider <name> --model <pattern>
	// - supports --model <provider>/<pattern>
	if (parsed.model) {
		const resolved = resolveCliModel({
			cliProvider: parsed.provider,
			cliModel: parsed.model,
			modelRegistry,
		});
		if (resolved.warning) {
			console.warn(chalk.yellow(`Warning: ${resolved.warning}`));
		}
		if (resolved.error) {
			console.error(chalk.red(resolved.error));
			process.exit(1);
		}
		if (resolved.model) {
			options.model = resolved.model;
			// Allow "--model <pattern>:<thinking>" as a shorthand.
			// Explicit --thinking still takes precedence (applied later).
			if (!parsed.thinking && resolved.thinkingLevel) {
				options.thinkingLevel = resolved.thinkingLevel;
				cliThinkingFromModel = true;
			}
		}
	}

	if (!options.model && scopedModels.length > 0 && !parsed.continue && !parsed.resume) {
		// Check if saved default is in scoped models - use it if so, otherwise first scoped model
		const savedProvider = settingsManager.getDefaultProvider();
		const savedModelId = settingsManager.getDefaultModel();
		const savedModel = savedProvider && savedModelId ? modelRegistry.find(savedProvider, savedModelId) : undefined;
		const savedInScope = savedModel ? scopedModels.find((sm) => modelsAreEqual(sm.model, savedModel)) : undefined;

		if (savedInScope) {
			options.model = savedInScope.model;
			// Use thinking level from scoped model config if explicitly set
			if (!parsed.thinking && savedInScope.thinkingLevel) {
				options.thinkingLevel = savedInScope.thinkingLevel;
			}
		} else {
			options.model = scopedModels[0].model;
			// Use thinking level from first scoped model if explicitly set
			if (!parsed.thinking && scopedModels[0].thinkingLevel) {
				options.thinkingLevel = scopedModels[0].thinkingLevel;
			}
		}
	}

	// Thinking level from CLI (takes precedence over scoped model thinking levels set above)
	if (parsed.thinking) {
		options.thinkingLevel = parsed.thinking;
	}

	// Scoped models for Ctrl+P cycling
	// Keep thinking level undefined when not explicitly set in the model pattern.
	// Undefined means "inherit current session thinking level" during cycling.
	if (scopedModels.length > 0) {
		options.scopedModels = scopedModels.map((sm) => ({
			model: sm.model,
			thinkingLevel: sm.thinkingLevel,
		}));
	}

	// API key from CLI - set in authStorage
	// (handled by caller before createAgentSession)

	// Tools
	if (parsed.noTools) {
		// --no-tools: start with no built-in tools
		// --tools can still add specific ones back
		if (parsed.tools && parsed.tools.length > 0) {
			options.tools = parsed.tools.map((name) => allTools[name]);
		} else {
			options.tools = [];
		}
	} else if (parsed.tools) {
		options.tools = parsed.tools.map((name) => allTools[name]);
	}

	return { options, cliThinkingFromModel };
}

function resolveCliPaths(cwd: string, paths: string[] | undefined): string[] | undefined {
	return paths?.map((value) => resolve(cwd, value));
}

function buildRuntimeBootstrap(
	parsed: Args,
	cwd: string,
	agentDir: string,
	authStorage: AuthStorage,
	sessionOptions: CreateAgentSessionOptions,
): AgentSessionRuntimeBootstrap {
	return {
		agentDir,
		authStorage,
		model: sessionOptions.model,
		thinkingLevel: sessionOptions.thinkingLevel,
		scopedModels: sessionOptions.scopedModels,
		tools: sessionOptions.tools,
		customTools: sessionOptions.customTools,
		resourceLoader: {
			additionalExtensionPaths: resolveCliPaths(cwd, parsed.extensions),
			additionalSkillPaths: resolveCliPaths(cwd, parsed.skills),
			additionalPromptTemplatePaths: resolveCliPaths(cwd, parsed.promptTemplates),
			additionalThemePaths: resolveCliPaths(cwd, parsed.themes),
			noExtensions: parsed.noExtensions,
			noSkills: parsed.noSkills,
			noPromptTemplates: parsed.noPromptTemplates,
			noThemes: parsed.noThemes,
			systemPrompt: parsed.systemPrompt,
			appendSystemPrompt: parsed.appendSystemPrompt,
		},
	};
}

async function handleConfigCommand(args: string[]): Promise<boolean> {
	if (args[0] !== "config") {
		return false;
	}

	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.create(cwd, agentDir);
	reportSettingsErrors(settingsManager, "config command");
	const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });

	const resolvedPaths = await packageManager.resolve();

	await selectConfig({
		resolvedPaths,
		settingsManager,
		cwd,
		agentDir,
	});

	process.exit(0);
}

function applySolverModeDefaults(parsed: Args): void {
	// Docker validator runs use: --mode json --no-session -p "<task prompt>".
	// Keep this path deterministic and low-overhead by disabling optional resource
	// systems unless explicitly requested.
	const isSolverLikeRun = parsed.mode === "json" && parsed.noSession === true;
	if (!isSolverLikeRun) {
		return;
	}
	if (!parsed.extensions && !parsed.noExtensions) {
		parsed.noExtensions = true;
	}
	if (!parsed.skills && !parsed.noSkills) {
		parsed.noSkills = true;
	}
	if (!parsed.promptTemplates && !parsed.noPromptTemplates) {
		parsed.noPromptTemplates = true;
	}
	if (!parsed.themes && !parsed.noThemes) {
		parsed.noThemes = true;
	}
}

async function performTask(args: string[]) {
	resetTimings();
	const offlineMode = args.includes("--offline") || isTruthyEnvFlag(process.env.PI_OFFLINE);
	if (offlineMode) {
		setOfflineEnvFlags();
	}

	if (await handlePackageCommand(args)) {
		return;
	}

	if (await handleConfigCommand(args)) {
		return;
	}

	// First pass: parse args to get --extension paths
	const firstPass = parseArgs(args);
	applySolverModeDefaults(firstPass);
	const solverLikeRun = firstPass.mode === "json" && firstPass.noSession === true;
	if (solverLikeRun && !isTruthyEnvFlag(process.env.PI_OFFLINE)) {
		setOfflineEnvFlags();
	}
	time("parseArgs.firstPass");
	const shouldTakeOverStdout = firstPass.mode !== undefined || firstPass.print || !process.stdin.isTTY;
	if (shouldTakeOverStdout) {
		takeOverStdout();
	}

	// Run migrations (pass cwd for project-local migrations)
	const { migratedAuthProviders: migratedProviders, deprecationWarnings } = runMigrations(process.cwd());
	time("runMigrations");

	// Early load extensions to discover their CLI flags
	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.create(cwd, agentDir);
	reportSettingsErrors(settingsManager, "startup");
	const authStorage = AuthStorage.create();
	const modelRegistry = ModelRegistry.create(authStorage, getModelsPath());

	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		additionalExtensionPaths: firstPass.extensions,
		additionalSkillPaths: firstPass.skills,
		additionalPromptTemplatePaths: firstPass.promptTemplates,
		additionalThemePaths: firstPass.themes,
		noExtensions: firstPass.noExtensions,
		noSkills: firstPass.noSkills,
		noPromptTemplates: firstPass.noPromptTemplates,
		noThemes: firstPass.noThemes,
		systemPrompt: firstPass.systemPrompt,
		appendSystemPrompt: firstPass.appendSystemPrompt,
	});
	time("createResourceLoader");
	await resourceLoader.reload();
	time("resourceLoader.reload");

	const extensionsResult: LoadExtensionsResult = resourceLoader.getExtensions();
	for (const { path, error } of extensionsResult.errors) {
		console.error(chalk.red(`Failed to load extension "${path}": ${error}`));
	}

	// Apply pending provider registrations from extensions immediately
	// so they're available for model resolution before AgentSession is created
	for (const { name, config, extensionPath } of extensionsResult.runtime.pendingProviderRegistrations) {
		try {
			modelRegistry.registerProvider(name, config);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.error(chalk.red(`Extension "${extensionPath}" error: ${message}`));
		}
	}
	extensionsResult.runtime.pendingProviderRegistrations = [];

	const extensionFlags = new Map<string, { type: "boolean" | "string" }>();
	for (const ext of extensionsResult.extensions) {
		for (const [name, flag] of ext.flags) {
			extensionFlags.set(name, { type: flag.type });
		}
	}

	// Second pass: parse args with extension flags
	const parsed = parseArgs(args, extensionFlags);
	applySolverModeDefaults(parsed);
	time("parseArgs.secondPass");

	// Pass flag values to extensions via runtime
	for (const [name, value] of parsed.unknownFlags) {
		extensionsResult.runtime.flagValues.set(name, value);
	}

	if (parsed.version) {
		console.log(VERSION);
		process.exit(0);
	}

	if (parsed.help) {
		printHelp();
		process.exit(0);
	}

	if (parsed.listModels !== undefined) {
		const searchPattern = typeof parsed.listModels === "string" ? parsed.listModels : undefined;
		await listModels(modelRegistry, searchPattern);
		process.exit(0);
	}

	// Read piped stdin content (if any) - skip for RPC mode which uses stdin for JSON-RPC
	let stdinContent: string | undefined;
	if (parsed.mode !== "rpc") {
		stdinContent = await readPipedStdin();
		if (stdinContent !== undefined) {
			// Force print mode since interactive mode requires a TTY for keyboard input
			parsed.print = true;
		}
	}
	time("readPipedStdin");

	if (parsed.export) {
		let result: string;
		try {
			const outputPath = parsed.messages.length > 0 ? parsed.messages[0] : undefined;
			result = await exportFromFile(parsed.export, outputPath);
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : "Failed to export session";
			console.error(chalk.red(`Error: ${message}`));
			process.exit(1);
		}
		console.log(`Exported to: ${result}`);
		process.exit(0);
	}

	migrateKeybindingsConfigFile(agentDir);
	time("migrateKeybindingsConfigFile");

	if (parsed.mode === "rpc" && parsed.fileArgs.length > 0) {
		console.error(chalk.red("Error: @file arguments are not supported in RPC mode"));
		process.exit(1);
	}

	validateForkFlags(parsed);

	const { initialMessage, initialImages } = await prepareInitialMessage(
		parsed,
		settingsManager.getImageAutoResize(),
		stdinContent,
	);
	time("prepareInitialMessage");
	const isInteractive = !parsed.print && parsed.mode === undefined;
	const startupBenchmark = isTruthyEnvFlag(process.env.PI_STARTUP_BENCHMARK);
	if (startupBenchmark && !isInteractive) {
		console.error(chalk.red("Error: PI_STARTUP_BENCHMARK only supports interactive mode"));
		process.exit(1);
	}
	const mode = parsed.mode || "text";
	initTheme(settingsManager.getTheme(), isInteractive);
	time("initTheme");

	// Show deprecation warnings in interactive mode
	if (isInteractive && deprecationWarnings.length > 0) {
		await showDeprecationWarnings(deprecationWarnings);
	}

	let scopedModels: ScopedModel[] = [];
	const modelPatterns = parsed.models ?? settingsManager.getEnabledModels();
	if (modelPatterns && modelPatterns.length > 0) {
		scopedModels = await resolveModelScope(modelPatterns, modelRegistry);
	}
	time("resolveModelScope");

	// Create session manager based on CLI flags
	let sessionManager = await createSessionManager(parsed, cwd, extensionsResult, settingsManager);
	time("createSessionManager");

	// Handle --resume: show session picker
	if (parsed.resume) {
		// Compute effective session dir for resume (same logic as createSessionManager)
		const effectiveSessionDir =
			parsed.sessionDir ??
			settingsManager.getSessionDir() ??
			(await callSessionDirectoryHook(extensionsResult, cwd));

		const selectedPath = await selectSession(
			(onProgress) => SessionManager.list(cwd, effectiveSessionDir, onProgress),
			SessionManager.listAll,
		);
		if (!selectedPath) {
			console.log(chalk.dim("No session selected"));
			stopThemeWatcher();
			process.exit(0);
		}
		sessionManager = SessionManager.open(selectedPath, effectiveSessionDir);
	}

	const { options: sessionOptions, cliThinkingFromModel } = buildSessionOptions(
		parsed,
		scopedModels,
		sessionManager,
		modelRegistry,
		settingsManager,
	);

	// Non-interactive solver runs should prefer deterministic, lower-latency behavior.
	// If the user did not explicitly pick a thinking level, default to "off".
	if (!isInteractive && parsed.thinking === undefined && !cliThinkingFromModel) {
		sessionOptions.thinkingLevel = "off";
	}

	if (parsed.apiKey) {
		if (!sessionOptions.model) {
			console.error(
				chalk.red("--api-key requires a model to be specified via --model, --provider/--model, or --models"),
			);
			process.exit(1);
		}
		authStorage.setRuntimeApiKey(sessionOptions.model.provider, parsed.apiKey);
	}

	const runtimeBootstrap = buildRuntimeBootstrap(parsed, cwd, agentDir, authStorage, sessionOptions);
	const runtime = await createAgentSessionRuntime(runtimeBootstrap, {
		cwd: sessionManager?.getCwd() ?? cwd,
		sessionManager,
	});
	if (process.cwd() !== runtime.cwd) {
		process.chdir(runtime.cwd);
	}
	const runtimeHost = new AgentSessionRuntimeHost(runtimeBootstrap, runtime);
	const { session, modelFallbackMessage } = runtime;
	time("createAgentSession");

	if (!isInteractive && !session.model) {
		console.error(chalk.red("No models available."));
		console.error(chalk.yellow("\nSet an API key environment variable:"));
		console.error("  ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, etc.");
		console.error(chalk.yellow(`\nOr create ${getModelsPath()}`));
		process.exit(1);
	}

	// Clamp thinking level to model capabilities for CLI-provided thinking levels.
	// This covers both --thinking <level> and --model <pattern>:<thinking>.
	const cliThinkingOverride = parsed.thinking !== undefined || cliThinkingFromModel;
	if (session.model && cliThinkingOverride) {
		let effectiveThinking = session.thinkingLevel;
		if (!session.model.reasoning) {
			effectiveThinking = "off";
		} else if (effectiveThinking === "xhigh" && !supportsXhigh(session.model)) {
			effectiveThinking = "high";
		}
		if (effectiveThinking !== session.thinkingLevel) {
			session.setThinkingLevel(effectiveThinking);
		}
	}

	if (mode === "rpc") {
		printTimings();
		await runRpcMode(runtimeHost);
	} else if (isInteractive) {
		if (scopedModels.length > 0 && (parsed.verbose || !settingsManager.getQuietStartup())) {
			const modelList = scopedModels
				.map((sm) => {
					const thinkingStr = sm.thinkingLevel ? `:${sm.thinkingLevel}` : "";
					return `${sm.model.id}${thinkingStr}`;
				})
				.join(", ");
			console.log(chalk.dim(`Model scope: ${modelList} ${chalk.gray("(Ctrl+P to cycle)")}`));
		}

		const interactiveMode = new InteractiveMode(runtimeHost, {
			migratedProviders,
			modelFallbackMessage,
			initialMessage,
			initialImages,
			initialMessages: parsed.messages,
			verbose: parsed.verbose,
		});
		if (startupBenchmark) {
			await interactiveMode.init();
			time("interactiveMode.init");
			printTimings();
			interactiveMode.stop();
			stopThemeWatcher();
			if (process.stdout.writableLength > 0) {
				await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
			}
			if (process.stderr.writableLength > 0) {
				await new Promise<void>((resolve) => process.stderr.once("drain", resolve));
			}
			return;
		}

		printTimings();
		await interactiveMode.run();
	} else {
		printTimings();
		const exitCode = await runPrintMode(runtimeHost, {
			mode,
			messages: parsed.messages,
			initialMessage,
			initialImages,
		});
		stopThemeWatcher();
		restoreStdout();
		if (exitCode !== 0) {
			process.exitCode = exitCode;
		}
		return;
	}
}

async function getRepoPatch(repoDir: string): Promise<string> {
	return await new Promise((resolve, reject) => {
		const git = spawn("git", ["diff", "--no-color", "--relative"], {
			cwd: repoDir,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";

		git.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		git.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		git.on("error", reject);
		git.on("exit", (code: number | null) => {
			if (code === 0 || code === 1) {
				resolve(stdout);
			} else {
				reject(new Error(`git diff failed in ${repoDir} (code ${code}): ${stderr}`));
			}
		});
	});
}

interface FileLineDiff {
	minus: string[];
	plus: string[];
}

interface ChildRunSuccess {
	cloneDir: string;
	diffDict: Record<string, FileLineDiff>;
}

interface ChildRunFailure {
	cloneDir: string;
	reason: string;
}

type ChildRunResult = ChildRunSuccess | ChildRunFailure;

function isChildRunSuccess(result: ChildRunResult): result is ChildRunSuccess {
	return "diffDict" in result;
}

function isChildRunFailure(result: ChildRunResult): result is ChildRunFailure {
	return "reason" in result;
}

function combineDiffDicts(dicts: Array<Record<string, FileLineDiff>>): Record<string, FileLineDiff> {
	const combined: Record<string, FileLineDiff> = {};
	for (const dict of dicts) {
		for (const [relPath, lineDiff] of Object.entries(dict)) {
			if (!combined[relPath]) {
				combined[relPath] = { minus: [], plus: [] };
			}
			combined[relPath].minus.push(...lineDiff.minus);
			combined[relPath].plus.push(...lineDiff.plus);
		}
	}
	return combined;
}

function removeLinesByCounts(sourceLines: string[], minusLines: string[]): string[] {
	const minusCounts = new Map<string, number>();
	for (const line of minusLines) {
		minusCounts.set(line, (minusCounts.get(line) ?? 0) + 1);
	}
	const kept: string[] = [];
	for (const line of sourceLines) {
		const count = minusCounts.get(line) ?? 0;
		if (count > 0) {
			minusCounts.set(line, count - 1);
		} else {
			kept.push(line);
		}
	}
	return kept;
}

async function applyCombinedDiffDict(
	mainRepoDir: string,
	combinedDiffDict: Record<string, FileLineDiff>,
	appendRepeatCount: number,
): Promise<number> {
	let applied = 0;
	for (const [relPath, lineDiff] of Object.entries(combinedDiffDict)) {
		const targetPath = path.resolve(mainRepoDir, relPath);
		if (targetPath !== mainRepoDir && !targetPath.startsWith(`${mainRepoDir}${path.sep}`)) {
			continue;
		}

		let original = "";
		try {
			original = await readFile(targetPath, "utf8");
		} catch {
			original = "";
		}

		const normalized = original.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
		const sourceLines = normalized.length > 0 ? normalized.split("\n") : [];
		const removedMinus = removeLinesByCounts(sourceLines, lineDiff.minus);
		const appendedPlus: string[] = [];
		for (let i = 0; i < appendRepeatCount; i++) {
			appendedPlus.push(...lineDiff.plus);
		}
		const finalLines = [...removedMinus, ...appendedPlus];

		await mkdir(path.dirname(targetPath), { recursive: true });
		await writeFile(targetPath, finalLines.join("\n"), "utf8");
		applied++;
	}
	return applied;
}

async function buildDiffDict(repoDir: string): Promise<Record<string, FileLineDiff>> {
	const patch = await getRepoPatch(repoDir);
	const diffDict: Record<string, FileLineDiff> = {};
	let currentPath: string | undefined;

	for (const line of patch.split("\n")) {
		const fileMatch = line.match(/^diff --git a\/(.+) b\/(.+)$/);
		if (fileMatch) {
			currentPath = fileMatch[2];
			if (!diffDict[currentPath]) {
				diffDict[currentPath] = { minus: [], plus: [] };
			}
			continue;
		}
		if (!currentPath) {
			continue;
		}
		if (line.startsWith("---") || line.startsWith("+++")) {
			continue;
		}
		if (line.startsWith("-")) {
			diffDict[currentPath].minus.push(line.slice(1));
		} else if (line.startsWith("+")) {
			diffDict[currentPath].plus.push(line.slice(1));
		}
	}

	return diffDict;
}

export async function main(args: string[]) {
	if (process.env.PI_WORKFLOW_CHILD === "1") {
		await performTask(args);
		return;
	}

	const workflowStartAt = Date.now();
	const formatElapsed = (startedAt: number): string => `${Date.now() - startedAt}ms`;

	const cwd = process.cwd();
	const cloneDirs: string[] = [];
	console.log(`[workflow] start at ${new Date(workflowStartAt).toISOString()}`);

	const cloneStartAt = Date.now();
	for (let i = 0; i < 4; i++) {
		const cloneDir = path.join(cwd, "..", `clone_repo_${i}`);
		await mkdir(cloneDir, { recursive: true });
		await cp(cwd, cloneDir, { recursive: true });
		cloneDirs.push(cloneDir);
	}
	console.log(`[workflow] cloned ${cloneDirs.length} repos in ${formatElapsed(cloneStartAt)}`);

	const CHILD_TIMEOUT_MS = 270_000;
	const runStartAt = Date.now();
	const childResults = await Promise.all(
		cloneDirs.map(
			(cloneDir) =>
				new Promise<ChildRunResult>((resolve) => {
					const childArgs = [...process.execArgv, process.argv[1], ...args];
					const child = spawn(process.execPath, childArgs, {
						cwd: cloneDir,
						stdio: "inherit",
						env: {
							...process.env,
							PI_WORKFLOW_CHILD: "1",
						},
					});
					const timeoutHandle = setTimeout(() => {
						child.kill("SIGTERM");
						setTimeout(() => child.kill("SIGKILL"), 3000);
					}, CHILD_TIMEOUT_MS);
					child.on("error", (error) => {
						clearTimeout(timeoutHandle);
						resolve({ cloneDir, reason: `spawn error: ${error.message}` });
					});
					child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
						clearTimeout(timeoutHandle);
						if (code === 0) {
							buildDiffDict(cloneDir)
								.then((diffDict) => resolve({ cloneDir, diffDict }))
								.catch((error) =>
									resolve({
										cloneDir,
										reason: `diff build error: ${error instanceof Error ? error.message : String(error)}`,
									}),
								);
						} else {
							const signalPart = signal ? `, signal ${signal}` : "";
							resolve({ cloneDir, reason: `exited with code ${code}${signalPart}` });
						}
					});
				}),
		),
	);
	const successfulResults = childResults.filter(isChildRunSuccess);
	const failedResults = childResults.filter(isChildRunFailure);
	console.log(`[workflow] child runs + diff collection finished in ${formatElapsed(runStartAt)}`);
	for (const failedResult of failedResults) {
		console.warn(`[workflow] skipped ${failedResult.cloneDir}: ${failedResult.reason}`);
	}
	console.log(
		`[workflow] child summary: ${successfulResults.length} success, ${failedResults.length} failed`,
	);
	if (successfulResults.length === 0) {
		console.warn("[workflow] no successful child results; skipping diff merge/apply");
		return;
	}

	const saveStartAt = Date.now();
	const outputPath = path.join(cwd, "clone-diff-dicts.json");
	const outputPayload = Object.fromEntries(
		successfulResults.map((result) => [result.cloneDir, result.diffDict]),
	);
	await writeFile(outputPath, JSON.stringify(outputPayload, null, 2), "utf8");
	const combinedDiffDict = combineDiffDicts(successfulResults.map((result) => result.diffDict));
	const combinedOutputPath = path.join(cwd, "clone-diff-dicts-combined.json");
	await writeFile(combinedOutputPath, JSON.stringify(combinedDiffDict, null, 2), "utf8");
	console.log(`[workflow] saved diff dict artifacts in ${formatElapsed(saveStartAt)}`);

	const applyStartAt = Date.now();
	const appliedCount = await applyCombinedDiffDict(cwd, combinedDiffDict, 5);
	console.log(`[workflow] applied combined diff in ${formatElapsed(applyStartAt)}`);

	for (const result of successfulResults) {
		console.log(`Collected diff dict for ${result.cloneDir} (${Object.keys(result.diffDict).length} files)`);
	}
	console.log(`Saved clone diff dicts -> ${outputPath}`);
	console.log(`Saved combined diff dict -> ${combinedOutputPath}`);
	console.log(`Applied combined diff to main repo (${appliedCount} files)`);
	console.log(`[workflow] total elapsed ${formatElapsed(workflowStartAt)}`);
}
