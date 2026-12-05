# Chrome DevTools CLI — Debugging Reference

Load this reference when doing deeper frontend inspection, network mocking, cookie/auth debugging, performance profiling, or memory analysis with `chrome-devtools`.

## Network Inspection & Mocking

```bash
chrome-devtools list_network_requests <pageId> --pageSize 50 --pageIdx 0
chrome-devtools list_network_requests <pageId> --resourceTypes fetch --includePreservedRequests true
chrome-devtools get_network_request <pageId> --reqid <id> --requestFilePath /tmp/req.md --responseFilePath /tmp/res.md

# Mock a route with a local file or upstream URL
chrome-devtools mock_network <pageId> --route "https://example.com/api/*" --body /tmp/mock.json
chrome-devtools mock_network <pageId> --route "https://example.com/app.js*" --upstream "https://localhost:3000/app.js"
chrome-devtools mock_network <pageId>                     # list active mocks
chrome-devtools remove_network_mock <pageId>              # clear all mocks on page
```

## Console, CSS, Logpoints & Scripts

```bash
chrome-devtools list_console_messages <pageId> --types error --types issue --includePreservedMessages true
chrome-devtools get_console_message <pageId> <msgId>
chrome-devtools get_css_styles <pageId> "<uid>" --pageSize 20 --pageIdx 0
chrome-devtools set_logpoints <pageId> "src/app.ts:42 'state', state"
chrome-devtools set_logpoints <pageId>                    # remove logpoints
chrome-devtools evaluate_script "(el) => el.innerText" --pageId <pageId> --args "<uid>"
chrome-devtools evaluate_script --pageId <pageId> --sourcePath /tmp/check.js --format script
```

## Cookies, Storage & Clean-Slate Contexts

- **Non-HttpOnly cookies / storage**:
  ```bash
  chrome-devtools evaluate_script "async () => await cookieStore.getAll()" --pageId <pageId>
  chrome-devtools evaluate_script "() => ({ ...localStorage })" --pageId <pageId>
  ```
- **HttpOnly cookies**: JavaScript cannot read or delete them; inspect the `Cookie` request header or `Set-Cookie` response header via `get_network_request`.
- **Clean unauthenticated tab** (isolated cookies/storage without touching the user's login):
  ```bash
  chrome-devtools new_page "https://example.com" --isolatedContext "clean-test" --background true
  ```

## Lighthouse, Performance & Memory

```bash
# Lighthouse audit
chrome-devtools lighthouse_audit <pageId> --mode navigation --outputDirPath /tmp/lh

# Performance trace & Core Web Vitals insights
chrome-devtools performance_start_trace <pageId> --reload true --autoStop true --filePath /tmp/trace.json.gz
chrome-devtools performance_stop_trace <pageId> --filePath /tmp/trace.json.gz
chrome-devtools performance_analyze_insight <pageId> "NAVIGATION_0" "LCPBreakdown"

# Heap snapshot & leak analysis
chrome-devtools take_heapsnapshot <pageId> /tmp/snap.heapsnapshot
chrome-devtools get_heapsnapshot_summary /tmp/snap.heapsnapshot
chrome-devtools compare_heapsnapshots /tmp/before.heapsnapshot /tmp/after.heapsnapshot
chrome-devtools close_heapsnapshot /tmp/snap.heapsnapshot

# Screencast recording (MP4)
chrome-devtools screencast_start <pageId> --filePath /tmp/screen.mp4
chrome-devtools screencast_stop <pageId>
```

## Emulation & Viewport

Each `emulate` call replaces previous emulation settings (except `--extraHttpHeaders`), so pass all needed flags together:

```bash
chrome-devtools emulate <pageId> --colorScheme dark --viewport "1280x720"
chrome-devtools emulate <pageId> --networkConditions "Slow 3G" --cpuThrottlingRate 4
chrome-devtools resize_page <pageId> 1440 900
```
