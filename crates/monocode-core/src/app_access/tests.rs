use super::*;
use crate::{follow_up::State, notes::NoteUpsert};
use std::path::Path;

fn claude_usage(remaining: f64) -> crate::usage::Snapshot {
    crate::usage::Snapshot {
        windows: vec![crate::usage::Window {
            used_percent: 100.0 - remaining,
            minutes: 300,
            resets_at: None,
        }],
        ..Default::default()
    }
}

#[test]
fn claude_usage_gate_allows_above_slow_down_threshold() {
    let usage = claude_usage(20.1);
    for action in [
        UsageGateAction::Start,
        UsageGateAction::Send,
        UsageGateAction::Coordination,
    ] {
        assert_eq!(
            claude_usage_block(Kind::Claude, action, Some(&usage), 0),
            None
        );
    }
}

#[test]
fn claude_usage_gate_blocks_new_sessions_at_slow_down() {
    for remaining in [20.0, 10.1] {
        let usage = claude_usage(remaining);
        let percent = if remaining == 20.0 { "20" } else { "10.1" };
        assert_eq!(
            claude_usage_block(Kind::Claude, UsageGateAction::Start, Some(&usage), 0).unwrap(),
            format!("Claude usage at {percent}% remaining: slow-down, new sessions blocked")
        );
        assert_eq!(
            claude_usage_block(Kind::Claude, UsageGateAction::Send, Some(&usage), 0),
            None
        );
        assert_eq!(
            claude_usage_block(
                Kind::Claude,
                UsageGateAction::Coordination,
                Some(&usage),
                0
            ),
            None
        );
    }
}

#[test]
fn claude_usage_gate_blocks_starts_and_sends_at_stop() {
    for remaining in [10.0, 0.0] {
        let usage = claude_usage(remaining);
        let percent = if remaining == 0.0 { "0" } else { "10" };
        let expected =
            format!("Claude usage at {percent}% remaining: stop, Claude starts and sends blocked");
        for action in [UsageGateAction::Start, UsageGateAction::Send] {
            assert_eq!(
                claude_usage_block(Kind::Claude, action, Some(&usage), 0),
                Some(expected.clone())
            );
        }
        assert_eq!(
            claude_usage_block(
                Kind::Claude,
                UsageGateAction::Coordination,
                Some(&usage),
                0
            ),
            Some(format!("Claude usage at {percent}% remaining: stop, scheduled Claude runs and mailbox sends blocked"))
        );
    }
}

#[test]
fn claude_usage_gate_ignores_other_harnesses_and_unknown_usage() {
    let exhausted = claude_usage(0.0);
    assert_eq!(
        claude_usage_block(Kind::Codex, UsageGateAction::Start, Some(&exhausted), 0),
        None
    );
    assert_eq!(
        claude_usage_block(Kind::Claude, UsageGateAction::Send, None, 0),
        None
    );
    // Unknown or unavailable cache entries are represented by `None` and fail open.
    assert_eq!(claude_usage_block(Kind::Claude, UsageGateAction::Start, None, 0), None);
}

#[test]
fn claude_usage_gate_uses_only_the_five_hour_window_and_honors_reset() {
    let weekly_only = crate::usage::Snapshot {
        windows: vec![crate::usage::Window {
            used_percent: 100.0,
            minutes: 10_080,
            resets_at: None,
        }],
        ..Default::default()
    };
    assert_eq!(
        claude_usage_block(Kind::Claude, UsageGateAction::Start, Some(&weekly_only), 0),
        None
    );

    let mut reset = claude_usage(0.0);
    reset.windows[0].resets_at = Some(1);
    assert_eq!(
        claude_usage_block(Kind::Claude, UsageGateAction::Start, Some(&reset), 2),
        None
    );
}

fn model() -> Model {
    Model {
        id: "test-model".into(),
        name: "Test model".into(),
        alias_target: None,
        efforts: vec!["low".into(), "high".into()],
        default_effort: Some("low".into()),
        fast: true,
        thinking: false,
        default: true,
        tiers: vec![("fast".into(), "Fast".into())],
        controls: vec![ModelControl {
            id: "custom".into(),
            name: "Custom".into(),
            current: "a".into(),
            choices: vec![("a".into(), "A".into()), ("b".into(), "B".into())],
        }],
    }
}

