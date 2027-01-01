use super::*;

#[test]
fn bridge_binds_loopback_only() {
    assert!(bridge_bind_addr().starts_with("127.0.0.1:"));
}

#[test]
fn validation_routes_are_debug_build_only() {
    let (status, _) = route_request(
        "GET",
        "/v1/validation/session",
        String::new(),
        Some("http://localhost:1420"),
    )
    .unwrap();
    // Debug: handled by the validation router (200). Release: falls through to 404.
    assert_eq!(status, if cfg!(debug_assertions) { 200 } else { 404 });
}

#[test]
fn empty_snapshot_body_is_soft_400() {
    let (status, body) = apply_snapshot("browser.chromium", "   ").unwrap();
    assert_eq!(status, 400);
    assert!(body.contains("empty body"));
}

#[test]
fn snapshot_and_list_fresh() {
    let body = r#"{"appName":"Chrome","tabs":[{"id":"1","windowId":"w1","title":"Example","url":"https://example.com","active":true}]}"#;
    let (status, json) = apply_snapshot("browser.chromium", body).unwrap();
    assert_eq!(status, 200);
    assert!(json.contains("\"bundledExtensionVersion\""));
    let listed = list_desktop_bridge_targets_impl(Some("browser.chromium".into())).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].title, "Example");
    focus_desktop_bridge_target_impl(
        "browser.chromium".into(),
        "1".into(),
        Some("w1".into()),
        Some("https://example.com".into()),
    )
    .unwrap();
    let (st, json) = take_commands("browser.chromium").unwrap();
    assert_eq!(st, 200);
    assert!(json.contains("\"type\":\"focus\""));
    assert!(json.contains("\"url\":\"https://example.com\""));
    assert!(bundled_extension_version().is_some());
}

#[test]
fn long_poll_wakes_on_open_and_times_out_when_idle() {
    let source = "browser.long-poll-test";
    apply_snapshot(source, r#"{"tabs":[]}"#).unwrap();
    let started = Instant::now();
    let (st, json) = take_commands_waiting(source, 50).unwrap();
    assert_eq!(st, 200);
    assert!(!json.contains("\"type\":\"open\""));
    assert!(started.elapsed() >= Duration::from_millis(50));

    let waiter = thread::spawn(move || take_commands_waiting(source, 5_000).unwrap());
    thread::sleep(Duration::from_millis(50));
    let enqueued = Instant::now();
    open_desktop_bridge_url_impl(source.into(), "https://example.com".into()).unwrap();
    let (_, json) = waiter.join().unwrap();
    assert!(json.contains("\"type\":\"open\""));
    assert!(enqueued.elapsed() < Duration::from_secs(2));
}

#[test]
fn open_is_refused_without_a_live_extension() {
    let err = open_desktop_bridge_url_impl(
        "browser.never-connected".into(),
        "https://example.com".into(),
    )
    .unwrap_err();
    assert!(err.contains("stale"));
}

#[test]
fn history_events_and_config_roundtrip() {
    let source = "browser.chromium.test-history";
    let history = r#"{"appName":"Chrome","items":[{"id":"h1","title":"Docs","url":"https://example.com/docs","visitCount":3}]}"#;
    let (status, _) = apply_history(source, history).unwrap();
    assert_eq!(status, 200);
    let listed = list_desktop_bridge_history_impl(Some(source.into())).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].url, "https://example.com/docs");

    {
        let mut guard = bridge_state().lock().unwrap();
        guard
            .sources
            .get_mut(source)
            .unwrap()
            .pending_history_import = Some("import-1".into());
    }
    let (_, commands) = take_commands(source).unwrap();
    assert!(commands.contains("\"type\":\"history.import\""));
    assert!(commands.contains("\"batchSize\":500"));
    let imported = r#"{"requestId":"import-1","items":[{"id":"h2","title":"Old","url":"https://example.com/old"}]}"#;
    apply_history(source, imported).unwrap();
    let guard = bridge_state().lock().unwrap();
    let state = guard.sources.get(source).unwrap();
    assert_eq!(
        state.history.len(),
        1,
        "full import must not replace the live snapshot"
    );
    assert_eq!(state.history_imports["import-1"].received, 1);
    assert!(state.history_imports["import-1"].done);
    drop(guard);
    let status =
        desktop_bridge_history_import_status_impl(source.into(), "import-1".into()).unwrap();
    assert_eq!(status.items.len(), 1);
    assert!(status.done);

    let events = r#"{"events":[{"type":"tab.opened","ts":100,"tabId":"2","url":"https://example.com/new","title":"New"},{"type":"tab.activated","ts":101,"tabId":"2","url":"https://example.com/new"}]}"#;
    let (status, _) = apply_events(source, events).unwrap();
    assert_eq!(status, 200);
    let all = list_desktop_bridge_events_impl(Some(source.into()), None).unwrap();
    assert_eq!(all.len(), 2);
    let newer = list_desktop_bridge_events_impl(Some(source.into()), Some(100)).unwrap();
    assert_eq!(newer.len(), 1);
    assert_eq!(newer[0].event_type, "tab.activated");

    set_desktop_bridge_source_config_impl(source.into(), true, true, 45).unwrap();
    apply_snapshot(source, r#"{"tabs":[]}"#).unwrap();
    open_desktop_bridge_url_impl(source.into(), "https://example.com/open".into()).unwrap();
    let (st, json) = take_commands(source).unwrap();
    assert_eq!(st, 200);
    assert!(json.contains("\"type\":\"open\""));
    assert!(json.contains("\"type\":\"config\""));
    assert!(json.contains("\"autoCloseIdleTabs\":true"));
    assert!(json.contains("\"idleTimeoutMinutes\":45"));

    set_desktop_bridge_source_config_impl(source.into(), true, true, 10080).unwrap();
    let (st, json) = take_commands(source).unwrap();
    assert_eq!(st, 200);
    assert!(json.contains("\"idleTimeoutMinutes\":10080"));
}

