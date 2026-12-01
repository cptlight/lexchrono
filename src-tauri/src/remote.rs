//! LAN remote control: a tiny HTTP server the presenter can open on a phone.
//!
//! The courtroom laptop starts a [`tiny_http`] server bound to `0.0.0.0:0` (the
//! OS picks a free port), exposes a token-protected mobile page and turns taps
//! into `remote-command` events for the main window:
//!
//! * `GET /?t=<token>` — mobile HTML page (dark theme, large buttons).
//! * `GET /state?t=<token>` — JSON `{"ok":true,"case":"<folder name>"}`.
//! * `GET /cmd?cmd=<command>&t=<token>` — whitelisted presentation command.
//!
//! Security model (documented because this opens a TCP port):
//!
//! * The URL contains a random 128-bit token, generated per session; every
//!   endpoint requires it. Comparison is constant-time-ish (XOR accumulator).
//! * The HTTP page is served on the local network only by convention/usability;
//!   the token is the actual access control. Do not use this on an untrusted
//!   network. `state` exposes only the case folder's **basename**, never paths.
//! * Only the fixed command whitelist is accepted; unknown commands are rejected
//!   with HTTP 400 and bad tokens with HTTP 403.
//! * The server stops when the presentation ends ([`remote_stop`]); the thread
//!   polls with a 300 ms timeout so shutdown is prompt and can never panic the
//!   app (malformed requests are answered, not unwrapped).

use std::{
    net::{IpAddr, Ipv4Addr},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Emitter};

/// Event emitted to the main window for every remote command.
const REMOTE_COMMAND_EVENT: &str = "remote-command";
/// Longest the server thread blocks before re-checking the stop flag.
const RECV_TIMEOUT_MS: u64 = 300;
/// Commands the phone may send (keep in sync with the buttons in the HTML).
const ALLOWED_COMMANDS: &[&str] = &[
    "prev",
    "next",
    "blank",
    "pageprev",
    "pagenext",
    "playpause",
    "exit",
];

/* ------------------------------------------------------------------ */
/* Wire type                                                           */
/* ------------------------------------------------------------------ */

/// Connection details shown by the presenter's Remote panel / QR code.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteInfo {
    /// Full URL including the token, e.g. `http://192.168.1.5:53144/?t=ab12...`.
    pub url: String,
    /// Random session token embedded in the URL.
    pub token: String,
    pub port: u16,
}

/* ------------------------------------------------------------------ */
/* Process-wide server state                                           */
/* ------------------------------------------------------------------ */

struct RemoteServer {
    info: RemoteInfo,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

/// At most one remote server per process. `Mutex::new` is const, so this needs
/// no lazy initialisation and stays simple to reason about.
static REMOTE: Mutex<Option<RemoteServer>> = Mutex::new(None);

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

/// Start the LAN remote server for `folder_path`, or return the running one.
///
/// The folder only contributes the case name displayed on the phone; the phone
/// cannot read case files. If a server is already running, its existing URL and
/// token are returned unchanged so the UI does not invalidate an open phone tab.
#[tauri::command]
pub fn remote_start(app: AppHandle, folder_path: String) -> Result<RemoteInfo, String> {
    let root = crate::library::directory_arg(&folder_path)?;
    let case_name = root
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "LexChrono Case".to_string());

    let mut slot = REMOTE
        .lock()
        .map_err(|_| "remote server state is poisoned".to_string())?;
    if let Some(existing) = slot.as_ref() {
        return Ok(existing.info.clone());
    }

    let token = generate_token();
    let server = tiny_http::Server::http("0.0.0.0:0")
        .map_err(|error| format!("could not start remote server: {error}"))?;
    let port = server
        .server_addr()
        .to_ip()
        .map(|address| address.port())
        .ok_or_else(|| "remote server did not bind a TCP port".to_string())?;

    let ip = preferred_lan_ip(&lan_ipv4_addresses());
    let info = RemoteInfo {
        url: build_remote_url(ip, port, &token),
        token: token.clone(),
        port,
    };

    let stop = Arc::new(AtomicBool::new(false));
    let handle = spawn_server_thread(server, app, token, stop.clone(), case_name);
    *slot = Some(RemoteServer {
        info: info.clone(),
        stop,
        handle: Some(handle),
    });
    Ok(info)
}