#[test]
fn operator_launch_applies_validated_overrides_without_transferring_app_access() {
    let mut inherited = Settings {
        model: Some("test-model".into()),
        effort: Some("low".into()),
        operator: true,
        operator_enabled: true,
        orchestrator: true,
        plan: true,
        worktree_cwd: Some("/existing".into()),
        ..Default::default()
    };
    inherited
        .environment
        .insert("MONOCODE_APP_TOKEN".into(), "private".into());
    let input = json!({"prompt":"Review","model":"test-model","runtimeMode":"read-only","effort":"high","modelSettings":{"fast":"true","custom":"b","serviceTier":"fast"}});
    let settings = launch_settings(&input, "codex", inherited, Kind::Codex, &[model()]).unwrap();
    assert_eq!(settings.access, AccessMode::ReadOnly);
    assert_eq!(settings.effort.as_deref(), Some("high"));
    assert!(settings.fast);
    assert_eq!(settings.service_tier.as_deref(), Some("fast"));
    assert_eq!(settings.model_settings["custom"], "b");
    assert_eq!(settings.worktree_cwd.as_deref(), Some("/existing"));
    assert!(!settings.operator && !settings.orchestrator && !settings.plan);
    assert!(!settings.operator_enabled);
    assert!(settings.environment.is_empty());
    for bad in [
        json!({"model":"unknown"}),
        json!({"modelSettings":{"custom":"invalid"}}),
        json!({"effort":"unknown"}),
        json!({"modelSettings":{"custom":true}}),
    ] {
        assert!(
            launch_settings(&bad, "codex", Settings::default(), Kind::Codex, &[model()]).is_err(),
            "{bad}"
        );
    }
    let descriptor = model_description(Kind::Codex, &model());
    assert!(descriptor["settings"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s["id"] == "reasoningEffort"));
}

#[test]
fn operator_launch_replaces_an_inherited_model_missing_from_the_harness_catalog() {
    let mut fallback = Model {
        id: "claude-sonnet-5-5".into(),
        name: "Sonnet".into(),
        alias_target: None,
        efforts: vec!["low".into()],
        default_effort: Some("low".into()),
        fast: false,
        thinking: false,
        default: true,
        tiers: Vec::new(),
        controls: Vec::new(),
    };
    let settings = Settings {
        model: Some("gpt-6.2-sol".into()),
        effort: Some("high".into()),
        ..Default::default()
    };
    let settings = launch_settings(
        &json!({"prompt":"Continue"}),
        "claude",
        settings,
        Kind::Claude,
        &[fallback.clone()],
    )
    .unwrap();
    assert_eq!(settings.model.as_deref(), Some("claude-sonnet-5-5"));
    assert_eq!(settings.effort, None);

    fallback.default = false;
    let settings = launch_settings(
        &json!({"prompt":"Continue"}),
        "claude",
        Settings {
            model: Some("claude-sonnet-5-4".into()),
            ..Default::default()
        },
        Kind::Claude,
        &[fallback],
    )
    .unwrap();
    assert_eq!(settings.model.as_deref(), Some("claude-sonnet-5-5"));
}

#[test]
fn operator_launch_preserves_a_concrete_id_advertised_as_an_alias_target() {
    let alias = Model {
        id: "opus".into(),
        name: "Opus".into(),
        alias_target: Some("claude-opus-5-5".into()),
        efforts: vec!["low".into(), "high".into()],
        default_effort: Some("low".into()),
        fast: true,
        thinking: false,
        default: false,
        tiers: Vec::new(),
        controls: Vec::new(),
    };
    let settings = launch_settings(
        &json!({"prompt":"Continue","effort":"high"}),
        "claude",
        Settings {
            model: Some("claude:opus-5-5".into()),
            model_settings: [("context".into(), "1m".into())].into_iter().collect(),
            ..Default::default()
        },
        Kind::Claude,
        &[alias],
    )
    .unwrap();
    assert_eq!(settings.model.as_deref(), Some("claude-opus-5-5"));
    assert_eq!(settings.effort.as_deref(), Some("high"));
    assert_eq!(
        settings.model_settings.get("context").map(String::as_str),
        Some("1m")
    );
}

