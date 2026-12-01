//! Optional AI assistance through a user-configured, OpenAI-compatible endpoint.
//!
//! LexChrono is offline-first: nothing here runs unless the user explicitly
//! clicks an AI action, and the endpoint/key/model come from the Settings page.
//! There is no cloud dependency; any local server exposing
//! `POST /v1/chat/completions` works (Ollama, llama.cpp, LM Studio, ...).
//!
//! Contract:
//!
//! * `endpoint` is the **full** chat-completions URL, e.g.
//!   `https://api.openai.com/v1/chat/completions`; it must be absolute `http(s)`.
//! * The request body is
//!   `{"model":..., "messages":[{"role":"user","content":...}], "temperature":0.2}`.
//! * `Authorization: Bearer <key>` is sent only when a key is configured.
//! * The reply is read from `choices[0].message.content` (an array of content
//!   parts is tolerated) and trimmed.
//!
//! Safety:
//!
//! * 60 second timeout; the blocking reqwest call runs in
//!   `tauri::async_runtime::spawn_blocking` so the UI never freezes.
//! * The API key is never logged or embedded in error messages.
//! * HTTP/network/JSON failures become short, readable `Err(String)` values.

use std::time::Duration;

use reqwest::Url;
use serde_json::{json, Value};

/// Whole-request timeout (connect + send + read).
const REQUEST_TIMEOUT_SECS: u64 = 180;
/// Cap error bodies echoed to the UI so a huge HTML error page stays readable.
const MAX_ERROR_BODY_CHARS: usize = 500;
/// Low temperature: courtroom summaries should be reproducible, not creative.
const TEMPERATURE: f64 = 0.2;

/* ------------------------------------------------------------------ */
/* Command                                                             */
/* ------------------------------------------------------------------ */

/// Send one prompt to an OpenAI-compatible chat-completions endpoint.
#[tauri::command]
pub async fn ai_generate(
    endpoint: String,
    api_key: String,
    model: String,
    prompt: String,
    thinking: Option<bool>,
    max_tokens: Option<u32>,
) -> Result<String, String> {
    let endpoint = endpoint.trim().to_string();
    validate_endpoint(&endpoint)?;

    let model = model.trim().to_string();
    if model.is_empty() {
        return Err("AI model is required".to_string());
    }
    if prompt.trim().is_empty() {
        return Err("AI prompt is empty".to_string());
    }
    let api_key = api_key.trim().to_string();

    // reqwest::blocking must never run on the async runtime's worker threads.
    tauri::async_runtime::spawn_blocking(move || {
        generate_blocking(&endpoint, &api_key, &model, &prompt, thinking, max_tokens)
    })
    .await
    .map_err(|error| format!("AI task failed to run: {error}"))?
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

/// Blocking implementation, executed on a dedicated blocking thread.
fn generate_blocking(
    endpoint: &str,
    api_key: &str,
    model: &str,
    prompt: &str,
    thinking: Option<bool>,
    max_tokens: Option<u32>,
) -> Result<String, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
        .build()
        .map_err(|error| format!("could not create AI HTTP client: {error}"))?;

    let payload = build_request_json(model, prompt, thinking, max_tokens);
    let mut request = client
        .post(endpoint)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .json(&payload);
    if !api_key.is_empty() {
        request = request.bearer_auth(api_key);
    }

    let response = request.send().map_err(describe_request_error)?;
    let status = response.status();
    let body = response
        .text()
        .map_err(|error| format!("could not read AI response: {error}"))?;

    if !status.is_success() {
        let snippet = truncate_chars(body.trim(), MAX_ERROR_BODY_CHARS);
        return Err(format!(
            "AI endpoint returned HTTP {}: {snippet}",
            status.as_u16()
        ));
    }

    extract_content(&body)
}

/// Map reqwest failures to readable messages (never echoes credentials).
fn describe_request_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        format!(
            "AI request timed out after {REQUEST_TIMEOUT_SECS} seconds"
        )
    } else if error.is_connect() {
        "could not connect to the AI endpoint (is the server running?)".to_string()
    } else if error.is_decode() {
        format!("could not decode the AI response: {error}")
    } else {
        format!("AI request failed: {error}")
    }
}

/* ------------------------------------------------------------------ */
/* Pure helpers (unit tested without network)                          */
/* ------------------------------------------------------------------ */

/// Validate that the endpoint is an absolute `http(s)` URL with a host.
fn validate_endpoint(endpoint: &str) -> Result<(), String> {
    let trimmed = endpoint.trim();
    if trimmed.is_empty() {
        return Err("AI endpoint is empty".to_string());
    }
    let url = Url::parse(trimmed)
        .map_err(|error| format!("AI endpoint is not a valid URL: {error}"))?;
    match url.scheme() {
        "http" | "https" => {}
        other => {
            return Err(format!(
                "AI endpoint must start with http:// or https:// (got {other}://)"
            ))
        }
    }
    if url.host_str().is_none() {
        return Err("AI endpoint has no host".to_string());
    }
    Ok(())
}

