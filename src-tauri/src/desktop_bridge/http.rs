//! Synchronous HTTP/1.x request parsing, deadline enforcement, body caps,
//! and response serialization for the localhost desktop bridge.

use super::{auth, validation_relay};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::{Duration, Instant};

pub(super) const MAX_HTTP_BODY_BYTES: usize = 2 * 1024 * 1024;
// Validation relays JSON-encoded byte arrays; a permitted 10 MB image can expand to ~40 MB.
// Only honored in debug builds for authenticated POST /v1/validation/result requests.
pub(super) const MAX_VALIDATION_RESULT_BODY_BYTES: usize = 64 * 1024 * 1024;
/// Total deadline to receive headers + body for a single HTTP request (Slowloris defense).
pub(super) const HTTP_REQUEST_READ_DEADLINE: Duration = Duration::from_secs(5);
pub(super) const HTTP_READ_CHUNK_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Default)]
pub(super) struct HttpRequest {
    pub(super) method: String,
    pub(super) path: String,
    pub(super) body: String,
    pub(super) origin: Option<String>,
    pub(super) host: Option<String>,
    pub(super) authorization: Option<String>,
}

pub(super) trait DeadlineRead: Read {
    fn set_chunk_timeout(&mut self, timeout: Duration);
}

impl DeadlineRead for TcpStream {
    fn set_chunk_timeout(&mut self, timeout: Duration) {
        let _ = self.set_read_timeout(Some(timeout));
    }
}

pub(super) fn remaining_read_timeout(deadline: Instant, now: Instant) -> Result<Duration, String> {
    let remaining = deadline
        .checked_duration_since(now)
        .filter(|duration| !duration.is_zero())
        .ok_or_else(|| "http request read timed out".to_string())?;
    Ok(remaining.min(HTTP_READ_CHUNK_TIMEOUT))
}

pub(super) fn max_body_bytes_for_headers(
    debug_build: bool,
    method: &str,
    path: &str,
    host: Option<&str>,
    origin: Option<&str>,
    expected_validation_token: Option<&str>,
) -> usize {
    if !debug_build || method != "POST" {
        return MAX_HTTP_BODY_BYTES;
    }
    let (pathname, query) = path.split_once('?').unwrap_or((path, ""));
    if pathname != "/v1/validation/result" {
        return MAX_HTTP_BODY_BYTES;
    }
    if !auth::host_allowed(host)
        || !origin.is_some_and(validation_relay::validation_origin_allowed)
    {
        return MAX_HTTP_BODY_BYTES;
    }
    let Some(expected) = expected_validation_token.filter(|token| !token.is_empty()) else {
        return MAX_HTTP_BODY_BYTES;
    };
    let provided = query_param(query, "token");
    if auth::constant_time_eq(provided, expected) {
        MAX_VALIDATION_RESULT_BODY_BYTES
    } else {
        MAX_HTTP_BODY_BYTES
    }
}

/// Read a full HTTP/1.x request (headers + Content-Length body).
/// A single `stream.read` often returns only headers while the body is still
/// in flight — that produced empty-body JSON EOFs in the logs.
pub(super) fn read_http_request(stream: &mut TcpStream) -> Result<HttpRequest, String> {
    let deadline = Instant::now() + HTTP_REQUEST_READ_DEADLINE;
    let validation_token = if cfg!(debug_assertions) {
        validation_relay::current_validation_token()
    } else {
        None
    };
    read_http_request_with(
        stream,
        deadline,
        cfg!(debug_assertions),
        validation_token.as_deref(),
    )
}