#[test]
fn operator_launch_validates_effort_against_exact_model_before_alias() {
    let alias = Model {
        id: "opus".into(),
        name: "Opus alias".into(),
        alias_target: Some("claude-opus-5-5".into()),
        efforts: vec!["low".into()],
        default_effort: Some("low".into()),
        fast: false,
        thinking: false,
        default: false,
        tiers: Vec::new(),
        controls: Vec::new(),
    };
    let exact = Model {
        id: "claude-opus-5-5".into(),
        name: "Opus 5.5".into(),
        alias_target: None,
        efforts: vec!["high".into()],
        default_effort: Some("high".into()),
        fast: false,
        thinking: false,
        default: false,
        tiers: Vec::new(),
        controls: Vec::new(),
    };
    let settings = launch_settings(
        &json!({"prompt":"Continue","model":"claude-opus-5-5","effort":"high"}),
        "claude",
        Settings::default(),
        Kind::Claude,
        &[alias, exact],
    )
    .unwrap();
    assert_eq!(settings.model.as_deref(), Some("claude-opus-5-5"));
    assert_eq!(settings.effort.as_deref(), Some("high"));
}

#[test]
fn inherited_models_require_catalog_discovery_before_launch() {
    assert!(launch_needs_model_catalog(
        &json!({"prompt":"Continue"}),
        &Settings {
            model: Some("claude:opus-5-5".into()),
            ..Default::default()
        }
    ));
    assert!(!launch_needs_model_catalog(
        &json!({"prompt":"Continue"}),
        &Settings::default()
    ));
}

#[test]
fn inherited_saved_model_survives_catalog_discovery_failure() {
    let input = json!({"prompt":"Continue"});
    let saved = Settings {
        model: Some("claude-opus-5-5".into()),
        effort: Some("high".into()),
        ..Default::default()
    };
    let models = launch_models_after_discovery(&input, Err("offline".into()), None).unwrap();
    assert!(models.is_empty());
    let launched = launch_settings(&input, "claude", saved, Kind::Claude, &models).unwrap();
    assert_eq!(launched.model.as_deref(), Some("claude-opus-5-5"));
    assert_eq!(launched.effort.as_deref(), Some("high"));
}

#[test]
fn explicit_model_still_requires_successful_catalog_discovery() {
    let input = json!({"prompt":"Continue", "model":"claude-opus-5-5"});
    assert_eq!(
        launch_models_after_discovery(&input, Err("offline".into()), None).unwrap_err(),
        "offline"
    );
}

#[test]
fn operator_thread_access_survives_reopen_without_enabling_other_sessions() {
    let dir = tempfile::tempdir().unwrap();
    for shared in [false, true] {
        let path = dir
            .path()
            .join(if shared { "shared.db" } else { "native.db" });
        let open = || {
            if shared {
                Store::open_monocode(&path).unwrap()
            } else {
                Store::open(&path).unwrap()
            }
        };
        let store = open();
        let caller = store.create("codex", "/project").unwrap();
        let other = store.create("codex", "/project").unwrap();
        store
            .save_agent_settings(
                caller.id,
                &Settings {
                    operator_enabled: true,
                    ..Default::default()
                },
            )
            .unwrap();
        drop(store);
        let store = open();
        let restored = store.agent_settings(caller.id).unwrap().unwrap();
        assert!(restored.operator_enabled);
        assert!(!restored.operator);
        assert!(
            !store
                .agent_settings(other.id)
                .unwrap()
                .unwrap_or_default()
                .operator_enabled
        );
    }
}

