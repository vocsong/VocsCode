import type { SharedSkillDocument, SharedSkillInfo } from '../shared-skills';
import type { SkillPackStatus } from '../skill-pack';
import type { HarnessLoginResult, HarnessSetupStatus, LoginHarnessId } from '../harness-setup';
import type { InlineSubscriptionProvider, ObservedSubscriptionWindow, OpenSubscriptionUsageResult, SubscriptionLimits, SubscriptionProvider } from '../subscription-usage';
import type {
  AppInstructionFile,
  AppInstructionScope,
  AppSettings,
  CreateSessionRequest,
  CuaInstallResult,
  CuaPreviewResult,
  CuaStatus,
  HarnessAvailability,
  HarnessId,
  HarnessUpdate,
  McpInspectResult,
  McpProjectInfo,
  McpProjectState,
  McpServerDef,
  McpStoreInfo,
  ModelInfo,
  ModelOverride,
  PiCommandResult,
  PiPreferencesPatch,
  PiPromptName,
  PiResourceType,
  PiRuntime,
  PiSetup,
  PiSubagentsPatch,
  ProviderConfig,
  SecretStatus,
  SessionMeta,
  SkillHarness,
  SkillRootInfo
} from '../types';
import type { DictationLocalStatus, DictationResult, LocalModelId } from '../dictation';

/** Harnesses, skills, MCP, computer use, providers, dictation and settings. Part of `IpcContract` in ../ipc.ts. */
export interface HarnessesSettingsContract {
  /** Opens a validated SKILL.md in the configured editor. */
  'skills:openInEditor': [{ path: string; line?: number }, { ok: boolean; error?: string }];

  'settings:get': [void, AppSettings];
  'settings:update': [Partial<AppSettings>, AppSettings];

  /**
   * Removes a project folder from the app: every session under that root, and every setting keyed
   * by it. The folder on disk is never touched.
   */
  'folders:remove': [{ root: string }, { removedSessions: number }];

  'secrets:set': [{ providerId: string; apiKey: string }, void];
  'secrets:clear': [{ providerId: string }, void];
  'secrets:has': [{ providerId: string }, boolean];
  'secrets:status': [void, SecretStatus];

  'providers:list': [void, ProviderConfig[]];
  'providers:save': [ProviderConfig, ProviderConfig[]];
  'providers:delete': [{ id: string }, ProviderConfig[]];
  'providers:refreshModels': [{ id: string }, { models: ModelInfo[]; error?: string }];
  'providers:test': [{ id: string }, { ok: boolean; detail: string }];

  /** Corrects one model's advertised capabilities; `null` clears that field's override. */
  'models:setOverride': [{ provider: string; model: string; supportsImages: boolean | null }, Record<string, ModelOverride>];

  /**
   * Dictation, desktop only: `audio` is a base64 16 kHz mono WAV clip, transcribed by the engine in
   * settings. Keys stay in main; the renderer never sees one.
   */
  'dictation:transcribe': [{ audio: string; prompt?: string }, DictationResult];
  /** Transcription models a provider offers; OpenRouter's list is fetched live. */
  'dictation:cloudModels': [{ provider: string }, { models: { id: string; label: string }[]; error?: string }];
  'dictation:status': [void, DictationLocalStatus];
  /** Downloads the whisper.cpp build and model the saved local settings need; progress is pushed. */
  'dictation:install': [void, DictationLocalStatus];
  'dictation:cancelInstall': [void, void];
  'dictation:removeModel': [{ model: LocalModelId }, DictationLocalStatus];
  /** Stops the local server now, freeing its GPU memory; the next local clip starts it again. */
  'dictation:stopLocal': [void, DictationLocalStatus];

