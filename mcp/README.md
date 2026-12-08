# Planetarium 編輯器的 MCP 伺服器

讓 AI 代理(Claude Code 或其他支援 MCP 的程式)在一個專案資料夾裡建立、修改、檢查、預覽和匯出桌布包，
也能連到開著的編輯器，直接操作畫面上的圖層，或對內建 AI 助手下指令。
`server.mjs` 是單一檔案，只需要 Node.js 18 以上，不用安裝任何套件。

桌面版安裝檔(0.3.0 起)會把它裝在程式資料夾的 `mcp\server.mjs`
(預設是 `%LOCALAPPDATA%\Planetarium Editor\mcp\server.mjs`)。編輯器的「外部代理」對話框會顯示完整的註冊指令，可以直接複製。

## 架構

- **MCP 伺服器，走 stdio**:代理把 `server.mjs` 當子程序啟動，用標準輸入輸出交換 JSON-RPC。
  伺服器本身不監聽任何網路埠。
- **直接操作資料夾裡的桌布包**(格式見 [../../docs/PACK_FORMAT.md](https://github.com/EntropicRegression/planetarium/blob/main/docs/PACK_FORMAT.md)),
  不經過編輯器頁面，所以**編輯器不需要開著**。做好的包可以在編輯器用「開啟專案」打開、在手機 App 匯入，或交給桌面播放器。
- **檢查與預覽用播放器 0.3.0**:`validate_pack` 在 Node 裡直接執行 `../js/vendor/planetarium-player.js` 的成本檢查。
  `render_preview` 只在畫圖的那幾秒，於 127.0.0.1 的隨機埠開一個暫時伺服器，路徑前面還有一段隨機代碼，
  只提供播放器和那一個包的檔案；再用無頭 Chrome 或 Edge 畫一格，截圖回傳。
- **連到開著的編輯器(`editor_*` 工具)**:網頁不能監聽，所以反過來由編輯器頁面連到伺服器。
  代理呼叫 `editor_connect` 時，伺服器才在 127.0.0.1:8767 開一個橋接埠;
  編輯器在「外部代理」對話框勾選「允許外部代理連線」後顯示一組配對碼(例如 `K7Q-4ZP`),並持續嘗試連線;
  配對碼相符才會配對。之後指令經由頁面的長輪詢(long poll)送過去，在頁面裡用和內建助手相同的工具執行。

## 工具

路徑一律相對於專案資料夾。圖層編號是 `manifest.layers` 裡的位置，從 0 開始。

| 工具 | 輸入 | 輸出 |
|---|---|---|
| `list_packs` | 無 | `{ root, packs: [{ pack, name, layers, canvas }] }`:往下最多找 3 層 |
| `read_pack` | `pack` | `{ manifest, files: [{ path, bytes }] }` |
| `create_pack` | `pack`、`name`、`canvas?`、`parallax?` | `{ manifest }`。資料夾已存在且不是空的就拒絕 |
| `add_layer` | `pack`、`type`(image / video / shader)、`depth?`、`src?`、`copy_from?`、`glsl?`、`options?` | `{ index, layer, cost }`。shader 先過成本檢查才寫入;圖片和影片用 `copy_from` 從專案資料夾複製進包 |
| `update_layer` | `pack`、`index`、`depth?`、`options?`(值設為 null 會刪掉該鍵)、`glsl?` | `{ layer, cost }` |
| `remove_layer` | `pack`、`index`、`delete_file?` | `{ removed, deleted }`。檔案只有在沒有其他圖層使用時才會刪除 |
| `set_manifest` | `pack`、`name?`、`canvas?`、`parallax?`、`params?`(設為 null 會刪掉) | `{ manifest }` |
| `validate_pack` | `pack` | `{ ok, errors, warnings, shaders: [{ worstIterations, ratio, overBudget }], player, limits }` |
| `render_preview` | `pack`、`width?`、`height?`、`time?`、`tilt_x?`、`tilt_y?` | PNG 圖片，加上 `{ warnings, layers }`(shader 編譯錯誤會在 warnings 裡) |
| `export_pack` | `pack`、`output?`(預設 `exports/<資料夾名>.zip`)、`overwrite?` | `{ output, bytes, files, warnings }`。有錯誤就不匯出;zip 會附上 `NOTICE.md`(GPL-3.0 聲明和原始碼連結) |

連到開著的編輯器:

| 工具 | 輸入 | 輸出 |
|---|---|---|
| `editor_connect` | `code`(編輯器顯示的配對碼)、`timeout_sec?`(預設 60) | `{ connected, port, editor }`,editor 是場景摘要 |
| `editor_status` | 無 | `{ connected, editor: { name, canvas, layers, prompts_allowed, assistant_ready, assistant_busy } }` |
| `editor_tools` | 無 | `{ tools: [{ name, description, parameters }] }`:內建助手的工具(get_scene、set_scene、add_svg_layer、add_shader_layer、view_canvas…) |
| `editor_tool` | `name`、`input?` | 該工具的結果;`view_canvas` 會回傳圖片。輸入先用同一套 schema 檢查 |
| `editor_prompt` | `text`、`timeout_sec?`(預設 600) | 對內建 AI 助手下指令，等它做完:`{ ok, replies, tools, notices, error, scene }`。逾時則回 `{ running: true }` |
| `editor_prompt_result` | 無 | 上一個 `editor_prompt` 的結果;還在跑時回 `{ running: true, seconds }` |
| `editor_open_pack` | `pack` | 把專案資料夾裡的包開進編輯器(會取代目前的場景):`{ notes, scene }` |
| `editor_save_pack` | `output?`(.zip)、`pack?`(新的或空的資料夾)、`overwrite?` | 把編輯器的場景存進專案資料夾:`{ output, pack, check, bytes, scene }`,`check` 是 `validate_pack` 的結果 |
| `editor_disconnect` | 無 | `{ disconnected }`,並關閉橋接埠 |

`validate_pack` 檢查的項目:

- manifest 的欄位;
- 每個引用的檔案(圖層、channels、sprites)都存在，而且在包裡面;
- 包裡只有 JSON、GLSL 文字、圖片和影片，沒有 `.js` 或其他程式;
- 每個 shader 的進入點，以及播放器的成本檢查:while / do 迴圈直接拒絕;每像素超過 1024 次會降低解析度;超過預算 64 倍會被停用。

shader 是否能編譯，只有 `render_preview` 才知道，因為要有 GPU。

## 安全

- **專案資料夾是唯一的範圍**:讀、寫、刪除都限制在 `--root` 指定的資料夾裡。以下路徑一律拒絕:
  - 含 `..` 的路徑；
  - 絕對路徑、磁碟代號開頭的路徑;
  - 含 `:` 的路徑(Windows 的替代資料流);
  - 經由符號連結或 junction 通到外面的路徑。
- 桌布包只能有資料，不能帶程式碼。
- 唯一會開網路埠的是 `render_preview`:只綁 127.0.0.1,用隨機埠和隨機代碼，畫完立刻關閉;瀏覽器用暫時的設定檔，畫完刪除。
- 沒有任何金鑰：伺服器不讀、不存、也不需要 API 金鑰，沒有工具可以讀取編輯器的設定或金鑰。
- 沒有刪除整個包或任意檔案的工具。唯一的刪除是 `remove_layer` 的 `delete_file`,而且只限該圖層自己的檔案。
- 連到編輯器的部分:
  - 橋接埠只綁 127.0.0.1,只在代理呼叫 `editor_connect` 之後才開，`editor_disconnect` 或伺服器結束時關閉。
  - 只接受來自 127.0.0.1 / localhost 頁面(或本機檔案)的請求，其他網站的請求一律回 403。
  - 編輯器每次開啟時「允許外部代理連線」都是關的;勾選後才顯示配對碼，每次勾選都換一組，一組碼只能配對一次。
    沒有看到配對碼的程式或網頁無法連上編輯器。取消勾選或關閉頁面就會中斷連線。
  - 對內建助手下指令要另外勾選「也允許它對內建 AI 助手下指令」。助手在頁面裡用使用者自己的模型與金鑰執行(費用算在使用者帳號),
    代理只收到回覆、用過的工具和錯誤訊息，拿不到金鑰或 AI 設定。
  - `editor_save_pack` 寫入的位置一樣受專案資料夾限制，zip 裡的路徑也逐一檢查。

## 在 Claude Code 註冊

把下面的路徑換成你的位置。`--root` 是放桌布包的資料夾，代理只能動這個資料夾。

```bash
# 裝了桌面版編輯器時(路徑以「外部代理」對話框顯示的為準)
claude mcp add planetarium --scope user -- node "%LOCALAPPDATA%/Planetarium Editor/mcp/server.mjs" --root "C:/Users/<你>/Documents/wallpaper-packs"
# 從原始碼執行時
claude mcp add planetarium -- node "C:/Users/<你>/Desktop/wallpaperandroid/spatial-editor/mcp/server.mjs" --root "C:/Users/<你>/Documents/wallpaper-packs"
```

加上 `--scope user` 會在所有專案都能用;不加的話只在目前的專案。也可以寫進專案根目錄的 `.mcp.json`:

```json
{
  "mcpServers": {
    "planetarium": {
      "command": "node",
      "args": [
        "C:/Users/<你>/Desktop/wallpaperandroid/spatial-editor/mcp/server.mjs",
        "--root",
        "C:/Users/<你>/Documents/wallpaper-packs"
      ]
    }
  }
}
```

註冊後在 Claude Code 裡用 `/mcp` 確認 `planetarium` 已連上，接著就能直接說，例如：
「在 packs/harbor 建一個 1920×1080 的電腦桌布，加上 art/sky.png 當背景和一層閃爍的星星，檢查後給我看預覽，再匯出。」

要讓代理操作開著的編輯器：在編輯器按「外部代理」,勾選「允許外部代理連線」,把顯示的配對碼告訴代理，例如：
「用配對碼 K7Q-4ZP 連到編輯器，看一下目前的畫面，把月亮移到右上角。」
想讓代理指揮內建 AI 助手，再勾選「也允許它對內建 AI 助手下指令」,例如：
「請編輯器的 AI 助手從零生成一張 16:9 的電腦桌布，做完存到 packs/desk 並檢查。」

`render_preview` 需要 Chrome 或 Edge;找不到時可以用環境變數 `PLANETARIUM_CHROME` 指定 Chromium 系瀏覽器的路徑。
8767 埠被占用時，用 `--bridge-port <埠>`(或環境變數 `PLANETARIUM_BRIDGE_PORT`)啟動伺服器，
並在編輯器網址加上 `?bridgePort=<埠>`(桌面版的註冊指令會自動帶上)。

## 測試

```bash
node tests/mcp.test.mjs          # SKIP_RENDER=1 可略過需要瀏覽器的預覽
node tests/bridge.test.mjs       # 需要 Chrome 或 Edge,沒有就略過
```

測試會在暫存資料夾模擬一個 MCP 客戶端，走完建立、加圖層、檢查、預覽、匯出的整個流程，
並檢查越界路徑、通到外面的 junction、包裡的腳本和成本檢查不通過的 shader 都會被拒絕。

`bridge.test.mjs` 用無頭瀏覽器開真正的編輯器頁面，內建助手換成腳本化的模擬模型(不連網、不用金鑰),
走完配對、呼叫工具、看畫面、對助手下指令、存包、開包和斷線，並檢查錯誤的配對碼、其他網站的請求、
未允許時下指令和不合法的工具輸入都會被拒絕。