#[test]
fn operator_rejects_unknown_fields_and_mono_only_capabilities() {
    for (action, input) in [
        ("sessions.start", json!({"prompt":"x","sidebarHidden":true})),
        ("sessions.start", json!({"prompt":"x","reveal":"false"})),
        (
            "sessions.start",
            json!({"prompt":"x","runtimeMode":"unsafe"}),
        ),
        ("sessions.start", json!({"prompt":"x","placement":"left"})),
        ("sessions.start", json!({"prompt":"x","besideSessionId":1})),
        (
            "sessions.send",
            json!({"sessionId":1,"prompt":"x","notifyOnComplete":true}),
        ),
        ("artifacts.write", json!({"body":"x"})),
    ] {
        assert!(
            validate_operator(action, &input).is_err(),
            "{action}: {input}"
        );
    }
    assert!(prompt(&json!({"prompt":"/operator do something"})).is_err());
    assert!(validate_operator("sessions.archive", &json!({"sessionId":"desktop-uuid"})).is_ok());
    assert!(validate_operator(
        "sessions.start",
        &json!({"prompt":"x","placement":"down","besideSessionId":"uuid","effort":"high"})
    )
    .is_ok());
}

#[test]
fn conversation_pages_keep_source_cursors_prose_boundaries_and_character_caps() {
    let blocks = vec![
        json!({"id":"u1","role":"user","text":"/operator First"}),
        json!({"id":"tool","role":"tool","text":"private tool output"}),
        json!({"id":"a1","role":"assistant","text":"Earlier answer"}),
        json!({"id":"a2","role":"assistant","text":"🙂".repeat(205)}),
        json!({"id":"private","role":"assistant","text":"hidden","internal":true}),
        json!({"id":"draft","role":"user","text":"unsent","draft":true}),
        json!({"id":"u2","role":"user","text":"Second"}),
        json!({"id":"a3","role":"assistant","text":"Second answer"}),
    ];
    let newest = conversation_page(&blocks, &json!({"limit":1,"maxChars":200})).unwrap();
    assert_eq!(newest["turns"][0]["turnId"], "u2");
    assert_eq!(newest["nextBefore"], "u2");
    let older = conversation_page(
        &blocks,
        &json!({"before":newest["nextBefore"],"limit":1,"maxChars":200}),
    )
    .unwrap();
    assert_eq!(older["turns"][0]["user"]["text"], "First");
    assert_eq!(older["turns"][0]["earlierAssistantMessages"], 1);
    assert_eq!(
        older["turns"][0]["assistant"]["text"]
            .as_str()
            .unwrap()
            .chars()
            .count(),
        200
    );
    assert_eq!(older["turns"][0]["assistant"]["truncated"], true);
    assert!(older["nextBefore"].is_null());
    assert!(conversation_page(&blocks, &json!({"before":"missing"})).is_err());
}

#[test]
fn conversation_pages_read_a_long_message_through_char_offsets() {
    let long = format!("{}{}", "a".repeat(6000), "🙂".repeat(500));
    let blocks = vec![
        json!({"id":"u1","role":"user","text":"Go"}),
        json!({"id":"a1","role":"assistant","text":long}),
    ];
    let first = conversation_page(&blocks, &json!({"limit":1,"maxChars":6000})).unwrap();
    let answer = &first["turns"][0]["assistant"];
    assert_eq!(answer["truncated"], true);
    assert_eq!(answer["nextCharOffset"], 6000);
    assert_eq!(answer["totalChars"], 6500);
    let rest = conversation_page(
        &blocks,
        &json!({"limit":1,"maxChars":6000,"charOffset":answer["nextCharOffset"]}),
    )
    .unwrap();
    let rest = &rest["turns"][0]["assistant"];
    assert_eq!(rest["text"], "🙂".repeat(500));
    assert_eq!(rest["truncated"], false);
    assert_eq!(rest["charOffset"], 6000);
    assert!(rest.get("nextCharOffset").is_none());
    let joined = format!(
        "{}{}",
        answer["text"].as_str().unwrap(),
        rest["text"].as_str().unwrap()
    );
    assert_eq!(joined, long);
    assert!(
        crate::mono::api::validate("sessions.read", &json!({"sessionId":1,"charOffset":"x"}))
            .is_err()
    );
    assert!(
        crate::mono::api::validate("sessions.read", &json!({"sessionId":1,"charOffset":10}))
            .is_ok()
    );
}