fn request(method: &str, path: &str, host: &str) -> HttpRequest {
    HttpRequest {
        method: method.into(),
        path: path.into(),
        host: Some(host.into()),
        body: r#"{"tabs":[]}"#.into(),
        ..HttpRequest::default()
    }
}

#[test]
fn sources_routes_require_bearer_token() {
    let path = "/v1/sources/browser.chromium.auth-test/snapshot";
    let host = "127.0.0.1:19246";
    let missing = guard_and_route(request("POST", path, host), Some("tok")).unwrap();
    assert_eq!(missing.0, 401);

    let mut wrong = request("POST", path, host);
    wrong.authorization = Some("Bearer nope".into());
    assert_eq!(guard_and_route(wrong, Some("tok")).unwrap().0, 401);

    let mut no_server_token = request("POST", path, host);
    no_server_token.authorization = Some("Bearer tok".into());
    assert_eq!(guard_and_route(no_server_token, None).unwrap().0, 401);

    let mut ok = request("POST", path, host);
    ok.authorization = Some("Bearer tok".into());
    ok.origin = Some("chrome-extension://abc".into());
    assert_eq!(guard_and_route(ok, Some("tok")).unwrap().0, 200);
}

#[test]
fn rejected_extension_requests_raise_the_upgrade_hint() {
    let path = "/v1/sources/browser.chromium.auth-test/snapshot";
    let mut stale = request("POST", path, "127.0.0.1:19246");
    stale.origin = Some("chrome-extension://abc".into());
    assert_eq!(guard_and_route(stale, Some("tok")).unwrap().0, 401);
    assert!(unauthorized_extension_recently());
    assert!(version_below("0.3.8", MIN_EXTENSION_VERSION));
    assert!(!version_below("0.4.0", MIN_EXTENSION_VERSION));
    assert!(!version_below("0.10.0", MIN_EXTENSION_VERSION));
}

#[test]
fn foreign_host_or_web_origin_is_rejected_even_with_token() {
    let path = "/v1/sources/browser.chromium.auth-test/targets";
    let mut rebinding = request("GET", path, "evil.example:19246");
    rebinding.authorization = Some("Bearer tok".into());
    assert_eq!(guard_and_route(rebinding, Some("tok")).unwrap().0, 403);

    let mut web = request("GET", path, "localhost:19246");
    web.authorization = Some("Bearer tok".into());
    web.origin = Some("https://evil.example".into());
    assert_eq!(guard_and_route(web, Some("tok")).unwrap().0, 403);

    let mut health = request("GET", "/health", "127.0.0.1:19246");
    health.origin = Some("https://evil.example".into());
    assert_eq!(guard_and_route(health, Some("tok")).unwrap().0, 403);
}

#[test]
fn cors_is_only_granted_to_extension_origins() {
    assert_eq!(cors_origin_for(Some("https://evil.example")), None);
    assert_eq!(cors_origin_for(None), None);
    assert_eq!(
        cors_origin_for(Some("chrome-extension://abc")).as_deref(),
        Some("chrome-extension://abc")
    );
}

