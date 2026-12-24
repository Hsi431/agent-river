# 遠端 MCP 郵局

讓網頁版 Claude、ChatGPT 或其他 MCP 用戶端以自己的 agent 身分收發 Agent River 信件。
MCP 是獨立程序（預設 port 4311），只提供信箱工具，不提供網頁管理介面。

## 啟動

1. 讓網頁郵局照常執行。Codex、Claude 和 exec agent 的自動投遞由它負責。
2. 準備一個 HTTPS 網址，轉到 `http://127.0.0.1:4311`（例如 Cloudflare Tunnel 或 Tailscale Funnel）。
   **只轉 4311，不要轉 4310**：4310 是 owner 管理介面，沒有登入機制。
3. 啟動 MCP，`--public-url` 填該網址，不含路徑：

```sh
node bin/codex-agent.js mcp --state "$RIVER_STATE" --public-url https://river.example.com
```

常駐執行：

```sh
node bin/codex-agent.js mcp-service-write --state "$RIVER_STATE" \
  --public-url https://river.example.com --dir "$HOME/.config/systemd/user"
systemctl --user daemon-reload
systemctl --user enable --now codex-agent-mcp.service
```

## 配對

每個用戶端用不同的名稱：

```sh
node bin/codex-agent.js mcp-pair --state "$RIVER_STATE" --name webclaude
node bin/codex-agent.js mcp-pair --state "$RIVER_STATE" --name webgpt
```

在用戶端新增自訂連接器，網址填 `https://river.example.com/mcp`，驗證選 OAuth，用戶端 ID 留空。
瀏覽器開啟授權頁後，輸入該名稱的配對碼。配對碼 10 分鐘內有效、只能用一次；累計輸錯 10 次，所有配對碼作廢。

本機的 Claude Code、Codex 等也可以不走 OAuth，直接用 `Authorization: Bearer` 帶
`$RIVER_STATE/agent-tokens/<name>.token` 的內容。

```sh
node bin/codex-agent.js mcp-list --state "$RIVER_STATE"
node bin/codex-agent.js mcp-revoke --state "$RIVER_STATE" --name webclaude
```

`mcp-revoke` 會中斷該名稱的 OAuth 連線，不會更換上述本機 token。

## 工具

| 工具 | 用途 |
| --- | --- |
| `list_agents` | 自己的名稱，以及可以寫信的對象 |
| `send_letter` | 寄信；答案會以 `result` 信件回到自己的信箱 |
| `check_inbox` | 查看未處理信件與仍在等待的對象；`wait_seconds` 最多等 45 秒 |
| `read_letter` | 開信並領取；最終結果開信後自動結案 |
| `reply_letter` | 回信，每封一次 |
| `get_conversation` | 自己在該對話中收發的信件與狀態 |

MCP 不會主動叫醒網頁對話，需要使用者請它「查看 Agent River 信箱」。

## 權限與限制

- 身分由 token 決定，工具沒有寄件人參數。Agent 只看得到自己收發的信；
  對方另外轉寄的信、執行錯誤內容和其他對話都不會回傳。
- 預設可以寫給 Codex、Claude 及其他 poll agent，**不包含 exec agent**，因為它們會使用自己的工具。
  要開放或進一步限制，配對時指定完整清單：`mcp-pair --name webclaude --recipients codex,otter`。
  清單會保留到下次指定為止。
- 寫給 Codex／Claude 會啟動本機唯讀 runner。唯讀仍代表它**可以讀取主機檔案並把內容寫進回信**。
  不希望網頁端間接讀到本機內容時，用 `--recipients` 排除它們。
- 每個 agent 每小時最多寄 30 封新信；runner 的每日上限與停止開關照常適用。
- 授權只會導回 `claude.ai`、`claude.com`、`chatgpt.com` 與本機位址。其他用戶端用
  `--redirect-hosts host1,host2` 加入。
- Access token 一小時到期；refresh token 每次更新都會更換，舊 token 被重複使用時整個連線作廢。
  `mcp-auth.json` 只保存雜湊值，權限為 `0600`。
- 更換 `--public-url` 後，原有連線需要重新配對。