pub(super) fn read_http_request_with<R: DeadlineRead>(
    stream: &mut R,
    deadline: Instant,
    debug_build: bool,
    expected_validation_token: Option<&str>,
) -> Result<HttpRequest, String> {
    let mut raw = Vec::with_capacity(8192);
    let mut chunk = [0u8; 8192];
    let header_end = loop {
        let timeout = remaining_read_timeout(deadline, Instant::now())?;
        stream.set_chunk_timeout(timeout);
        let n = stream
            .read(&mut chunk)
            .map_err(|e| format!("read: {}", e))?;
        if n == 0 {
            break None;
        }
        raw.extend_from_slice(&chunk[..n]);
        if let Some(pos) = find_header_end(&raw) {
            break Some(pos);
        }
        if raw.len() > 256 * 1024 {
            return Err("http headers too large".to_string());
        }
    };
    let Some(header_end) = header_end else {
        return Err("empty or incomplete http request".to_string());
    };

    let header = String::from_utf8_lossy(&raw[..header_end]).into_owned();
    let header_value = |wanted: &str| {
        header.lines().skip(1).find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.trim()
                .eq_ignore_ascii_case(wanted)
                .then(|| value.trim().to_string())
        })
    };
    let origin = header_value("origin");
    let host = header_value("host");
    let authorization = header_value("authorization");
    let mut lines = header.lines();
    let request_line = lines.next().ok_or_else(|| "empty request".to_string())?;
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .ok_or_else(|| "missing method".to_string())?
        .to_string();
    let path = parts
        .next()
        .ok_or_else(|| "missing path".to_string())?
        .to_string();

    let max_body_bytes = max_body_bytes_for_headers(
        debug_build,
        &method,
        &path,
        host.as_deref(),
        origin.as_deref(),
        expected_validation_token,
    );

    let mut body = raw[header_end + 4..].to_vec();
    let content_length = parse_content_length(&header).unwrap_or(0);
    if content_length > max_body_bytes || body.len() > max_body_bytes {
        return Err("http body too large".to_string());
    }
    while body.len() < content_length {
        let timeout = remaining_read_timeout(deadline, Instant::now())?;
        stream.set_chunk_timeout(timeout);
        let n = stream
            .read(&mut chunk)
            .map_err(|e| format!("read body: {}", e))?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
        if body.len() > max_body_bytes {
            return Err("http body too large".to_string());
        }
    }
    if content_length > 0 && body.len() > content_length {
        body.truncate(content_length);
    }

    let body = String::from_utf8_lossy(&body).into_owned();
    Ok(HttpRequest {
        method,
        path,
        body,
        origin,
        host,
        authorization,
    })
}

pub(super) fn find_header_end(raw: &[u8]) -> Option<usize> {
    raw.windows(4).position(|w| w == b"\r\n\r\n")
}

pub(super) fn parse_content_length(header: &str) -> Option<usize> {
    for line in header.lines().skip(1) {
        let (name, value) = line.split_once(':')?;
        if name.eq_ignore_ascii_case("content-length") {
            return value.trim().parse().ok();
        }
    }
    None
}

pub(super) fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    body: &str,
    cors_origin: Option<&str>,
) -> Result<(), String> {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "Error",
    };
    let cors = cors_origin
        .filter(|origin| !origin.contains(['\r', '\n']))
        .map(|origin| {
            format!(
                "Access-Control-Allow-Origin: {}\r\nVary: Origin\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type, Authorization\r\n",
                origin
            )
        })
        .unwrap_or_default();
    let response = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\n{}Connection: close\r\n\r\n{}",
        status,
        reason,
        body.len(),
        cors,
        body
    );
    stream
        .write_all(response.as_bytes())
        .map_err(|e| format!("write: {}", e))?;
    Ok(())
}

pub(super) fn query_param<'a>(query: &'a str, name: &str) -> &'a str {
    query
        .split('&')
        .find_map(|part| part.strip_prefix(name)?.strip_prefix('='))
        .unwrap_or("")
}

#[cfg(test)]
mod tests {
    use super::*;