/// Stop the remote server (idempotent). Joins the serving thread so the port is
/// released before the command returns.
#[tauri::command]
pub fn remote_stop() -> Result<(), String> {
    let server = {
        let mut slot = REMOTE
            .lock()
            .map_err(|_| "remote server state is poisoned".to_string())?;
        slot.take()
    };
    if let Some(server) = server {
        server.stop.store(true, Ordering::Relaxed);
        if let Some(handle) = server.handle {
            // The loop wakes from `recv_timeout` within RECV_TIMEOUT_MS.
            let _ = handle.join();
        }
    }
    Ok(())
}

/// Report the running server, if any.
#[tauri::command]
pub fn remote_status() -> Result<Option<RemoteInfo>, String> {
    let slot = REMOTE
        .lock()
        .map_err(|_| "remote server state is poisoned".to_string())?;
    Ok(slot.as_ref().map(|server| server.info.clone()))
}

/* ------------------------------------------------------------------ */
/* Server thread                                                       */
/* ------------------------------------------------------------------ */

/// Background accept loop. Never panics: malformed requests are answered with a
/// plain error response and I/O errors simply end the loop.
fn spawn_server_thread(
    server: tiny_http::Server,
    app: AppHandle,
    token: String,
    stop: Arc<AtomicBool>,
    case_name: String,
) -> JoinHandle<()> {
    thread::spawn(move || {
        while !stop.load(Ordering::Relaxed) {
            match server.recv_timeout(Duration::from_millis(RECV_TIMEOUT_MS)) {
                Ok(Some(request)) => handle_request(request, &app, &token, &case_name),
                // Timeout: loop around to re-check the stop flag.
                Ok(None) => {}
                // Listener closed/unblocked: nothing left to serve.
                Err(_) => break,
            }
        }
    })
}

/// Route one HTTP request.
fn handle_request(
    request: tiny_http::Request,
    app: &AppHandle,
    token: &str,
    case_name: &str,
) {
    if request.method() != &tiny_http::Method::Get {
        respond_json(
            request,
            405,
            json!({"ok": false, "error": "method not allowed"}),
        );
        return;
    }

    let url = request.url().to_string();
    let (path, query) = split_url(&url);

    let provided = query_param(query, "t").unwrap_or_default();
    if !token_matches(token, provided) {
        respond_text(
            request,
            403,
            "Forbidden: invalid or missing remote token.",
        );
        return;
    }

    match path {
        "/" => respond_html(request, mobile_page(token, case_name)),
        "/state" => respond_json(request, 200, state_payload(case_name)),
        "/cmd" => {
            let command = query_param(query, "cmd").unwrap_or_default();
            if !is_allowed_command(command) {
                respond_json(
                    request,
                    400,
                    json!({"ok": false, "error": "unknown command"}),
                );
                return;
            }
            // Prefer the main window but fall back to a global emit so a renamed
            // window (or a headless test harness) still receives the command.
            let emitted = app
                .emit_to("main", REMOTE_COMMAND_EVENT, command.to_string())
                .or_else(|_| app.emit(REMOTE_COMMAND_EVENT, command.to_string()));
            let ok = emitted.is_ok();
            respond_json(
                request,
                if ok { 200 } else { 500 },
                json!({"ok": ok, "command": command}),
            );
        }
        _ => respond_json(request, 404, json!({"ok": false, "error": "not found"})),
    }
}

/* ------------------------------------------------------------------ */
/* Request/response helpers                                            */
/* ------------------------------------------------------------------ */

/// Split a request target into path and query string.
fn split_url(url: &str) -> (&str, &str) {
    match url.split_once('?') {
        Some((path, query)) => (path, query),
        None => (url, ""),
    }
}

/// Extract a raw query parameter value (the remote UI only sends opaque tokens
/// and whitelisted command names, so percent-decoding is unnecessary).
fn query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query.split('&').find_map(|pair| {
        let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
        if name == key {
            Some(value)
        } else {
            None
        }
    })
}

/// `true` when `command` is in the fixed whitelist.
fn is_allowed_command(command: &str) -> bool {
    ALLOWED_COMMANDS.contains(&command)
}

/// JSON returned by `/state` — deliberately contains no filesystem paths.
fn state_payload(case_name: &str) -> serde_json::Value {
    json!({"ok": true, "case": case_name})
}

fn respond_json(request: tiny_http::Request, status: u16, value: serde_json::Value) {
    respond(
        request,
        status,
        value.to_string(),
        "application/json; charset=utf-8",
    );
}