  'harness:availability': [{ id?: HarnessId; refresh?: boolean } | void, Partial<Record<HarnessId, HarnessAvailability>>];
  /** Fresh selected-runtime and dependency checks; no model request and no credentials returned. */
  'harness:setup': [{ harness: HarnessId }, HarnessSetupStatus];
  /** Desktop-owner action only. Starts terminal sign-in for CLI harnesses; for Cursor, waits for browser-based SDK sign-in to complete. */
  'harness:login': [{ harness: Exclude<LoginHarnessId, 'cursor'>; device?: boolean } | { harness: 'cursor' }, HarnessLoginResult];
  /** Desktop-owner action only. Reads provider account windows, never credentials or raw output. */
  'subscriptions:read': [{ provider: InlineSubscriptionProvider }, SubscriptionLimits];
  /** Desktop owner only. Reads observations already received from this live Claude session. */
  'subscriptions:claudeObserved': [{ sessionId: string }, ObservedSubscriptionWindow[]];
  /** Desktop-owner action only. Opens a fixed vendor usage page or its interactive CLI. */
  'subscriptions:openUsage': [{ provider: SubscriptionProvider }, OpenSubscriptionUsageResult];
  /** The SDK opt-in probes Pi live. Other catalogs use a 7-day disk cache unless `refresh` is set. */
  'harness:models': [
    { harness: HarnessId; piRuntime?: PiRuntime; acpAgent?: string; projectRoot?: string; refresh?: boolean },
    { models: ModelInfo[]; error?: string }
  ];
  'harness:install': [{ id: 'freehand' | 'pi' | 'pi-sdk' | 'dsh' | 'codex' | 'claude' }, { ok: boolean; log: string }];
  /** On-demand comparison of the installed harness CLIs against what each npm package publishes. */
  'harness:checkUpdates': [{ ids?: HarnessId[]; background?: boolean } | void, Partial<Record<HarnessId, HarnessUpdate>>];

  /** Global skills (SKILL.md folders) per harness, for the Skills page. */
  'skills:list': [void, SkillRootInfo[]];
  /** Reads a skill's SKILL.md for the preview pane; `path` must be a known skill folder. */
  'skills:read': [{ path: string }, { content: string; truncated: boolean }];
  /** Opens a skill folder (or a skills root) in the system file manager. */
  'skills:reveal': [{ path: string }, void];
  'skills:create': [{ harness: SkillHarness; name: string; description: string }, { ok: boolean; path?: string; error?: string }];
  /** Copies a skill folder into another harness's skills directory. */
  'skills:copy': [{ path: string; toHarness: SkillHarness }, { ok: boolean; path?: string; error?: string }];
  'skills:delete': [{ path: string }, { ok: boolean; error?: string }];
  /** The bundled v* playbook pack in each harness skills folder. Desktop-owner-only: these write to the user's harness homes. */
  'skillPack:status': [void, SkillPackStatus];
  'skillPack:setEnabled': [{ harness: SkillHarness; enabled: boolean }, SkillPackStatus];
  'skillPack:dismissNotice': [void, SkillPackStatus];

  /** Personal skills. These channels are desktop-owner-only, unlike the native skills inventory. */
  'sharedSkills:list': [void, SharedSkillInfo[]];
  'sharedSkills:read': [{ name: string }, SharedSkillDocument];
  'sharedSkills:create': [{ name: string; description: string }, SharedSkillDocument];
  'sharedSkills:save': [{ name: string; revision: string; content: string }, SharedSkillDocument];
  'sharedSkills:review': [{ name: string; revision: string; enabled: boolean }, SharedSkillInfo];
  /** `sent` acknowledges dispatch, not a completed or successful turn. */
  'sharedSkills:invoke': [{ id: string; text: string; revision?: string }, { sent: true }];
  'sharedSkills:startSession': [Pick<CreateSessionRequest, 'config' | 'title' | 'worktreeName' | 'worktreeBase'> & { initialPrompt: string; revision?: string }, SessionMeta];