    struct MockReader<'a> {
        cursor: std::io::Cursor<&'a [u8]>,
        timeouts: Vec<Duration>,
    }

    impl<'a> MockReader<'a> {
        fn new(bytes: &'a [u8]) -> Self {
            Self {
                cursor: std::io::Cursor::new(bytes),
                timeouts: Vec::new(),
            }
        }
    }

    impl Read for MockReader<'_> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            self.cursor.read(buf)
        }
    }

    impl DeadlineRead for MockReader<'_> {
        fn set_chunk_timeout(&mut self, timeout: Duration) {
            self.timeouts.push(timeout);
        }
    }

    #[test]
    fn parse_content_length_header() {
        let header = "POST /x HTTP/1.1\r\nContent-Length: 12\r\nHost: 127.0.0.1\r\n";
        assert_eq!(parse_content_length(header), Some(12));
    }

    #[test]
    fn body_limit_never_expands_in_release_or_without_valid_validation_auth() {
        let host = Some("127.0.0.1:19246");
        let origin = Some("http://localhost:1420");
        let path = "/v1/validation/result?token=secret-tok";

        // Release builds must ALWAYS cap at MAX_HTTP_BODY_BYTES even with matching path/origin/token.
        assert_eq!(
            max_body_bytes_for_headers(false, "POST", path, host, origin, Some("secret-tok")),
            MAX_HTTP_BODY_BYTES
        );
        // Debug builds require POST + exact pathname + allowed host + validation origin + matching token.
        assert_eq!(
            max_body_bytes_for_headers(true, "POST", path, host, origin, Some("secret-tok")),
            MAX_VALIDATION_RESULT_BODY_BYTES
        );
        assert_eq!(
            max_body_bytes_for_headers(true, "POST", path, host, origin, Some("other-tok")),
            MAX_HTTP_BODY_BYTES
        );
        assert_eq!(
            max_body_bytes_for_headers(true, "GET", path, host, origin, Some("secret-tok")),
            MAX_HTTP_BODY_BYTES
        );
        assert_eq!(
            max_body_bytes_for_headers(
                true,
                "POST",
                path,
                Some("evil.example:19246"),
                origin,
                Some("secret-tok"),
            ),
            MAX_HTTP_BODY_BYTES
        );
        assert_eq!(
            max_body_bytes_for_headers(
                true,
                "POST",
                path,
                host,
                Some("https://evil.example"),
                Some("secret-tok"),
            ),
            MAX_HTTP_BODY_BYTES
        );
        assert_eq!(
            max_body_bytes_for_headers(
                true,
                "POST",
                "/v1/sources/x/snapshot?x= /v1/validation/result?token=secret-tok",
                host,
                origin,
                Some("secret-tok"),
            ),
            MAX_HTTP_BODY_BYTES
        );

        let oversized_len = MAX_HTTP_BODY_BYTES + 1;
        let raw = format!(
            "POST /v1/validation/result?token=secret-tok HTTP/1.1\r\nHost: 127.0.0.1:19246\r\nOrigin: http://localhost:1420\r\nContent-Length: {oversized_len}\r\n\r\n"
        );
        // Release mode rejects >2MB even with valid token.
        let mut reader = MockReader::new(raw.as_bytes());
        let err = read_http_request_with(
            &mut reader,
            Instant::now() + HTTP_REQUEST_READ_DEADLINE,
            false,
            Some("secret-tok"),
        )
        .unwrap_err();
        assert!(err.contains("too large"), "unexpected error: {err}");

        // Debug mode rejects >2MB when token does not match.
        let mut reader = MockReader::new(raw.as_bytes());
        let err = read_http_request_with(
            &mut reader,
            Instant::now() + HTTP_REQUEST_READ_DEADLINE,
            true,
            Some("different-tok"),
        )
        .unwrap_err();
        assert!(err.contains("too large"), "unexpected error: {err}");
    }

    #[test]
    fn http_request_read_enforces_total_deadline() {
        let now = Instant::now();
        assert_eq!(
            remaining_read_timeout(now + Duration::from_secs(5), now).unwrap(),
            HTTP_READ_CHUNK_TIMEOUT
        );
        assert_eq!(
            remaining_read_timeout(now + Duration::from_millis(300), now).unwrap(),
            Duration::from_millis(300)
        );
        assert!(remaining_read_timeout(now, now).is_err());

        let raw = b"GET /health HTTP/1.1\r\nHost: 127.0.0.1:19246\r\n\r\n";
        let mut reader = MockReader::new(raw);
        let expired = Instant::now() - Duration::from_millis(1);
        let err = read_http_request_with(&mut reader, expired, false, None).unwrap_err();
        assert!(err.contains("timed out"), "unexpected error: {err}");
        assert!(reader.timeouts.is_empty());
    }
}