#[test]
fn char_offsets_count_like_reports_and_say_when_they_overshoot() {
    let blocks = vec![
        json!({"id":"u1","role":"user","text":"Go"}),
        json!({"id":"a1","role":"assistant","text":"  one\r\ntwo\rthree  "}),
    ];
    let page = conversation_page(&blocks, &json!({"limit":1,"maxChars":200})).unwrap();
    assert_eq!(page["turns"][0]["assistant"]["text"], "one\ntwo\nthree");
    let past = conversation_page(&blocks, &json!({"limit":1,"charOffset":50})).unwrap();
    let past = &past["turns"][0]["assistant"];
    assert_eq!(past["text"], "");
    assert_eq!(past["totalChars"], 13);
    assert_eq!(past["pastEnd"], true);
    let at_end = conversation_page(&blocks, &json!({"limit":1,"charOffset":13})).unwrap();
    assert_eq!(
        at_end["turns"][0]["assistant"]["pastEnd"], true,
        "nothing is left at the end"
    );
    let last = conversation_page(&blocks, &json!({"limit":1,"charOffset":12})).unwrap();
    assert_eq!(last["turns"][0]["assistant"]["text"], "e");
    assert!(last["turns"][0]["assistant"].get("pastEnd").is_none());
}

/// Calls written to #1341's instructions repeat a page's nextCharOffset
/// without a limit; that keeps working, and reads on in the latest message.
#[test]
fn char_offsets_without_a_limit_read_on_in_the_latest_message() {
    let long = "x".repeat(300);
    let blocks = vec![
        json!({"id":"u1","role":"user","text":"First"}),
        json!({"id":"a1","role":"assistant","text":"Earlier answer"}),
        json!({"id":"u2","role":"user","text":"Second"}),
        json!({"id":"a2","role":"assistant","text":format!("{long}THE END")}),
    ];
    let first = conversation_page(&blocks, &json!({"maxChars":300})).unwrap();
    assert_eq!(first["turns"].as_array().unwrap().len(), 2);
    let next = first["turns"][1]["assistant"]["nextCharOffset"].clone();
    assert_eq!(next, 300);
    let page = conversation_page(&blocks, &json!({"maxChars":300,"charOffset":next})).unwrap();
    assert_eq!(page["turns"].as_array().unwrap().len(), 1);
    assert_eq!(page["turns"][0]["turnId"], "u2");
    assert_eq!(page["turns"][0]["assistant"]["text"], "THE END");
    // An explicit limit still pages several exchanges, as it did before.
    let both = conversation_page(&blocks, &json!({"limit":2,"charOffset":5})).unwrap();
    assert_eq!(both["turns"].as_array().unwrap().len(), 2);
    assert_eq!(both["turns"][0]["assistant"]["text"], "er answer");
}

