# openrouter-tracker

OpenRouter 模型價格與限時測試模型的自動追蹤雷達。GitHub Actions 名義上每 30 分鐘
（實際常延遲數小時，**不要宣稱即時**）抓一次公開目錄，比對快照、記錄事件、
在值得注意的狀態變化時推 Discord，並產出性價比 Agent 路由表。

本 repo 只做「感測」：不註冊 OpenRouter 帳號、不領 API Key、不呼叫任何模型、
不判斷資料政策真偽、也不推薦「該不該用」。

## 分工模式：tracker 是感測器，素素是分析師

| | tracker（本 repo） | 素素（分析師） |
|---|---|---|
| 工作 | 確定性、便宜、常開：抓目錄、比對、機械式分類、狀態式警報、路由表 | 需要判斷與查證：交叉確認官方頁/公告、期限與資料政策、值不值得試、用在哪、風險 |
| 輸出 | `snapshot.json`、`change_history.json`、`alert_state.json`、`routing.json`、Discord 機器訊號 | 個人化通知、每週性價比摘要、路由決策建議 |
| 不做 | 不判斷政策真偽、不推薦、不註冊、不呼叫模型 | 不重複維護另一份價格歷史，以 repo 事件為單一真相來源 |

故障互補：tracker 掛掉或排程延遲時，由素素的定期檢查發現資料過期並提醒；
素素離線時 Discord 機器訊號照常推，不漏事件，只是沒有查證與建議。
OpenRouter 回 HTTP 429 時兩邊都停下不重試，等人工決定。

## 檔案結構

```
tracker.js                        主程式（Node 20，無外部依賴，CommonJS）
registry.json                     人工標記：限時免費期限、資料政策、watchlist
alert_state.json                  警報去重狀態（price_state / regime_stopped /
                                  expiry_alerted / stealth_entries），workflow 一併 commit
snapshot.json                     最新模型快照（workflow 產生/更新）
change_history.json               事件歷史，新到舊，上限 20,000 筆（workflow 產生/更新）
routing.json                      性價比路由表（workflow 產生/更新）
tests/run.js                      合成 fixture 單元測試（node tests/run.js）
.github/workflows/tracker.yml     排程：cron */30 + workflow_dispatch
```

### 資料格式（與舊版相容）

- `snapshot.json`：`{savedAt, timestamp, models: {id: {...}}}`。模型保留舊欄位
  （`id, name, created, prompt_price, completion_price, context_length, modalities,
  description, last_updated, last_updated_str, last_change_reason, first_seen`，
  價格為每 token 美元），新增 `expiration_date, description_hash`（sha256）、
  `input_modalities, output_modalities, supported_parameters, pricing`（完整物件）、
  `canonical_slug, top_provider, tags, is_free, provider`。
  `last_updated` 只在實質變動（價格/到期/描述/context/alias）或新模型時更新。
- `change_history.json`：事件陣列（新到舊），欄位
  `id, timestamp, timeStr, modelId, modelName, provider, changeType, field,
  fieldName, oldVal, newVal, diffStr, percentStr, tags`；
  價格的 `oldVal/newVal` 為 `"$x.xxxx"` 每百萬 tokens 字串。
  事件類型：`NEW_MODEL, REMOVED, PRICE_HIKE, PRICE_DROP, EXPIRATION_CHANGE,
  DESCRIPTION_CHANGE, CONTEXT_CHANGE, ALIAS_CHANGE, STEALTH_NEW,
  STEALTH_REVEALED_OR_ENDED, LIMITED_FREE_NEW, LIMITED_FREE_ENDED`。
- `routing.json`：`{generated_at, tasks: {classification_summary, chat, coding,
  long_agent, decision_scoring}}`，每任務 `{free, paid, schedule_advice}`，
  免費與付費分開、各前 3 名、依價格排序。每筆含 `model_id, name,
  prompt_per_m, completion_per_m, context_length, tools, price_state,
  median_14d_prompt_per_m, quality_score, quality_note`。
  **`quality_score` 一律 `null`（未評測）**——不用價格冒充性價比，
  品質分數需有來源或實測後才填。

### 追蹤範圍

抓 `https://openrouter.ai/api/v1/models?output_modalities=all` 完整清單，
但只追蹤輸出含 text 或決策類（decision）的模型；純 image/video/audio
輸出排除，避免假零價格。`langchain/raven-1` 這類決策模型即使
`output_modalities` 為空也涵蓋。另抓 `https://openrouter.ai/stealth`
目錄頁（HTML 容錯解析）與 Models API 交叉確認。

「免費」的定義嚴格：`pricing` 所有數值欄位（prompt/completion/image/
request/web_search/internal_reasoning 等）皆為 0 才算免費；
任一非零即非免費，即使 id 以 `:free` 結尾。

## 分類定義（tags）