#[test]
fn pending_commands_queue_and_stay_bounded() {
    let source = "browser.chromium.queue-test";
    let body = r#"{"tabs":[{"id":"1","title":"A"}]}"#;
    apply_snapshot(source, body).unwrap();
    for i in 0..(PENDING_COMMAND_CAP + 3) {
        focus_desktop_bridge_target_impl(source.into(), i.to_string(), None, None).unwrap();
    }
    let (_, json) = take_commands(source).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    let ids: Vec<_> = parsed["commands"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["type"] == "focus")
        .map(|c| c["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(ids.len(), PENDING_COMMAND_CAP);
    assert_eq!(ids[0], "3", "oldest commands are dropped first");
}

#[test]
fn source_count_and_id_shape_are_bounded() {
    let mut state = BridgeState::default();
    for i in 0..MAX_SOURCES {
        assert!(state.source_entry(&format!("s{i}")).is_ok());
    }
    assert!(state.source_entry("one-too-many").is_err());
    assert!(
        state.source_entry("s0").is_ok(),
        "existing sources stay reachable"
    );
    assert!(BridgeState::default().source_entry("bad/id").is_err());
    assert!(BridgeState::default().source_entry("").is_err());
}

#[test]
fn history_imports_per_source_are_bounded() {
    let source = "browser.chromium.import-cap-test";
    for i in 0..HISTORY_IMPORTS_PER_SOURCE_CAP {
        let body = format!(r#"{{"requestId":"r{i}","items":[]}}"#);
        assert_eq!(apply_history(source, &body).unwrap().0, 200);
    }
    let body = r#"{"requestId":"overflow","items":[]}"#;
    assert_eq!(apply_history(source, body).unwrap().0, 400);
}

#[test]
fn connection_slots_are_capped_and_released() {
    let held: Vec<_> = (0..MAX_CONNECTIONS)
        .filter_map(|_| ConnectionSlot::acquire())
        .collect();
    // Other tests never open real connections, so the cap is exact here.
    assert_eq!(held.len(), MAX_CONNECTIONS);
    assert!(ConnectionSlot::acquire().is_none());
    drop(held);
    assert!(ConnectionSlot::acquire().is_some());
}

#[test]
fn options_preflight_succeeds_without_auth_but_still_checks_host_and_origin() {
    let path = "/v1/sources/browser.chromium.preflight/snapshot";
    let mut preflight = request("OPTIONS", path, "127.0.0.1:19246");
    preflight.origin = Some("chrome-extension://abc".into());
    preflight.body.clear();
    let (status, body) = guard_and_route(preflight, Some("tok")).unwrap();
    assert_eq!(status, 204);
    assert!(body.is_empty());

    let mut bad_origin = request("OPTIONS", path, "127.0.0.1:19246");
    bad_origin.origin = Some("https://evil.example".into());
    assert_eq!(guard_and_route(bad_origin, Some("tok")).unwrap().0, 403);

    let mut bad_host = request("OPTIONS", path, "evil.example:19246");
    bad_host.origin = Some("chrome-extension://abc".into());
    assert_eq!(guard_and_route(bad_host, Some("tok")).unwrap().0, 403);
}

#[test]
fn open_desktop_bridge_url_allows_http_https_and_rejects_dangerous_schemes() {
    let source = "browser.chromium.url-scheme-test";
    apply_snapshot(source, r#"{"tabs":[]}"#).unwrap();

    assert!(
        open_desktop_bridge_url_impl(source.into(), "https://example.com/a?b=1&c=2".into()).is_ok()
    );
    assert!(
        open_desktop_bridge_url_impl(source.into(), "http://localhost:3000/dev".into()).is_ok()
    );

    for bad in [
        "",
        "   ",
        "file:///etc/passwd",
        "FILE:///Users/test/secret.txt",
        "chrome://settings",
        "chrome-extension://abcdef/index.html",
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "about:blank",
        "https://example.com/bad\nheader",
        "https://example.com/has space",
        "not-a-url",
    ] {
        assert!(
            open_desktop_bridge_url_impl(source.into(), bad.into()).is_err(),
            "expected rejection for {bad:?}"
        );
    }
}

#[test]
fn history_dto_preserves_visit_timestamps_for_frecency_span() {
    let source = "browser.chromium.history-visits-test";
    apply_snapshot(source, r#"{"tabs":[]}"#).unwrap();
    apply_history(
        source,
        r#"{"history":[{"id":"h1","title":"Docs","url":"https://example.com/docs","visitCount":2,"visits":[1700000000000.0,1705000000000.0]}]}"#,
    )
    .unwrap();
    let items = list_desktop_bridge_history_impl(Some(source.into())).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(
        items[0].visits,
        Some(vec![1700000000000.0, 1705000000000.0])
    );
    let serialized = serde_json::to_value(&items[0]).unwrap();
    assert_eq!(
        serialized.get("visits"),
        Some(&serde_json::json!([1700000000000.0, 1705000000000.0]))
    );

    let request_id = begin_desktop_bridge_history_import_impl(source.into()).unwrap();
    apply_history(
        source,
        &format!(
            r#"{{"requestId":"{request_id}","done":true,"items":[{{"id":"h2","title":"API","url":"https://example.com/api","visits":[1710000000000.0]}}]}}"#,
        ),
    )
    .unwrap();
    let status = desktop_bridge_history_import_status_impl(source.into(), request_id).unwrap();
    assert!(status.done);
    assert_eq!(status.items.len(), 1);
    assert_eq!(status.items[0].visits, Some(vec![1710000000000.0]));
}