/// The completion report's suggested `sessions.read` call, run the way the
/// host runs it, must return exactly the part the report cut.
#[test]
fn completion_report_read_calls_reach_the_cut_text_in_both_stores() {
    use crate::response::{completion_report, read_call, TurnEnd};
    let mono = crate::mono::Mono {
        projects: vec!["/work/other".into(), "/work/repo".into()],
        ..Default::default()
    };
    let answer = format!(
        "Findings:\r\n{}THE CONCLUSION",
        "line of detail\r\n".repeat(1500)
    );
    let expected = crate::response::normalized(&answer);
    let tool = serde_json::to_string(&crate::tool::ToolCall {
        state: crate::tool::ToolState::Completed,
        ..crate::tool::ToolCall::new("t", "Read")
    })
    .unwrap();
    let mut transcript = crate::transcript::Transcript::default();
    for (role, text) in [
        ("user", "Investigate"),
        ("assistant", "Reading..."),
        ("tool", tool.as_str()),
        ("assistant", answer.as_str()),
        ("assistant", "\n\n"),
    ] {
        transcript.begin(role);
        transcript.append(text);
    }
    for shared in [false, true] {
        let mut store = if shared {
            Store::open_monocode(Path::new(":memory:")).unwrap()
        } else {
            Store::open(Path::new(":memory:")).unwrap()
        };
        let session = store.create("codex", "/work/repo").unwrap();
        store.write_rows(session.id, 0, &transcript.rows).unwrap();
        let rows = store.load(session.id).unwrap().rows;
        let call = read_call(session.id, mono.session_project(&session.cwd).as_deref());
        let report = completion_report(&rows, TurnEnd::Unknown, call.as_ref(), 12000);
        assert!(report.chars().count() <= 12000);
        let (marker, tail) = report.split_once("\n\n").unwrap();
        assert!(expected.ends_with(tail) && tail.ends_with("THE CONCLUSION"));
        let omitted = expected.chars().count() - tail.chars().count();
        assert!(marker.starts_with(&format!(
            "[the first {omitted} of {} characters",
            expected.chars().count()
        )));
        let json = &marker[marker.find('{').unwrap()..=marker.find('}').unwrap()];
        let mut input: Value = serde_json::from_str(json).unwrap();
        // The host's path: validate, resolve the Mono project, filter by cwd.
        crate::mono::api::validate("sessions.read", &input).unwrap();
        let project = mono.project(input["project"].as_str()).unwrap();
        assert!(store
            .sessions()
            .unwrap()
            .iter()
            .any(|s| s.id == session.id && s.cwd == project));
        let mut read = String::new();
        while read.chars().count() < omitted {
            let page = store
                .app_conversation(session.id, &input, false, false)
                .unwrap();
            let message = &page["turns"][0]["assistant"];
            read.push_str(message["text"].as_str().unwrap());
            input["charOffset"] = message["nextCharOffset"].clone();
            crate::mono::api::validate("sessions.read", &input).unwrap();
        }
        let cut: String = read.chars().take(omitted).collect();
        assert_eq!(format!("{cut}{tail}"), expected, "shared store: {shared}");
    }
    // A session outside the Mono's projects can't be read, so no call is offered.
    assert_eq!(mono.session_project("/elsewhere"), None);
    assert_eq!(
        mono.session_project("repo"),
        None,
        "a name match isn't the session's cwd"
    );
}

#[test]
fn operator_notes_support_desktop_ids_partial_updates_empty_bodies_and_pagination() {
    let store = Store::open_monocode(Path::new(":memory:")).unwrap();
    let caller = store.create("codex", "/project").unwrap();
    let original = store
        .upsert_note(&NoteUpsert {
            id: "desktop-note-uuid".into(),
            title: "Original".into(),
            body: "Original body".into(),
            tags: vec!["keep".into()],
            source_cwd: Some("/project".into()),
            ..Default::default()
        })
        .unwrap();
    let updated = notes_action(
        &store,
        caller.id,
        "update",
        "notes.write",
        &json!({"id":original.id,"body":""}),
        &["/project".into()],
    )
    .unwrap();
    assert_eq!(updated["title"], "Original");
    assert_eq!(updated["body"], "");
    assert_eq!(updated["tags"], json!(["keep"]));
    assert!(
        updated["sourceSessionId"].is_null(),
        "an update keeps the original note provenance"
    );
    let alias = crate::store::desktop_session_handle(&original.id) as u64;
    let restored = notes_action(
        &store,
        caller.id,
        "legacy-read",
        "notes.read",
        &json!({"id":alias}),
        &["/project".into()],
    )
    .unwrap();
    assert_eq!(restored["id"], original.id);
    let created = notes_action(
        &store,
        caller.id,
        "create",
        "notes.write",
        &json!({"body":"# Inferred title\n\nUseful preview","tags":["#Work"]}),
        &["/project".into()],
    )
    .unwrap();
    assert_eq!(created["title"], "Inferred title");
    assert_eq!(created["tags"], json!(["work"]));
    let again = notes_action(
        &store,
        caller.id,
        "create",
        "notes.write",
        &json!({"body":"# Inferred title\n\nUseful preview","tags":["#Work"]}),
        &["/project".into()],
    )
    .unwrap();
    assert_eq!(created["id"], again["id"]);
    let page = notes_action(
        &store,
        caller.id,
        "list",
        "notes.list",
        &json!({"limit":1,"offset":1}),
        &["/project".into()],
    )
    .unwrap();
    assert_eq!(page["total"], 2);
    assert_eq!(page["notes"].as_array().unwrap().len(), 1);
    let unscoped = store
        .upsert_note(&NoteUpsert {
            id: "global-note".into(),
            title: "Global".into(),
            body: "Keep global".into(),
            ..Default::default()
        })
        .unwrap();
    let edited = notes_action(
        &store,
        caller.id,
        "global-edit",
        "notes.write",
        &json!({"id":unscoped.id,"title":"Still global"}),
        &["/project".into()],
    )
    .unwrap();
    assert!(edited["sourceCwd"].is_null());
    assert!(notes_action(
        &store,
        caller.id,
        "read",
        "notes.read",
        &json!({"id":original.id}),
        &["/other".into()]
    )
    .is_err());
}

