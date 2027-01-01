//! OpenAI-compatible Chat Completions SSE transport mechanics, independent of Tauri and credentials.

use serde_json::{json, Value};
use std::time::Duration;

const MAX_EVENT_BYTES: usize = 8 * 1024 * 1024;
const ERROR_BODY_TIMEOUT: Duration = Duration::from_secs(15);
const STREAM_CHUNK_TIMEOUT: Duration = Duration::from_secs(90);

/// Frame bytes before UTF-8 decoding: network chunks may split any code point.
/// Supports LF, CRLF, lone CR, comments, optional field spaces, and multiline data.
#[derive(Default)]
struct SseDecoder {
    line: Vec<u8>,
    data: String,
    has_data: bool,
    after_cr: bool,
    seen_line: bool,
}

impl SseDecoder {
    fn push(&mut self, bytes: &[u8]) -> Result<Vec<String>, String> {
        let mut events = Vec::new();
        for &byte in bytes {
            if self.after_cr {
                self.after_cr = false;
                if byte == b'\n' {
                    continue;
                }
            }
            if byte == b'\n' || byte == b'\r' {
                self.line(&mut events)?;
                self.after_cr = byte == b'\r';
            } else {
                if self.line.len() + self.data.len() >= MAX_EVENT_BYTES {
                    return Err("OpenAI stream event is too large".to_string());
                }
                self.line.push(byte);
            }
        }
        Ok(events)
    }

    fn line(&mut self, events: &mut Vec<String>) -> Result<(), String> {
        let bytes = std::mem::take(&mut self.line);
        let mut line = std::str::from_utf8(&bytes)
            .map_err(|_| "OpenAI stream returned invalid UTF-8".to_string())?;
        if !self.seen_line {
            line = line.strip_prefix('\u{feff}').unwrap_or(line);
            self.seen_line = true;
        }
        if line.is_empty() {
            self.dispatch(events);
        } else if let Some(value) = line.strip_prefix("data:") {
            let value = value.strip_prefix(' ').unwrap_or(value);
            if self.has_data {
                self.data.push('\n');
            }
            self.data.push_str(value);
            self.has_data = true;
        } else if line == "data" {
            if self.has_data {
                self.data.push('\n');
            }
            self.has_data = true;
        }
        Ok(())
    }

    fn dispatch(&mut self, events: &mut Vec<String>) {
        if self.has_data {
            events.push(std::mem::take(&mut self.data));
            self.has_data = false;
        }
    }

    fn finish(&mut self) -> Result<Vec<String>, String> {
        let mut events = Vec::new();
        if !self.line.is_empty() {
            self.line(&mut events)?;
        }
        self.dispatch(&mut events);
        Ok(events)
    }
}

#[derive(Default)]
struct StreamState {
    saw_finish_reason: bool,
    terminal_sent: bool,
}

fn extract_usage_metrics(usage: &Value) -> Vec<Value> {
    let mut metrics = Vec::new();
    let Some(obj) = usage.as_object() else {
        return metrics;
    };
    let input_tokens = obj
        .get("prompt_tokens")
        .or_else(|| obj.get("input_tokens"))
        .and_then(Value::as_u64);
    let output_tokens = obj
        .get("completion_tokens")
        .or_else(|| obj.get("output_tokens"))
        .and_then(Value::as_u64);
    let reasoning_tokens = obj
        .get("completion_tokens_details")
        .or_else(|| obj.get("output_tokens_details"))
        .and_then(|d| d.get("reasoning_tokens"))
        .and_then(Value::as_u64);
    if let Some(amount) = input_tokens {
        metrics.push(json!({ "kind": "input_tokens", "amount": amount, "unit": "token" }));
    }
    if let Some(amount) = output_tokens {
        metrics.push(json!({ "kind": "output_tokens", "amount": amount, "unit": "token" }));
    }
    if let Some(amount) = reasoning_tokens {
        metrics.push(json!({ "kind": "reasoning_tokens", "amount": amount, "unit": "token" }));
    }
    metrics
}