/// Build the OpenAI-compatible chat-completions request body.
fn build_request_json(
    model: &str,
    prompt: &str,
    thinking: Option<bool>,
    max_tokens: Option<u32>,
) -> Value {
    let mut body = json!({
        "model": model,
        "messages": [
            { "role": "user", "content": prompt }
        ],
        "temperature": TEMPERATURE
    });
    if let Some(thinking) = thinking {
        body["chat_template_kwargs"] = json!({ "enable_thinking": thinking });
    }
    if let Some(max_tokens) = max_tokens {
        body["max_tokens"] = json!(max_tokens);
    }
    body
}

/// Extract and trim `choices[0].message.content` from a chat-completions reply.
fn extract_content(body: &str) -> Result<String, String> {
    let value: Value = serde_json::from_str(body)
        .map_err(|error| format!("AI response was not valid JSON: {error}"))?;

    let content = value
        .get("choices")
        .and_then(|choices| choices.get(0))
        .and_then(|choice| choice.get("message"))
        .and_then(|message| message.get("content"))
        .ok_or_else(|| {
            "AI response did not contain choices[0].message.content".to_string()
        })?;

    let text = match content {
        Value::String(text) => text.clone(),
        // Some servers return content as [{type:"text", text:"..."}].
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| part.get("text").and_then(|text| text.as_str()))
            .collect::<Vec<&str>>()
            .join(""),
        _ => {
            return Err(
                "AI response content was not a string or text-part array".to_string(),
            )
        }
    };

    Ok(text.trim().to_string())
}

/// Take at most `max_chars` characters without splitting UTF-8.
fn truncate_chars(text: &str, max_chars: usize) -> &str {
    match text.char_indices().nth(max_chars) {
        Some((byte_index, _)) => &text[..byte_index],
        None => text,
    }
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_validation_accepts_http_and_https() {
        assert!(validate_endpoint("https://api.openai.com/v1/chat/completions").is_ok());
        assert!(validate_endpoint("http://127.0.0.1:11434/v1/chat/completions").is_ok());
        assert!(validate_endpoint("  https://example.com/v1/chat/completions  ").is_ok());
    }

    #[test]
    fn endpoint_validation_rejects_unsafe_or_malformed_urls() {
        for endpoint in [
            "",
            "   ",
            "ftp://example.com/v1/chat/completions",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "not a url",
            "//example.com/v1/chat/completions",
            "https://",
        ] {
            assert!(
                validate_endpoint(endpoint).is_err(),
                "must reject {endpoint:?}"
            );
        }
    }

    #[test]
    fn request_body_matches_openai_chat_completions_shape() {
        let payload = build_request_json("gpt-4o-mini", "Summarize this moment.", None, None);
        assert_eq!(payload["model"], "gpt-4o-mini");
        assert_eq!(payload["temperature"], 0.2);
        assert_eq!(payload["messages"].as_array().expect("messages").len(), 1);
        assert_eq!(payload["messages"][0]["role"], "user");
        assert_eq!(payload["messages"][0]["content"], "Summarize this moment.");
        assert_eq!(payload.as_object().expect("object").len(), 3);
        let local = build_request_json("local", "Review.", Some(false), Some(120));
        assert_eq!(local["chat_template_kwargs"]["enable_thinking"], false);
        assert_eq!(local["max_tokens"], 120);
    }

    #[test]
    fn extract_content_reads_and_trims_message_content() {
        let body = r#"{
            "id": "chatcmpl-1",
            "choices": [
                { "index": 0, "message": { "role": "assistant", "content": "  The answer.  " } }
            ]
        }"#;
        assert_eq!(extract_content(body).expect("content"), "The answer.");
    }

    #[test]
    fn extract_content_tolerates_content_part_arrays() {
        let body = r#"{
            "choices": [
                { "message": { "content": [
                    { "type": "text", "text": "Hello " },
                    { "type": "text", "text": "world." }
                ] } }
            ]
        }"#;
        assert_eq!(extract_content(body).expect("content parts"), "Hello world.");
    }

    #[test]
    fn extract_content_reports_missing_or_invalid_payloads() {
        assert!(extract_content("not json").is_err());
        assert!(extract_content("{}").is_err());
        assert!(extract_content(r#"{"choices":[]}"#).is_err());
        assert!(extract_content(r#"{"choices":[{"message":{"content":null}}]}"#).is_err());
        assert!(extract_content(r#"{"choices":[{"message":{}}]}"#).is_err());
    }

    #[test]
    fn error_bodies_are_truncated_without_splitting_utf8() {
        let long = "é".repeat(MAX_ERROR_BODY_CHARS + 100);
        let truncated = truncate_chars(&long, MAX_ERROR_BODY_CHARS);
        assert_eq!(truncated.chars().count(), MAX_ERROR_BODY_CHARS);
        assert_eq!(truncate_chars("short", MAX_ERROR_BODY_CHARS), "short");
    }
}
