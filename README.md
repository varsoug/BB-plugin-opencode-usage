# OpenCode Usage

Open the **OpenCode Usage** button (with the OpenCode icon) in the bb sidebar footer to see which free OpenCode Zen models accepted a recent request, which were rate limited and when bb will check again. Each row carries a source badge: `OpenCode` when a newer local signal set the state, `Probe` when an anonymous check did. Refresh runs a new check at most once per minute. Opening the panel reads cached results.

## Install locally

Use Node.js 22.13 or newer (required for `node:sqlite`) and bb with the sidebar footer disclosure API.

```sh
npm ci
npm run typecheck
npm test
bb plugin build
bb plugin install . --yes
bb opencode-usage status --json
```

## How checks work

The plugin reads the [OpenCode model catalog](https://opencode.ai/inference/v1/models) and sends a small fixed test request from the bb server. It never includes project files, chat history or account credentials. No API key is read or transmitted, and no chat text is sent; the request body is a fixed test prompt. Checks run without creating a thread, even with the panel closed. They can consume free requests. Disable the plugin to stop them.

| Last result | Next automatic check |
| --- | --- |
| Available | In one hour |
| Limited | At the server's retry time, otherwise after six hours |
| Unknown | In 15 minutes |

Change `limitedFallbackMinutes` in plugin settings to adjust the six-hour fallback. OpenCode has no documented universal six-hour reset. A valid `retry-after-ms` header takes precedence over `Retry-After`; seconds and HTTP-date values remain supported, and negative delays are clamped to the current time. A successful follow-up confirms that requests work again. The monitor records when it detected a limit, which can be later than the request that exhausted it. A manual refresh respects a future retry window and skips models still inside it.

Only service-provided request counts are shown as remaining quota. The [model documentation](https://opencode.ai/docs/console/models/) lists context lengths and prices separately. Context length cannot tell you how many free requests remain. `24h · N replies` and `24h · N requests` are local activity, not quotas.

Anonymous checks reflect the bb server's network and can differ from signed-in sessions, other machines or the OpenCode client. A refused anonymous `FreeUsageLimitError` remains `limited`, but the plugin reports that quota exhaustion and OpenCode-client validation are indistinguishable from that probe; it does not claim confirmed quota exhaustion. A network failure leaves availability uncertain. Use `bb opencode-usage status` for a text summary or add `--json` for the cached timestamps in Unix milliseconds.

## Local OpenCode activity

The `localActivity` setting is a boolean that defaults to `true`. Turn it off in plugin settings to stop reading local data. When enabled, the plugin opens the OpenCode v2 SQLite database on the bb server in read-only mode, looking first at `OPENCODE_DB`, then (when `OPENCODE_DB` is unset) at `$HOME/.bb/opencode.db` if it exists, and then at the XDG data path (`$XDG_DATA_HOME/opencode/opencode.db`, otherwise `~/.local/share/opencode/opencode.db`). It reads about once a minute while the plugin is running. Nothing is written to the database and nothing from it is transmitted.

For each model, `local24h` counts successful assistant replies in the last 24 hours. The separate `localRequests24h` counts every v2 `step-finish` generation step joined to parent message provider, model and completion metadata, so tool continuations and qualifying compaction requests are included. Copies imported before a fork's creation boundary are excluded using `session_v2.fork_session_id` and `time_created`. Older databases without the required request tables or columns return an unknown request count rather than zero.

Both counts are lower-bound local activity, never a service quota. They use a rolling window, not a reset guaranteed at midnight or any fixed UTC time, and cannot include activity stored only elsewhere. Do not assume one model's count or limit says anything about another model.

A newer successful reply, or a local 429 carrying `retryAfterMs`, can update the displayed status and push the next probe further out. Local `provider.free-limit` and `provider.rate-limit` errors appear as `Free limit` and `Rate limit`; a bare legacy numeric 429 is `Rate limit unconfirmed`. Typed auth, internal, quota, invalid-request and aborted errors are not classified as free/rate limits. A local signal only wins when it is newer than the last check. A local success does not clear an active limited retry/reset window until that window passes or an anonymous probe confirms recovery, so ongoing local replies cannot flip a freshly limited model back to available. Anonymous checks still run when a model is due and has no newer local signal, so a limited model can still be probed after its retry window.

## Caveats and credits

- Go plugins in bb can expose subscription state from their own runtime. This plugin reads only the anonymous OpenCode endpoints and the local OpenCode v2 database described above; it does not read Go plugin state. `yarovlas/bb-plugin-opencode-usage` is a GitHub source for a different Go plugin that provides subscription data, not this plugin's marketplace listing. This local plugin uses the id `opencode-usage` (its skill and `bb opencode-usage` command), is installed from the local path above, and is not listed on the bb marketplace under `opencode-usage`; it does not provide that Go plugin's subscription data.
- Anonymous probes come from the bb server's network. Local signals come from the OpenCode v2 database on that server. Neither is a promise about a different machine, a signed-in session or the OpenCode client.
- There is no guaranteed UTC reset and no cross-model assumption: retry times and 24-hour counts apply only to the model they were observed for.

Research inspiration: [thelabcorner/opencode-zen-fut-api](https://github.com/thelabcorner/opencode-zen-fut-api). UX references: [startsevdev/bb-plugin-usage-and-limits](https://github.com/startsevdev/bb-plugin-usage-and-limits) and [xaibu9/bb-plugin-fuel](https://github.com/xaibu9/bb-plugin-fuel).