pub(super) fn redact_secrets(text: &str, api_key: Option<&str>) -> String {
    let mut out = text.to_string();
    if let Some(key) = api_key.map(str::trim).filter(|k| k.len() >= 4) {
        if out.contains(key) {
            out = out.replace(key, "[REDACTED]");
        }
    }
    redact_token_prefixes(&out)
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.')
}

fn redact_token_prefixes(input: &str) -> String {
    let bytes = input.as_bytes();
    let lower = input.to_ascii_lowercase();
    let lower_bytes = lower.as_bytes();
    let mut result = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        // Redact "Bearer <token>"
        if lower_bytes[i..].starts_with(b"bearer ") {
            result.push_str(&input[i..i + 7]);
            let mut j = i + 7;
            while j < bytes.len() && bytes[j] == b' ' {
                result.push(' ');
                j += 1;
            }
            let start = j;
            while j < bytes.len() && is_token_char(bytes[j]) {
                j += 1;
            }
            if j > start {
                result.push_str("[REDACTED]");
                i = j;
                continue;
            }
            i = start;
            continue;
        }

        // Redact common API key prefixes at token boundaries (e.g. sk-..., rk-..., pk-..., sess-...)
        let at_boundary = i == 0 || !is_token_char(bytes[i - 1]);
        if at_boundary {
            let matched_prefix = ["sk-", "rk-", "pk-", "sess-", "key-"]
                .iter()
                .find(|prefix| lower_bytes[i..].starts_with(prefix.as_bytes()));
            if let Some(prefix) = matched_prefix {
                let mut j = i + prefix.len();
                while j < bytes.len() && is_token_char(bytes[j]) {
                    j += 1;
                }
                if j - i >= 8 {
                    result.push_str("[REDACTED]");
                    i = j;
                    continue;
                }
            }
        }

        let ch_len = input[i..]
            .chars()
            .next()
            .map(char::len_utf8)
            .unwrap_or(1);
        result.push_str(&input[i..i + ch_len]);
        i += ch_len;
    }

    result
}

fn extract_error_message(error: &Value) -> String {
    if let Some(msg) = error.get("message").and_then(Value::as_str) {
        if !msg.trim().is_empty() {
            return msg.trim().to_string();
        }
    }
    if let Some(msg) = error.as_str() {
        if !msg.trim().is_empty() {
            return msg.trim().to_string();
        }
    }
    "OpenAI-compatible request failed".to_string()
}

fn forward_events(
    events: Vec<String>,
    state: &mut StreamState,
    on_event: &mut impl FnMut(Value) -> Result<(), String>,
) -> Result<bool, String> {
    for data in events {
        let trimmed = data.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed == "[DONE]" {
            if !state.terminal_sent {
                state.terminal_sent = true;
                on_event(json!({ "type": "completed", "status": "completed" }))?;
            }
            return Ok(true);
        }
        let chunk: Value = serde_json::from_str(trimmed)
            .map_err(|error| format!("OpenAI stream returned invalid JSON: {}", error))?;

        if let Some(error) = chunk.get("error").filter(|v| !v.is_null()) {
            state.terminal_sent = true;
            on_event(json!({
                "type": "error",
                "code": "openai_response_failed",
                "message": redact_secrets(&extract_error_message(error), None),
            }))?;
            return Ok(true);
        }

        if let Some(choices) = chunk.get("choices").and_then(Value::as_array) {
            for choice in choices {
                if let Some(delta) = choice.get("delta") {
                    if let Some(reasoning) = delta
                        .get("reasoning_content")
                        .or_else(|| delta.get("reasoning"))
                        .and_then(Value::as_str)
                    {
                        if !reasoning.is_empty() {
                            on_event(json!({ "type": "reasoning.delta", "delta": reasoning }))?;
                        }
                    }
                    if let Some(content) = delta.get("content") {
                        if let Some(text) = content.as_str() {
                            if !text.is_empty() {
                                on_event(json!({ "type": "text.delta", "delta": text }))?;
                            }
                        } else if let Some(parts) = content.as_array() {
                            for part in parts {
                                if let Some(text) = part.get("text").and_then(Value::as_str) {
                                    if !text.is_empty() {
                                        on_event(json!({ "type": "text.delta", "delta": text }))?;
                                    }
                                }
                            }
                        }
                    }
                }
                if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
                    if !reason.is_empty() {
                        state.saw_finish_reason = true;
                    }
                }
            }
        }

        if let Some(usage) = chunk.get("usage").filter(|v| !v.is_null()) {
            let metrics = extract_usage_metrics(usage);
            if !metrics.is_empty() {
                on_event(json!({ "type": "usage.updated", "metrics": metrics }))?;
            }
        }
    }
    Ok(false)
}