  /** Base-pi global config for Settings → Pi: agent dir resources, prompt files, curated settings.json keys. */
  'pi:setup': [void, PiSetup];
  'pi:firstPromptCommands': [{ piRuntime?: PiRuntime } | void, import('../harness-commands').HarnessCommand[]];
  'pi:preferences': [PiPreferencesPatch, PiSetup];
  'pi:resource': [{ type: PiResourceType; path: string; enabled: boolean }, PiSetup];
  'pi:prompt:write': [{ name: PiPromptName; content: string }, PiSetup];
  /** Installs a package through the user's pi binary (git clone / npm install happen there). */
  'pi:package:install': [{ source: string }, PiCommandResult];
  'pi:package:remove': [{ source: string }, PiCommandResult];
  /** No source updates every installed package. */
  'pi:package:update': [{ source?: string }, PiCommandResult];
  /** Toggles one package resource with pi's own `+`/`-` package filters. */
  'pi:package:resource': [{ source: string; type: PiResourceType; path: string; enabled: boolean }, PiSetup];
  /** Curated global pi-subagents settings (subagents.json). */
  'pi:subagents': [PiSubagentsPatch, PiSetup];
  /** Opens a pi config file in the configured editor; `path` must resolve inside the agent dir. */
  'pi:openInEditor': [{ path: string; line?: number }, { ok: boolean; error?: string }];
  /** Opens the agent dir (or a file inside it) in the OS file manager. */
  'pi:reveal': [{ path?: string }, void];

  /** The app's own instruction layer (one file per scope), for Settings → Instructions. */
  'instructions:read': [void, AppInstructionFile[]];
  'instructions:write': [{ scope: AppInstructionScope; content: string }, AppInstructionFile[]];

  /** Every harness's own global MCP store, for the MCP page's read-only tabs. */
  'mcp:stores': [void, McpStoreInfo[]];
  'connectors:active': [void, string[]];
  'connectors:remembered': [void, string[]];
  'connectors:connect': [{ id: string; reconnect: boolean; remember?: boolean; restore?: boolean }, { ok: boolean; tools?: number; remembered?: boolean; error?: string }];
  /** The repo file, the global list, the per-repo switches and what this session will get. */
  'mcp:project': [{ sessionId: string }, McpProjectInfo];
  /** Rewrites the `mcpServers` table of the session repo's `.mcp.json`. */
  'mcp:project:save': [{ sessionId: string; servers: McpServerDef[] }, { ok: boolean; error?: string }];
  /** Patches this repo's switches (`disabledGlobal` / `enabledRepo`) and returns the fresh view. */
  'mcp:project:state': [{ sessionId: string; patch: McpProjectState }, McpProjectInfo];
  /** Runs GitNexus indexing in the current session repository. */
  'mcp:project:index': [{ sessionId: string }, { ok: boolean; output?: string; error?: string }];
  /** Connects to one server, lists its tools and disconnects ("Test connection"). */
  'mcp:inspect': [{ def: McpServerDef; sessionId?: string }, McpInspectResult];
  /** Copies servers out of a harness-native store into the global list or the repo file. */
  'mcp:import': [{ servers: McpServerDef[]; to: 'global' | 'repo'; sessionId?: string }, { ok: boolean; error?: string }];
  /** Writes the session repo's servers out to `.cursor/mcp.json` for a Cursor session. */
  'mcp:export': [{ sessionId: string; to: 'cursor' }, { ok: boolean; path?: string; error?: string }];
  /** Installed Cua Driver, its mode and whether that mode can start (computer use). */
  'cua:status': [void, CuaStatus];
  /** One screen capture from the driver, for the Desktop preview tab. */
  'cua:preview': [void, CuaPreviewResult];
  /** Connects to the built-in Cua Driver server, lists its tools and disconnects. */
  'cua:test': [void, McpInspectResult];
  /** Runs Cua Driver's official installer after an explicit confirmation. */
  'cua:install': [void, CuaInstallResult];
}
