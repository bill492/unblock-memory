import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { UnblockMemoryConfig } from "./config.js";
import type { PeopleStorePool as PeopleStores } from "./people-store-pool.js";
import type { QmdMemoryRuntime } from "./qmd-runtime.js";
import { type AgentDisplayName } from "./tool-context.js";
import { type DecisionCredentialSource } from "./decision-client.js";
import { peopleCitationLimits } from "./people-dossier-review.js";
export declare function registerPeoplePrimerTool(api: Pick<OpenClawPluginApi, "registerTool">, runtime: QmdMemoryRuntime, stores: PeopleStores, config: UnblockMemoryConfig, limits?: Parameters<typeof peopleCitationLimits>[0], agentDisplayName?: AgentDisplayName, credential?: DecisionCredentialSource): void;