fn forward_chunk(
    decoder: &mut SseDecoder,
    bytes: &[u8],
    state: &mut StreamState,
    on_event: &mut impl FnMut(Value) -> Result<(), String>,
) -> Result<bool, String> {
    for line in bytes.split_inclusive(|byte| *byte == b'\r' || *byte == b'\n') {
        if forward_events(decoder.push(line)?, state, on_event)? {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(super) async fn read_error_body(mut response: reqwest::Response) -> (u16, String) {
    const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;
    let status = response.status().as_u16();
    let body = tokio::time::timeout(ERROR_BODY_TIMEOUT, async {
        let mut buf = Vec::new();
        while let Ok(Some(chunk)) = response.chunk().await {
            let remaining = MAX_ERROR_BODY_BYTES.saturating_sub(buf.len());
            if remaining == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        }
        String::from_utf8_lossy(&buf).chars().take(1024).collect::<String>()
    })
    .await
    .unwrap_or_default();
    let friendly = serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|v| v.get("error").map(extract_error_message))
        .unwrap_or_else(|| body.trim().to_string());
    (status, redact_secrets(&friendly, None))
}

trait ByteChunkSource {
    async fn next_chunk(&mut self) -> Result<Option<Vec<u8>>, String>;
}

impl ByteChunkSource for reqwest::Response {
    async fn next_chunk(&mut self) -> Result<Option<Vec<u8>>, String> {
        self.chunk()
            .await
            .map(|opt| opt.map(|bytes| bytes.to_vec()))
            .map_err(|error| error.to_string())
    }
}

async fn forward_byte_stream<S: ByteChunkSource>(
    mut source: S,
    mut on_event: impl FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let mut decoder = SseDecoder::default();
    let mut state = StreamState::default();
    while let Some(chunk) = tokio::time::timeout(STREAM_CHUNK_TIMEOUT, source.next_chunk())
        .await
        .map_err(|_| "OpenAI-compatible stream read timed out".to_string())??
    {
        if forward_chunk(&mut decoder, &chunk, &mut state, &mut on_event)? {
            return Ok(());
        }
    }
    if forward_events(decoder.finish()?, &mut state, &mut on_event)? {
        return Ok(());
    }
    if state.saw_finish_reason && !state.terminal_sent {
        on_event(json!({ "type": "completed", "status": "completed" }))?;
        return Ok(());
    }
    Err("OpenAI-compatible stream ended unexpectedly".to_string())
}

fn forward_json_completion(
    body: &[u8],
    on_event: &mut impl FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    let payload: Value = serde_json::from_slice(body)
        .map_err(|error| format!("OpenAI response returned invalid JSON: {}", error))?;
    if let Some(error) = payload.get("error").filter(|v| !v.is_null()) {
        on_event(json!({
            "type": "error",
            "code": "openai_response_failed",
            "message": redact_secrets(&extract_error_message(error), None),
        }))?;
        return Ok(());
    }
    let mut emitted_choice = false;
    if let Some(choices) = payload.get("choices").and_then(Value::as_array) {
        for choice in choices {
            emitted_choice = true;
            if let Some(message) = choice.get("message").or_else(|| choice.get("delta")) {
                if let Some(reasoning) = message
                    .get("reasoning_content")
                    .or_else(|| message.get("reasoning"))
                    .and_then(Value::as_str)
                {
                    if !reasoning.is_empty() {
                        on_event(json!({ "type": "reasoning.delta", "delta": reasoning }))?;
                    }
                }
                if let Some(content) = message.get("content") {
                    if let Some(text) = content.as_str() {
                        if !text.is_empty() {
                            on_event(json!({ "type": "text.delta", "delta": text }))?;
                        }
                    } else if let Some(parts) = content.as_array() {
                        for part in parts {
                            if let Some(text) = part.get("text").and_then(Value::as_str) {
                                if !text.is_empty() {
                                    on_event(json!({ "type": "text.delta", "delta": text }))?;
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if let Some(usage) = payload.get("usage").filter(|v| !v.is_null()) {
        let metrics = extract_usage_metrics(usage);
        if !metrics.is_empty() {
            on_event(json!({ "type": "usage.updated", "metrics": metrics }))?;
        }
    }
    if !emitted_choice {
        return Err("OpenAI-compatible response contained no choices".to_string());
    }
    on_event(json!({ "type": "completed", "status": "completed" }))?;
    Ok(())
}

pub(super) async fn forward_chat_stream(
    mut response: reqwest::Response,
    mut on_event: impl FnMut(Value) -> Result<(), String>,
) -> Result<(), String> {
    if !response.status().is_success() {
        let (status, body) = read_error_body(response).await;
        return Err(if body.is_empty() {
            format!("OpenAI-compatible request failed ({})", status)
        } else {
            format!("OpenAI-compatible request failed ({}): {}", status, body)
        });
    }
    let is_json_response = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().contains("application/json"));
    if is_json_response {
        let mut buf = Vec::new();
        while let Some(chunk) = tokio::time::timeout(STREAM_CHUNK_TIMEOUT, response.chunk())
            .await
            .map_err(|_| "OpenAI-compatible response read timed out".to_string())?
            .map_err(|error| error.to_string())?
        {
            if buf.len() + chunk.len() > MAX_EVENT_BYTES {
                return Err("OpenAI response payload is too large".to_string());
            }
            buf.extend_from_slice(&chunk);
        }
        return forward_json_completion(&buf, &mut on_event);
    }
    forward_byte_stream(response, on_event).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai_run_registry::RunRegistry;
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    impl ByteChunkSource for VecDeque<Vec<u8>> {
        async fn next_chunk(&mut self) -> Result<Option<Vec<u8>>, String> {
            Ok(self.pop_front())
        }
    }

    impl ByteChunkSource for tokio::sync::mpsc::Receiver<Vec<u8>> {
        async fn next_chunk(&mut self) -> Result<Option<Vec<u8>>, String> {
            Ok(self.recv().await)
        }
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    }

    #[test]
    fn decodes_split_utf8_text_reasoning_usage_and_done() {
        let mut decoder = SseDecoder::default();
        let mut state = StreamState::default();
        let mut events = Vec::new();
        let payload = concat!(
            "\u{feff}: keep-alive\r\n",
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"想\"}}]}\r\n\r\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5,\"completion_tokens_details\":{\"reasoning_tokens\":2}}}\n\n",
            "data: [DONE]\n\n"
        )
        .as_bytes();
        let mut completed = false;
        for chunk in payload.chunks(3) {
            if forward_chunk(&mut decoder, chunk, &mut state, &mut |e| {
                events.push(e);
                Ok(())
            })
            .unwrap()
            {
                completed = true;
                break;
            }
        }
        assert!(completed);
        assert_eq!(events.len(), 4);
        assert_eq!(events[0], json!({ "type": "reasoning.delta", "delta": "想" }));
        assert_eq!(events[1], json!({ "type": "text.delta", "delta": "你好" }));
        assert_eq!(events[2]["type"], "usage.updated");
        assert_eq!(events[2]["metrics"].as_array().unwrap().len(), 3);
        assert_eq!(events[3], json!({ "type": "completed", "status": "completed" }));
    }

    #[test]
    fn emits_error_event_when_sse_payload_contains_error() {
        let mut decoder = SseDecoder::default();
        let mut state = StreamState::default();
        let mut events = Vec::new();
        let payload = b"data: {\"error\":{\"message\":\"rate limit exceeded\"}}\n\n";
        let terminal = forward_chunk(&mut decoder, payload, &mut state, &mut |e| {
            events.push(e);
            Ok(())
        })
        .unwrap();
        assert!(terminal);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["type"], "error");
        assert_eq!(events[0]["message"], "rate limit exceeded");
    }

    #[test]
    fn completes_on_eof_after_finish_reason_without_done_marker() {
        runtime().block_on(async {
            let chunks = VecDeque::from([
                b"data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\n".to_vec(),
            ]);
            let mut events = Vec::new();
            forward_byte_stream(chunks, |e| {
                events.push(e);
                Ok(())
            })
            .await
            .unwrap();
            assert_eq!(events.len(), 2);
            assert_eq!(events[0], json!({ "type": "text.delta", "delta": "ok" }));
            assert_eq!(events[1], json!({ "type": "completed", "status": "completed" }));
        });
    }

    #[test]
    fn rejects_eof_without_finish_reason_or_done() {
        runtime().block_on(async {
            let chunks = VecDeque::from([
                b"data: {\"choices\":[{\"delta\":{\"content\":\"cut\"}}]}\n\n".to_vec(),
            ]);
            let err = forward_byte_stream(chunks, |_| Ok(())).await.unwrap_err();
            assert!(err.contains("ended unexpectedly"));
        });
    }

    #[test]
    fn cancels_active_stream_via_run_registry() {
        runtime().block_on(async {
            let (tx, rx) = tokio::sync::mpsc::channel::<Vec<u8>>(4);
            tx.send(b"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n".to_vec())
                .await
                .unwrap();
            let registry = Arc::new(RunRegistry::default());
            let run = registry.register("cancel-test").unwrap();
            let events = Arc::new(Mutex::new(Vec::new()));
            let events_clone = events.clone();
            let reg_clone = registry.clone();
            let outcome = run
                .until_cancelled(forward_byte_stream(rx, move |event| {
                    events_clone.lock().unwrap().push(event);
                    reg_clone.cancel("cancel-test");
                    Ok(())
                }))
                .await;
            drop(tx);
            assert!(outcome.is_none());
            drop(run);
            assert!(registry.is_idle());
            assert_eq!(events.lock().unwrap().len(), 1);
        });
    }

    #[test]
    fn handles_non_streaming_json_completion_and_error_payloads() {
        let mut events = Vec::new();
        forward_json_completion(
            r#"{"choices":[{"message":{"reasoning_content":"step","content":"你好"}}],"usage":{"prompt_tokens":4,"completion_tokens":2}}"#.as_bytes(),
            &mut |event| {
                events.push(event);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(
            events,
            vec![
                json!({ "type": "reasoning.delta", "delta": "step" }),
                json!({ "type": "text.delta", "delta": "你好" }),
                json!({
                    "type": "usage.updated",
                    "metrics": [
                        { "kind": "input_tokens", "amount": 4, "unit": "token" },
                        { "kind": "output_tokens", "amount": 2, "unit": "token" }
                    ]
                }),
                json!({ "type": "completed", "status": "completed" }),
            ]
        );

        let mut error_events = Vec::new();
        forward_json_completion(
            br#"{"error":{"message":"Bad key sk-secret-12345678"}}"#,
            &mut |event| {
                error_events.push(event);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(error_events.len(), 1);
        assert_eq!(error_events[0]["type"], "error");
        assert!(!error_events[0]["message"].as_str().unwrap().contains("sk-secret"));
    }
}