#[test]
fn launch_identity_and_unsent_prompt_survive_reopen_without_duplicate_sessions() {
    let dir = tempfile::tempdir().unwrap();
    for shared in [false, true] {
        let path = dir
            .path()
            .join(if shared { "shared.db" } else { "legacy.db" });
        let open = || {
            if shared {
                Store::open_monocode(&path).unwrap()
            } else {
                Store::open(&path).unwrap()
            }
        };
        let store = open();
        let caller = store.create("codex", "/project").unwrap();
        let (child, fresh) = store
            .create_app_session(caller.id, "start", "fingerprint", "codex", "/project")
            .unwrap();
        assert!(fresh);
        store.save_started_link(child.id, caller.id).unwrap();
        store
            .prepare_app_prompt(child.id, "start", "Saved request")
            .unwrap();
        assert!(store.draft_sessions().unwrap().contains(&child.id));
        assert!(!store
            .session_sidebar_metadata(&["/project".into()])
            .sidebar_hidden
            .contains(&child.id));
        drop(store);
        let store = open();
        let (retried, fresh) = store
            .create_app_session(caller.id, "start", "fingerprint", "codex", "/project")
            .unwrap();
        assert!(!fresh);
        assert_eq!(retried.id, child.id);
        assert_eq!(store.sessions().unwrap().len(), 2);
        assert_eq!(
            store.follow_ups(child.id).unwrap().draft.unwrap().text,
            "Saved request"
        );
        assert!(store
            .create_app_session(caller.id, "start", "different", "codex", "/project")
            .is_err());
        let page = store
            .app_conversation(child.id, &json!({}), false, true)
            .unwrap();
        assert_eq!(page["hasDraft"], true);
        store
            .save_follow_ups(
                child.id,
                &State {
                    revision: 2,
                    ..Default::default()
                },
            )
            .unwrap();
    }
}

#[test]
fn rolled_back_launch_reservation_can_be_retried_with_the_same_request_id() {
    for shared in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path().join("project");
        std::fs::create_dir(&project).unwrap();
        crate::git::git(&project, &["init", "-b", "main"]).unwrap();
        crate::git::git(&project, &["config", "user.name", "Native review"]).unwrap();
        crate::git::git(&project, &["config", "user.email", "native@example.invalid"]).unwrap();
        std::fs::write(project.join("file"), "contents\n").unwrap();
        crate::git::git(&project, &["add", "file"]).unwrap();
        crate::git::git(&project, &["-c", "commit.gpgsign=false", "commit", "-m", "Initial"]).unwrap();
        let project = project.to_string_lossy().into_owned();
        let mut store = if shared {
            Store::open_monocode(Path::new(":memory:")).unwrap()
        } else {
            Store::open(Path::new(":memory:")).unwrap()
        };
        let caller = store.create("codex", &project).unwrap();
        let (first, fresh) = store
            .create_app_session(caller.id, "late-denial", "same-fingerprint", "claude", &project)
            .unwrap();
        assert!(fresh);
        let checkout = crate::git::create_worktree(Path::new(&project), "HEAD", first.id).unwrap();

        store.rollback_app_launch(
            caller.id,
            "late-denial",
            "same-fingerprint",
            first.id,
            Path::new(&project),
            Some(&checkout),
        ).unwrap();
        assert!(!checkout.exists());
        assert_eq!(crate::git::worktrees(Path::new(&project)).unwrap().len(), 1);

        let (retry, fresh) = store
            .create_app_session(caller.id, "late-denial", "same-fingerprint", "claude", &project)
            .unwrap();
        assert!(fresh);
        assert_eq!(store.sessions().unwrap().len(), 2);
        assert_eq!(retry.provider, "claude");
    }
}
