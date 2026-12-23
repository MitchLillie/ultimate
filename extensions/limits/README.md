Shows how much of your Claude Code and Codex subscription limits is used, and today's OpenRouter spend, in one status-line chip with a popover per service.

## How it works

- **Claude Code:** every Claude Code answer already carries Claude Code's rate-limit reading (the `claude-code.rate-limit` diagnostic, its `unifiedWindows`). An `afterResponse` hook keeps the newest one; nothing extra is requested.
- **Codex:** when the host opens, after a Codex answer, and every 10 minutes while the host runs, it reads `chatgpt.com/backend-api/wham/usage` with the ChatGPT login, as the Codex CLI does, at most every 10 minutes. The token is used in memory only. A failed read keeps the last windows and notes the error.
- **OpenRouter:** when the host opens and every 10 minutes while the host runs, it reads `openrouter.ai/api/v1/key` with the `openrouter` login, at most every 10 minutes. `data.usage_daily` is the key's spend in USD for the current UTC day, resetting at 00:00 UTC; it covers every app using that key, not only Ultimate. No login, no row. The key is used in memory only, and a failed read keeps the last spend and notes the error.
- Readings live in the `limits.state` document on conversation 1, so every open page updates at once. The Codex and OpenRouter reads run on a timer, each under its own 10-minute claim; a crash loses at most one reading, which the next tick takes again.

## The chip

`statusline.right`, behind ⋯ on a phone. It shows each subscription that has a reading side by side, as its mark and the highest share used across its windows (a window past its reset is left out), then OpenRouter's mark and today's spend in a neutral colour. Each subscription is coloured on its own: warning from 80 %, error from 95 % or a window that is limited. A reading dims once it is older than 6 hours. No chip until a subscription has a window or OpenRouter has a spend reading.

The popover lists each subscription with its plan and the age of its reading, and each window (weekly first, then five hours) as a bar with its reset time; OpenRouter's section shows today's spend (UTC day, resets at 00:00 UTC) and its age. Each section's header is a link, opened in a new tab: Claude Code to `claude.ai/settings/usage`, Codex to `chatgpt.com/settings/usage`, OpenRouter to `openrouter.ai/activity`.

The Claude, OpenAI and OpenRouter marks are from Simple Icons (CC0).
