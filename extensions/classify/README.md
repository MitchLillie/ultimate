Lets scripts and other extensions ask TypeSafe's Jev model quick, inexpensive questions using your existing OpenRouter login or a direct TypeSafe key.

Classify is off by default. Enable `classify` and sign in to OpenRouter; no separate secret or `secrets` extension is needed. **State and questions, including any transcript excerpts, leave the machine.**

## Endpoint and key

Classify uses Pi's `openrouter` provider first. It selects `typesafe/jev-1.16` ($0.021 per million input tokens) when listed in the classifier catalog, otherwise `typesafe/jev-1.14` ($0.042); Pi 1.11's bundled catalog lists both. Output is free. The service and prompt use the same pin, not a moving alias; confidence thresholds can vary by version. Requests go to `https://openrouter.ai/api/v1/systemone` by default.

If neither pin is listed or OpenRouter has no key, Classify uses Pi's `typesafe` provider with `jev-1.14.0` ($0.042 per million input tokens) at `https://api.typesafe.ai/v1/systemone`. It never switches providers after a request fails. For direct access, use a [TypeSafe key](https://console.typesafe.ai/keys) in Pi or set `TYPESAFE_API_KEY` in the environment or the Secrets panel (⌘K → Secrets). The stored secret is optional, checked on every request when Pi has no direct key.

Pi resolves provider credentials, including `auth.json` and `models.json` keys. To use a proxy, set the provider's `baseUrl` in `~/.pi/agent/models.json`; requests go to `<baseUrl>/systemone`. For example:

```json
{
  "providers": {
    "openrouter": { "baseUrl": "https://proxy.example.com/router/v1", "apiKey": "$MY_PROXY_KEY" }
  }
}
```

## Scripts

Use the provider and pin in the `classify` prompt section, for example `models.classify({ provider: 'openrouter', id: 'typesafe/jev-1.16' }, { state, questions })` in codemode, and branch on the answer's choice or probabilities. Pi runs up to four model calls at once. Codemode caps a script at 1,000 `models.*` calls, whatever the provider and including after a restart, and ends its result with a usage line (completed calls, input tokens, estimated cost). For runs longer than 60 seconds, set `// @options: {"timeout_ms": 600000}` on the first line; see `extensions/codemode/README.md`.

A 401 (rejected key), 402 (out of credits) or 403 (forbidden) pauses both script and service calls for that key for 15 minutes. The pause survives a restart: the root conversation's `classify.pause` document keeps `{ keyId, status, until }`, where `keyId` is the first 16 hex characters of the key's SHA-256, never the key or the response body; the paused error is rebuilt from the status. Calls during the pause fail without sending a request; `paused(signal)` tells an advisory caller (recall) to skip its call instead of recording a failed one. Changing the key lets requests proceed immediately.

## Service contract

Import `ClassifyApi` from `api.ts`, then call `host.want(ClassifyApi)` at call time. A disabled provider returns `undefined`.

`ask({ state, questions }, signal)` accepts JSON state and a map of typed questions:

- `choice`: JSON `instructions` and a `criteria` map of option → JSON description (or null). Answers contain `choice`, `confidence` and `probabilities`.
- `noul`: JSON `instructions` and optional `criteria` with `true` / `false` descriptions. Answers contain `noul`, a probability from 0 to 1.
  `noul` is only this service's name: in codemode, `models.classify` takes `type: 'bool'` and answers with `probability`.
- `score`: JSON `instructions` and an ordered array of JSON level descriptions in `criteria`. Answers contain `score`, `confidence`, `probabilities` and `legend`.

The result is `{ model, answers, usage: { inputTokens } }`; each answer is discriminated by `type`. The exported types are `ClassifyQuestion`, `ClassifyAnswer`, `ClassifyResult` and `ClassifyService`.

Calls forward the supplied abort signal and throw on a missing key, HTTP failure or malformed response envelope / missing or mismatched answer type. There are no retries or caching. Callers are responsible for durable memoization.
