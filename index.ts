import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { Plugin } from "@opencode/plugin"

type PluginConfig = {
  enabled: boolean
  message: string
  cooldown_ms: number
  max_consecutive: number
}

type SessionState = {
  lastInjectedAt: number | undefined
  consecutiveCount: number
  lastAssistantMessageId: string | undefined
  inFlight: boolean
  deferredTimer: ReturnType<typeof setTimeout> | undefined
}

const DEFAULT_CONFIG: PluginConfig = {
  enabled: false,
  message: "continue",
  cooldown_ms: 10_000,
  max_consecutive: 5,
}

const CONFIG_FILENAMES = ["auto-continue.json", "auto-continue.jsonc"]

function globalConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME
  return xdg ? join(xdg, "opencode") : join(homedir(), ".config", "opencode")
}

function stripJsonc(text: string): string {
  let out = ""
  let inString = false
  let escaped = false
  let i = 0

  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]

    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      i++
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      i++
      continue
    }

    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++
      continue
    }

    if (ch === "/" && next === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i += 2
      continue
    }

    out += ch
    i++
  }

  return out.replace(/,\s*([}\]])/g, "$1")
}

function findConfigFile(dir: string): string | null {
  for (const filename of CONFIG_FILENAMES) {
    const filePath = join(dir, filename)
    if (existsSync(filePath)) return filePath
  }
  return null
}

function readConfigFile(filePath: string): Partial<PluginConfig> {
  try {
    const parsed = JSON.parse(stripJsonc(readFileSync(filePath, "utf-8")))
    return parsed && typeof parsed === "object" ? (parsed as Partial<PluginConfig>) : {}
  } catch {
    return {}
  }
}

function normalizeConfig(parsed: Partial<PluginConfig>): PluginConfig {
  return {
    enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_CONFIG.enabled,
    message:
      typeof parsed.message === "string" && parsed.message.trim().length > 0
        ? parsed.message
        : DEFAULT_CONFIG.message,
    cooldown_ms:
      typeof parsed.cooldown_ms === "number" && Number.isFinite(parsed.cooldown_ms) && parsed.cooldown_ms >= 0
        ? parsed.cooldown_ms
        : DEFAULT_CONFIG.cooldown_ms,
    max_consecutive:
      typeof parsed.max_consecutive === "number" &&
      Number.isFinite(parsed.max_consecutive) &&
      parsed.max_consecutive >= 0
        ? Math.floor(parsed.max_consecutive)
        : DEFAULT_CONFIG.max_consecutive,
  }
}

function normalizeDir(value: unknown): string {
  if (typeof value !== "string") return ""
  return value.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase()
}

type MessageLike = {
  id?: string
  type?: string
  text?: string
  outcome?: string
}

function findLastAssistant(messages: readonly MessageLike[]): MessageLike | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.type === "assistant" && typeof msg.id === "string") return msg
  }
  return undefined
}

function lastTurnFailed(messages: readonly MessageLike[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.type === "idle") {
      return msg.outcome === "failed" || msg.outcome === "interrupted"
    }
    if (msg?.type === "user") return false
  }
  return false
}

function hasRealUserMessageAfterLastContinue(
  messages: readonly MessageLike[],
  continueText: string,
): boolean {
  const target = continueText.trim().toLowerCase()
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.type !== "user") continue
    const text = (typeof msg.text === "string" ? msg.text : "").trim().toLowerCase()
    return text !== target
  }
  return false
}

function contextFingerprint(messages: readonly MessageLike[]): string {
  const last = messages[messages.length - 1]
  return `${messages.length}:${last?.id ?? ""}:${last?.type ?? ""}`
}

