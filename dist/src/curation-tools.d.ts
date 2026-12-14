import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { UnblockMemoryConfig } from "./config.js";
import type { QmdMemoryRuntime } from "./qmd-runtime.js";
import type { DecisionCredentialSource } from "./decision-client.js";
export declare function registerCurationTools(api: Pick<OpenClawPluginApi, "registerTool">, runtime: QmdMemoryRuntime, config: UnblockMemoryConfig, credential?: DecisionCredentialSource): void;