| tag | 定義 |
|---|---|
| `stealth` | id 以 `stealth/` 開頭的匿名預覽模型 |
| `preview` / `beta` / `alpha` / `experimental` | id/name/canonical 含該關鍵字（token 比對），或描述有「beta version」「in beta」「(preview)」等強搭配；一般敘述中的普通字不算 |
| `limited-free` | 免費且（registry 標記、或有 `expiration_date`/`free_until`、或描述含 limited time free / free until 等、或屬 data-exchange） |
| `data-exchange` | registry 標記，或描述出現 traces/feedback/data 換訓練等交換語意（只提 trained on 不算） |
| `regular-free` | `:free` 或全零價且非限時免費、非 stealth 的常態免費 |
| `alias` | id 以 `~` 開頭（如 `~vendor/model-latest`），底層可能切換，`canonical_slug` 變化記 `ALIAS_CHANGE` |
| `batch` | id 含 `:batch` 或 batch 關鍵字 |
| `watchlist` | registry 的 `watchlist` 陣列或該模型 `watchlist: true` |
| `decision` | 決策評分類（raven-1、輸出 decision、描述 decision scoring、或 registry 標記），供 routing 使用 |

人工標記放在 `registry.json`，例如 raven-1 免費至 2027-01-01T00:00:00Z、
INTELLECT-4 free 以 traces 換免費。registry tags 會併入自動分類；
資料政策文字只是備註，呼叫前仍須再確認供應商文件。

## 警報規則（Discord）

只推「狀態變化」，日常跳價不推：

- **stealth 新增 / 揭曉或結束**、**限時免費新增 / 結束**
- **watchlist 下架**；`REMOVED` 且 tags 含 stealth / limited-free / watchlist
- **進入低價**：近 14 天 prompt 價格分佈中，狀態由 mid/high 轉為 low
  （<=25 百分位）才推；狀態存 `alert_state.json` 的 `price_state` 去重
- **兩態規律停止**：近 30 天 distinct 價位 <=3、變動事件 >=6、
  最後一次變動超過 72 小時且現價停在高價位（>=75 百分位）；
  `regime_stopped` 去重，恢復變動後清除
- **到期前 48 小時**：`expiration_date` 或 registry `free_until`；
  `expiry_alerted` 以「模型+到期時刻」去重

不警報：常態免費（regular-free）新增/移除、一般模型下架、
日常 `PRICE_HIKE` / `PRICE_DROP` 本身。

一次警報超過推播上限（預設 3 則訊息、每則 10 embeds）時改發一則摘要
（列前 10 筆 + 總數），不靜默截斷。

舊行為相容：repo variable `ONLY_HIKES=1` 時額外推播價格上漲事件；
預設（未設定或非 1）不推。Webhook 用 secret `DISCORD_WEBHOOK_URL`。

## 可靠性

- schema 驗證 Models API 回應；空清單或格式異常直接停止，避免誤報全體下架
- 有限重試 + 指數 backoff；**HTTP 429 立即停止且不重試**
- Stealth 目錄抓取失敗（非 429）時沿用上一輪條目，避免誤報「結束」
- 原子寫入（tmp + rename）；內容沒變不寫檔，避免只因 timestamp 就 commit
  （snapshot 超過 6 小時未更新仍寫一次，保留新鮮度訊號）
- `change_history.json` 上限 20,000 筆
- workflow 有 concurrency group 防重疊（排隊不取消），
  commit `snapshot.json change_history.json alert_state.json routing.json`
- 所有顯示時間使用 Asia/Taipei

## Dry-run 與本機執行

```bash
node --check tracker.js     # 語法檢查
node tests/run.js           # 單元測試（合成 fixture，不連網）
DRY_RUN=1 node tracker.js   # dry-run：抓資料並印摘要，不推 Discord、不寫檔
node tracker.js --dry-run   # 同上
node tracker.js             # 正式執行（需 DISCORD_WEBHOOK_URL 才推播）
```

`tracker.js` 被 `require` 時不執行 main，純函式
（`classifyModel, isTrackableModel, isFreeModel, normalizeModel,
diffSnapshots, median, priceState, decideAlerts, buildDiscordMessages,
buildRouting, parseStealthHtml, fetchWithRetry`）可直接單元測試。
`decideAlerts` / `buildRouting` 的 history 同時接受兩種形狀：
價格點 map `{modelId: [{timestamp, prompt_price, ...}]}`，或
`change_history` 事件陣列（prompt 價格點取 `field='prompt_price'`
事件的 `newVal` 解析）。

## 資料限制（讀數據前先知道）

- **偵測時間 ≠ 切換時間**：事件時間是 tracker 抓到的時刻，
  實際價格/上下架切換可能早數小時（排程延遲）。夜間低價等規律分析
  須把這點算進去。
- **Stealth 目錄存在 ≠ 仍可呼叫**：須與 Models API 交叉確認模型是否
  仍在公開目錄、價格與描述是否已揭曉。
- **別名底層可能切換**：`~latest` 類 alias 的實際模型與價格可能無預警
  改變；routing 不推薦 alias / batch / stealth。
- **描述關鍵字分類是機械式的**：limited-free / data-exchange 的文字
  偵測可能漏判或誤判，重要模型請在 `registry.json` 人工標記，
  資料政策（ZDR、traces 訓練等）呼叫前再查供應商文件。
- **價格是目錄價**：實際供應端點價格可能不同（折扣端點進出會造成
  跳動）；本 repo 未抓 provider endpoints。
- **品質未評測**：routing 只依價格/上下文/工具/期限排序，
  `quality_score: null`，不要把便宜當成好用。
- 舊 snapshot 缺新欄位時，缺欄位視為未知，不誤報描述/到期/別名變化；
  升級後第一輪會補齊新欄位。