fn respond_text(request: tiny_http::Request, status: u16, body: &str) {
    respond(request, status, body.to_string(), "text/plain; charset=utf-8");
}

fn respond_html(request: tiny_http::Request, body: String) {
    respond(request, 200, body, "text/html; charset=utf-8");
}

/// Send a response with the given status/body/content type.
///
/// A client that disconnected mid-response is not an application error: the
/// server thread must survive it and keep serving the next tap.
fn respond(request: tiny_http::Request, status: u16, body: String, content_type: &str) {
    let response = tiny_http::Response::from_string(body)
        .with_status_code(status)
        .with_header(header("Content-Type", content_type));
    let _ = request.respond(response);
}

/// Build a static header; the names/values here are all compile-time literals.
fn header(name: &str, value: &str) -> tiny_http::Header {
    tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes())
        .expect("static header is always valid")
}

/* ------------------------------------------------------------------ */
/* Token / network helpers                                             */
/* ------------------------------------------------------------------ */

/// 128 random bits as 32 lowercase hex characters (URL-safe, no escaping).
fn generate_token() -> String {
    format!("{:032x}", rand::random::<u128>())
}

/// Constant-time-ish token comparison: same length required, then XOR all bytes
/// without short-circuiting so timing does not reveal how much matched.
fn token_matches(expected: &str, provided: &str) -> bool {
    let expected = expected.as_bytes();
    let provided = provided.as_bytes();
    if expected.len() != provided.len() || expected.is_empty() {
        return false;
    }
    let mut difference = 0u8;
    for (left, right) in expected.iter().zip(provided.iter()) {
        difference |= left ^ right;
    }
    difference == 0
}

