Shows how much of your Claude Code and Codex subscription limits is used, in one status-line chip with a popover per subscription.

## How it works

- **Claude Code:** every Claude Code answer already carries Claude Code's rate-limit reading (the `claude-code.rate-limit` diagnostic, its `unifiedWindows`). An `afterResponse` hook keeps the newest one; nothing extra is requested.
- **Codex:** when the host opens, after a Codex answer, and every 10 minutes while the host runs, it reads `chatgpt.com/backend-api/wham/usage` with the ChatGPT login, as the Codex CLI does, at most every 10 minutes. The token is used in memory only. A failed read keeps the last windows and notes the error.
- Readings live in the `limits.state` document on conversation 1, so every open page updates at once. Only the Codex read runs on a timer, sharing the 10-minute limit with the other triggers; a crash loses at most one reading, which the next answer or tick takes again.

## The chip

`statusline.right`, behind ⋯ on a phone. It shows each subscription that has a reading side by side, as its mark and the highest share used across its windows (a window past its reset is left out). Each is coloured on its own: warning from 80 %, error from 95 % or a window that is limited. A subscription dims once its reading is older than 6 hours. No chip until a reading with windows exists. The popover lists each subscription with its plan and the age of its reading, and each window (weekly first, then five hours) as a bar with its reset time.

The Claude and OpenAI marks are from Simple Icons (CC0).
