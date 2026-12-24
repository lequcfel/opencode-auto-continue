# opencode-auto-continue

An **OpenCode V2** plugin that automatically sends a continuation prompt (default: `continue`) when a top-level session finishes a turn, so long-running agent work can keep moving without you typing `continue` every time.

It is a V2 port of [hjzccc/opencode-auto-continue](https://github.com/hjzccc/opencode-auto-continue), with:

- V2 plugin API (`Plugin.define`, `session.execution.succeeded`), verified on OpenCode 2.6.7
- Slash commands to **start / stop / check status**
- Project scoping: each plugin instance only handles sessions in its own project
- Child sessions (**subagents**) are excluded — no runaway `continue` loops in subagent chats
- Cooldown + consecutive cap + snapshot check to avoid unwanted steering
- No API keys, no telemetry, no external network requests

---

## Requirements

- **OpenCode V2** (2.6.x). V1 plugin code does not run in V2.
- No extra npm/bun packages are required when loaded as a local plugin — `@opencode/plugin` is provided by the OpenCode runtime.

---

## Install

### Project-local (one project)

1. Copy `index.ts` and `package.json` into your project at:

   ```text
   <your-project>/.opencode/plugins/opencode-auto-continue/
   ├── index.ts
   └── package.json
   ```

2. Create `<your-project>/.opencode/auto-continue.json`:

   ```json
   {
     "enabled": true,
     "message": "continue",
     "cooldown_ms": 10000,
     "max_consecutive": 5
   }
   ```

3. OpenCode watches `.opencode/` and loads the plugin automatically. Use `/reload` if you want to force a reload.

### Global (all projects)

Copy the folder to your global config plugins directory:

```text
~/.config/opencode/plugins/opencode-auto-continue/
```

On Windows that is:

```text
C:\Users\<you>\.config\opencode\plugins\opencode-auto-continue\
```

Optionally add a global config at `~/.config/opencode/auto-continue.json`. A project-level `.opencode/auto-continue.json` always wins over the global file.

### Explicit `plugins` entry (optional)

Instead of auto-discovery, you can add the folder to `opencode.json(c)`:

```jsonc
{
  "plugins": [
    "./opencode-auto-continue"
  ]
}
```

Relative paths resolve from the config file containing the entry, and must point to a directory.

---

## Configuration

Config file: `.opencode/auto-continue.json` or `.opencode/auto-continue.jsonc` in the project root, or `~/.config/opencode/auto-continue.json(c)` globally. JSONC comments are supported.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `false` | Must be explicitly enabled. |
| `message` | `string` | `"continue"` | Text injected as a user message. |
| `cooldown_ms` | `number` | `10000` | Minimum milliseconds between consecutive injections. If a turn finishes sooner, the next injection is deferred until the cooldown elapses and is cancelled if the session changed. |
| `max_consecutive` | `number` | `5` | Maximum automatic `continue` prompts in a row before stopping. Resets when you send a normal message. `0` disables auto-continuation. |

Example `.opencode/auto-continue.jsonc`:

```jsonc
{
  "enabled": true,
  "message": "continue",
  "cooldown_ms": 10000,
  "max_consecutive": 5
}
```

---

## Start / stop commands

Inside a session in that project:

```text
/auto-continue on
/auto-continue off
/auto-continue status
```

Aliases for `on` / `off`: `start`, `stop`, `enable`, `disable`, `1`, `0`, `true`, `false`. Running `/auto-continue` with no argument shows status.

Toggling updates the runtime immediately and persists `enabled` to the effective config file (project file if one exists, otherwise the global file). A status note is written to the session transcript with `resume: false`, so it does not start an extra model turn.

---

## Behavior

- Listens to `session.execution.succeeded` (the V2 event stream on 2.6.7 does not deliver `session.idle` to plugin subscribers).
- Only handles **top-level sessions** belonging to the plugin's project (matched by project ID, with a directory fallback). Sessions with a `parentID` (subagent/child chats) are skipped.
- Reads the active session context, finds the last assistant message, and avoids continuing the same assistant turn twice.
- Skips turns whose last idle outcome is `failed` or `interrupted`, so it does not retry errors or override a stop.
- Sends the continuation via `ctx.session.prompt({ sessionID, text })`.
- Increments a per-session consecutive counter; a real (non-`continue`) user message resets it.
- Cleans up deferred timers on `session.deleted` and on plugin unload.

---

## Privacy / safety

- No API keys, tokens, credentials, or provider endpoints are included in this repository.
- Copying `auto-continue.example.json` to `.opencode/auto-continue.json` is optional; your real config stays in your own project or home directory.
- The plugin only reads/writes the auto-continue config file and calls the local OpenCode session APIs. It makes no outbound network requests and sends no telemetry.

Review `index.ts` before enabling if you want to verify this yourself.

---

## License

MIT. Based on the idea and reference implementation of [hjzccc/opencode-auto-continue](https://github.com/hjzccc/opencode-auto-continue) (MIT).