/// All non-loopback IPv4 interface addresses, best-effort.
fn lan_ipv4_addresses() -> Vec<IpAddr> {
    if_addrs::get_if_addrs()
        .map(|interfaces| {
            interfaces
                .into_iter()
                .filter_map(|interface| match interface.addr {
                    if_addrs::IfAddr::V4(v4) => Some(IpAddr::V4(v4.ip)),
                    if_addrs::IfAddr::V6(_) => None,
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Pick the most likely LAN address: prefer RFC 1918 private ranges, then any
/// non-loopback IPv4, then localhost (single-machine / offline fallback).
fn preferred_lan_ip(addresses: &[IpAddr]) -> IpAddr {
    let mut fallback: Option<Ipv4Addr> = None;
    for address in addresses {
        let IpAddr::V4(ip) = address else {
            continue;
        };
        if ip.is_loopback() || ip.is_unspecified() || ip.is_link_local() {
            continue;
        }
        if is_private_lan(ip) {
            return IpAddr::V4(*ip);
        }
        if fallback.is_none() {
            fallback = Some(*ip);
        }
    }
    match fallback {
        Some(ip) => IpAddr::V4(ip),
        None => IpAddr::V4(Ipv4Addr::LOCALHOST),
    }
}

/// RFC 1918 private ranges used by home/office Wi-Fi: 10/8, 172.16/12, 192.168/16.
fn is_private_lan(ip: &Ipv4Addr) -> bool {
    let octets = ip.octets();
    octets[0] == 10
        || (octets[0] == 172 && (16..=31).contains(&octets[1]))
        || (octets[0] == 192 && octets[1] == 168)
}

/// Build the phone URL, bracketing IPv6 literals.
fn build_remote_url(ip: IpAddr, port: u16, token: &str) -> String {
    match ip {
        IpAddr::V4(address) => format!("http://{address}:{port}/?t={token}"),
        IpAddr::V6(address) => format!("http://[{address}]:{port}/?t={token}"),
    }
}

/// Escape a string for safe embedding as a JavaScript string literal.
///
/// `serde_json` already escapes quotes/backslashes; `<`, `>` and `&` are escaped
/// as well so a crafted case-folder name cannot close the `<script>` element.
fn json_for_js(value: &str) -> String {
    serde_json::to_string(value)
        .unwrap_or_else(|_| "\"\"".to_string())
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
}

/* ------------------------------------------------------------------ */
/* Mobile page                                                         */
/* ------------------------------------------------------------------ */

/// Self-contained mobile remote page (no CDN, no external assets).
fn mobile_page(token: &str, case_name: &str) -> String {
    let token_literal = json_for_js(token);
    let case_literal = json_for_js(case_name);
    format!(
        r##"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<meta name="theme-color" content="#0f172a">
<title>LexChrono Remote</title>
<style>
  :root {{ color-scheme: dark; --bg: #0f172a; --panel: #1e293b; --ink: #f8fafc; --muted: #94a3b8; --accent: #38bdf8; --danger: #f87171; }}
  * {{ box-sizing: border-box; }}
  body {{ margin: 0; min-height: 100vh; background: var(--bg); color: var(--ink); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 18px; }}
  header {{ display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 8px; }}
  h1 {{ font-size: 22px; margin: 0; letter-spacing: 0.4px; }}
  #case {{ margin: 0; color: var(--muted); font-size: 13px; text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 55%; }}
  .status {{ margin: 10px 0 18px; padding: 10px 14px; border-radius: 12px; background: var(--panel); color: var(--muted); font-size: 14px; }}
  .status.ok {{ color: #4ade80; }}
  .status.error {{ color: var(--danger); }}
  .grid {{ display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }}
  button {{ min-height: 84px; border: 0; border-radius: 18px; background: var(--panel); color: var(--ink); font-size: 18px; font-weight: 600; padding: 12px; cursor: pointer; touch-action: manipulation; box-shadow: 0 1px 0 rgba(255,255,255,.06) inset; }}
  button:active {{ transform: scale(0.97); background: #273449; }}
  button.wide {{ grid-column: 1 / -1; }}
  button.danger {{ background: #3f1d1d; color: #fecaca; }}
  footer {{ margin-top: 22px; color: var(--muted); font-size: 12px; line-height: 1.5; }}
</style>
</head>
<body>
<header>
  <h1>LexChrono</h1>
  <p id="case">Case</p>
</header>
<div id="status" class="status">Connecting…</div>
<main class="grid">
  <button data-cmd="prev">◀ Previous</button>
  <button data-cmd="next">Next ▶</button>
  <button data-cmd="blank">Blackout</button>
  <button data-cmd="playpause">Play / Pause</button>
  <button data-cmd="pageprev">Page ◀</button>
  <button data-cmd="pagenext">Page ▶</button>
  <button data-cmd="exit" class="wide danger">Exit Presentation</button>
</main>
<footer>Keep this page open while presenting. Commands travel over your local Wi-Fi; the session token is in this URL — do not share it.</footer>
<script>
  const TOKEN = {token};
  const CASE_NAME = {case_name};
  const statusElement = document.getElementById('status');
  document.getElementById('case').textContent = CASE_NAME;

  function setStatus(text, state) {{
    statusElement.textContent = text;
    statusElement.className = 'status ' + (state || '');
  }}

  async function send(command) {{
    try {{
      const response = await fetch('/cmd?cmd=' + encodeURIComponent(command) + '&t=' + encodeURIComponent(TOKEN), {{ cache: 'no-store' }});
      const data = await response.json();
      if (!data.ok) throw new Error(data.error || 'command failed');
      setStatus('Connected · ' + command, 'ok');
    }} catch (error) {{
      setStatus('Disconnected — ' + (error.message || 'network error'), 'error');
    }}
  }}

  async function poll() {{
    try {{
      const response = await fetch('/state?t=' + encodeURIComponent(TOKEN), {{ cache: 'no-store' }});
      const data = await response.json();
      setStatus(data.ok ? 'Connected' : 'Unauthorized', data.ok ? 'ok' : 'error');
    }} catch (error) {{
      setStatus('Disconnected — check Wi-Fi', 'error');
    }}
  }}

  document.querySelectorAll('button[data-cmd]').forEach(function (button) {{
    button.addEventListener('click', function () {{ send(button.dataset.cmd); }});
  }});
  poll();
  setInterval(poll, 4000);
</script>
</body>
</html>"##,
        token = token_literal,
        case_name = case_literal,
    )
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_128_bit_hex_and_unique() {
        let first = generate_token();
        let second = generate_token();
        assert_eq!(first.len(), 32);
        assert!(first.chars().all(|character| character.is_ascii_hexdigit()));
        assert_ne!(first, second);
    }

    #[test]
    fn token_comparison_is_exact() {
        let token = "0123456789abcdef0123456789abcdef";
        assert!(token_matches(token, token));
        assert!(!token_matches(token, "0123456789abcdef0123456789abcdee"));
        assert!(!token_matches(token, "0123456789abcdef"));
        assert!(!token_matches(token, ""));
        assert!(!token_matches("", ""));
        assert!(!token_matches(token, &token.to_uppercase()));
    }

    #[test]
    fn command_whitelist_is_enforced() {
        for command in ALLOWED_COMMANDS {
            assert!(is_allowed_command(command), "{command} should be allowed");
        }
        for command in [
            "",
            "blackout",
            "PREV",
            "prev;rm -rf /",
            "prev next",
            "play",
            "exit\n",
        ] {
            assert!(!is_allowed_command(command), "{command:?} must be rejected");
        }
    }

    #[test]
    fn remote_url_is_formatted_for_v4_and_v6() {
        assert_eq!(
            build_remote_url(
                IpAddr::V4(Ipv4Addr::new(192, 168, 1, 24)),
                53144,
                "abc123"
            ),
            "http://192.168.1.24:53144/?t=abc123"
        );
        assert_eq!(
            build_remote_url(
                IpAddr::V6(std::net::Ipv6Addr::LOCALHOST),
                8080,
                "tok"
            ),
            "http://[::1]:8080/?t=tok"
        );
    }

    #[test]
    fn preferred_lan_ip_prefers_private_ranges() {
        let v4 = |a, b, c, d| IpAddr::V4(Ipv4Addr::new(a, b, c, d));
        let addresses = vec![
            v4(127, 0, 0, 1),
            v4(169, 254, 10, 20), // link-local, skipped
            v4(192, 168, 1, 24),
            v4(10, 0, 0, 7),
        ];
        assert_eq!(preferred_lan_ip(&addresses), v4(192, 168, 1, 24));

        // No RFC 1918 address: first usable non-loopback address.
        let addresses = vec![v4(127, 0, 0, 1), v4(8, 8, 8, 8)];
        assert_eq!(preferred_lan_ip(&addresses), v4(8, 8, 8, 8));

        // Nothing usable: localhost fallback (single-machine demo mode).
        assert_eq!(
            preferred_lan_ip(&[v4(127, 0, 0, 1)]),
            v4(127, 0, 0, 1)
        );
        assert_eq!(preferred_lan_ip(&[]), v4(127, 0, 0, 1));

        // IPv6 entries are ignored for LAN URL purposes.
        assert_eq!(
            preferred_lan_ip(&[IpAddr::V6(std::net::Ipv6Addr::LOCALHOST)]),
            v4(127, 0, 0, 1)
        );
    }

    #[test]
    fn mobile_page_embeds_token_commands_and_case_name() {
        let page = mobile_page("deadbeefdeadbeefdeadbeefdeadbeef", "Smith v. Jones");
        assert!(page.contains("\"deadbeefdeadbeefdeadbeefdeadbeef\""));
        assert!(page.contains("Smith v. Jones"));
        for command in ALLOWED_COMMANDS {
            assert!(page.contains(&format!("data-cmd=\"{command}\"")), "button {command}");
        }
        assert!(page.contains("/state?t="));
        assert!(page.contains("/cmd?cmd="));
        assert!(page.contains("<meta name=\"viewport\""));
    }

    #[test]
    fn mobile_page_escapes_script_breakout_in_case_name() {
        let page = mobile_page("token", "</script><script>alert(1)</script>");
        // The raw closing tag from the case name must not appear as JS source.
        assert!(!page.contains("</script><script>alert(1)"));
        assert!(page.contains("\\u003c/script\\u003e"));
    }

    #[test]
    fn url_and_query_helpers_parse_request_targets() {
        assert_eq!(
            split_url("/cmd?cmd=next&t=abc"),
            ("/cmd", "cmd=next&t=abc")
        );
        assert_eq!(split_url("/state"), ("/state", ""));

        assert_eq!(query_param("cmd=next&t=abc", "cmd"), Some("next"));
        assert_eq!(query_param("cmd=next&t=abc", "t"), Some("abc"));
        assert_eq!(query_param("cmd=next", "t"), None);
        assert_eq!(query_param("", "cmd"), None);
        assert_eq!(query_param("flag&t=abc", "flag"), Some(""));
    }

    #[test]
    fn state_payload_contains_only_case_name() {
        let payload = state_payload("Smith v. Jones");
        assert_eq!(payload["ok"], true);
        assert_eq!(payload["case"], "Smith v. Jones");
        assert_eq!(payload.as_object().expect("object").len(), 2);
    }
}