export default Plugin.define({
  id: "opencode-auto-continue",
  async setup(ctx) {
    const projectConfigDir = join(ctx.location.directory, ".opencode")
    const globalDir = globalConfigDir()

    const states = new Map<string, SessionState>()
    let runtimeEnabled: boolean | undefined

    async function belongsToThisProject(sessionID: string): Promise<boolean> {
      try {
        const info = (await ctx.session.get({ sessionID })) as any
        // Never auto-continue child sessions (subagents) — only top-level chats.
        if (info?.parentID) return false
        const pluginProjectID = (ctx.location as any)?.project?.id
        if (pluginProjectID && info?.projectID) {
          return info.projectID === pluginProjectID
        }
        return normalizeDir(info?.location?.directory) === normalizeDir((ctx.location as any)?.directory)
      } catch {
        return false
      }
    }

    function configPaths() {
      return {
        projectPath: findConfigFile(projectConfigDir),
        globalPath: findConfigFile(globalDir),
      }
    }

    function fileConfig(): { config: PluginConfig; source: string | null } {
      const { projectPath, globalPath } = configPaths()
      if (projectPath) {
        return { config: normalizeConfig(readConfigFile(projectPath)), source: projectPath }
      }
      if (globalPath) {
        return { config: normalizeConfig(readConfigFile(globalPath)), source: globalPath }
      }
      return { config: { ...DEFAULT_CONFIG }, source: null }
    }

    function getConfig(): PluginConfig {
      const { config } = fileConfig()
      return { ...config, enabled: runtimeEnabled ?? config.enabled }
    }

    function writeEnabled(enabled: boolean): { ok: boolean; path: string; error?: unknown } {
      const { projectPath, globalPath } = configPaths()
      const targetPath = projectPath ?? globalPath ?? join(globalDir, "auto-continue.json")
      const current = getConfig()
      const next: PluginConfig = { ...current, enabled }
      try {
        mkdirSync(dirname(targetPath), { recursive: true })
        writeFileSync(targetPath, `${JSON.stringify(next, null, 2)}\n`, "utf-8")
        return { ok: true, path: targetPath }
      } catch (error) {
        return { ok: false, path: targetPath, error }
      }
    }

    function getState(sessionID: string): SessionState {
      const existing = states.get(sessionID)
      if (existing) return existing
      const created: SessionState = {
        lastInjectedAt: undefined,
        consecutiveCount: 0,
        lastAssistantMessageId: undefined,
        inFlight: false,
        deferredTimer: undefined,
      }
      states.set(sessionID, created)
      return created
    }

    function clearDeferredTimers() {
      for (const state of states.values()) {
        if (state.deferredTimer) {
          clearTimeout(state.deferredTimer)
          state.deferredTimer = undefined
        }
      }
    }

    function cleanupSession(sessionID: string) {
      const state = states.get(sessionID)
      if (state?.deferredTimer) clearTimeout(state.deferredTimer)
      states.delete(sessionID)
    }

    async function attemptContinue(
      sessionID: string,
      cfg: PluginConfig,
      expected?: { fingerprint: string; assistantId: string },
    ): Promise<void> {
      if (!cfg.enabled) return

      const state = getState(sessionID)
      if (state.inFlight) return
      if (state.consecutiveCount >= cfg.max_consecutive) return

      let messages: MessageLike[]
      try {
        const result = await ctx.session.context({ sessionID })
        messages = (Array.isArray(result) ? result : []) as MessageLike[]
      } catch {
        return
      }
      if (messages.length === 0) return

      const fingerprint = contextFingerprint(messages)
      const assistant = findLastAssistant(messages)
      if (!assistant?.id) return

      // A deferred cooldown timer only continues if the session snapshot is unchanged.
      if (expected && (fingerprint !== expected.fingerprint || assistant.id !== expected.assistantId)) {
        return
      }

      if (lastTurnFailed(messages)) return
      if (state.lastAssistantMessageId === assistant.id) return

      if (hasRealUserMessageAfterLastContinue(messages, cfg.message)) {
        state.consecutiveCount = 0
      }
      if (state.consecutiveCount >= cfg.max_consecutive) return

      const now = Date.now()
      if (state.lastInjectedAt !== undefined && now - state.lastInjectedAt < cfg.cooldown_ms) {
        const remaining = cfg.cooldown_ms - (now - state.lastInjectedAt)
        if (state.deferredTimer) clearTimeout(state.deferredTimer)
        state.deferredTimer = setTimeout(() => {
          state.deferredTimer = undefined
          void attemptContinue(sessionID, getConfig(), {
            fingerprint,
            assistantId: assistant.id as string,
          }).catch((error) => console.error("[auto-continue] deferred continue failed:", error))
        }, remaining)
        return
      }

      state.inFlight = true
      try {
        await ctx.session.prompt({ sessionID, text: cfg.message })
        state.lastAssistantMessageId = assistant.id
        state.consecutiveCount += 1
        state.lastInjectedAt = Date.now()
      } catch (error) {
        console.error("[auto-continue] failed to send continuation prompt:", error)
      } finally {
        state.inFlight = false
      }
    }

    async function onIdle(sessionID: string) {
      const cfg = getConfig()
      if (!cfg.enabled) return
      const state = getState(sessionID)
      if (state.deferredTimer) {
        clearTimeout(state.deferredTimer)
        state.deferredTimer = undefined
      }
      await attemptContinue(sessionID, cfg)
    }

    async function notify(sessionID: string, text: string, description: string) {
      try {
        await ctx.session.synthetic({
          sessionID,
          text,
          description,
          resume: false,
        })
      } catch (error) {
        console.error("[auto-continue] failed to write command feedback:", error)
      }
    }

    function statusText(): string {
      const cfg = getConfig()
      const { source } = fileConfig()
      const location = source ? `config file: ${source}` : "defaults (no config file)"
      return `Auto-continue is ${cfg.enabled ? "ON" : "OFF"}. Trigger: "${cfg.message}", cooldown: ${cfg.cooldown_ms}ms, max consecutive: ${cfg.max_consecutive}. (${location})`
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "auto-continue",
        description: "Control auto-continue: /auto-continue on | off | status (aliases: start, stop)",
        execute: async ({ sessionID, prompt }) => {
          const arg = String(prompt?.text ?? "").trim().toLowerCase()

          if (arg === "" || arg === "status") {
            await notify(sessionID, statusText(), "Auto-continue status")
            return
          }

          if (arg === "on" || arg === "start" || arg === "enable" || arg === "1" || arg === "true") {
            runtimeEnabled = true
            const result = writeEnabled(true)
            runtimeEnabled = true
            if (!result.ok) {
              console.error("[auto-continue] could not persist enabled=true:", result.error)
            }
            await notify(
              sessionID,
              result.ok
                ? `${statusText()} Saved to ${result.path}.`
                : `${statusText()} (Warning: could not save config to ${result.path}.)`,
              "Auto-continue: ON",
            )
            return
          }

          if (arg === "off" || arg === "stop" || arg === "disable" || arg === "0" || arg === "false") {
            runtimeEnabled = false
            clearDeferredTimers()
            const result = writeEnabled(false)
            if (!result.ok) {
              console.error("[auto-continue] could not persist enabled=false:", result.error)
            }
            await notify(
              sessionID,
              result.ok
                ? `${statusText()} Saved to ${result.path}.`
                : `${statusText()} (Warning: could not save config to ${result.path}.)`,
              "Auto-continue: OFF",
            )
            return
          }

          await notify(
            sessionID,
            `Unknown option "${arg}". Usage: /auto-continue on | off | status`,
            "Auto-continue usage",
          )
        },
      })
    })

    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.execution.succeeded", "session.deleted"],
          signal: controller.signal,
        })) {
          const sessionID = event.data?.sessionID
          if (!sessionID) continue
          if (event.type === "session.deleted") {
            cleanupSession(sessionID)
            continue
          }
          if (event.type === "session.execution.succeeded") {
            if (!(await belongsToThisProject(sessionID))) continue
            await onIdle(sessionID)
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error("[auto-continue] event subscription ended:", error)
        }
      }
    })()

    return () => {
      controller.abort()
      clearDeferredTimers()
    }
  },
})
