import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import type { UnblockMemoryConfig } from "./config.js";
import type { PeopleStorePool as PeopleStores } from "./people-store-pool.js";
import { type AgentDisplayName } from "./tool-context.js";
import type { QmdMemoryRuntime } from "./qmd-runtime.js";
import type { DecisionCredentialSource } from "./decision-client.js";
import { type SlackDirectoryReader } from "./people-directory.js";
/** `credential` is a host-bound decision credential (OODA) for automatic dossier review; OpenClaw resolves its own. */
export declare function registerPeopleTools(api: Pick<OpenClawPluginApi, "registerTool">, stores: PeopleStores, config: UnblockMemoryConfig, runtime: QmdMemoryRuntime, directoryReader?: SlackDirectoryReader | ((ctx: OpenClawPluginToolContext) => SlackDirectoryReader | undefined), agentDisplayName?: AgentDisplayName, host?: "openclaw" | "ooda", credential?: DecisionCredentialSource): void;
