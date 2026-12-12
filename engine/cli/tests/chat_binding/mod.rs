use super::{COMPLETED, OWNER, Profile, fs, submit_args};
use vocs_engine_core::{IdKind, Ids, IntentId, SessionKind};
use vocs_engine_protocol::worker::RouteName;
use vocs_engine_store::{ChatRoute, Credentials, Intent, NewSession, Store};

struct FixtureIds;
impl Ids for FixtureIds {
    fn next(&mut self, kind: IdKind) -> String {
        format!("chat_{kind:?}")
    }
}

#[test]
fn ordinary_mailbox_cannot_read_or_prompt_an_interactive_session_even_with_owner_token() {
    let p = Profile::init();
    let workspace = fs::canonicalize(p.workspace())
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    let client = OWNER.into();
    let token = p.token(OWNER);
    let credentials = Credentials {
        client: &client,
        token: &token,
    };
    let route = ChatRoute::new(RouteName::ClaudeCode, "profile", "model", &workspace).unwrap();
    let mut store = Store::open(
        p.state().join("engine.sqlite3"),
        Default::default(),
        &mut || 1,
    )
    .unwrap()
    .into_chat(credentials, route)
    .unwrap();
    let id = store
        .create(
            Intent {
                credentials,
                id: &IntentId::new("chat").unwrap(),
                canonical: "chat",
            },
            NewSession {
                kind: SessionKind::Job,
                workspace: Some(workspace),
                predecessor: None,
            },
            &mut FixtureIds,
            &mut || 2,
        )
        .unwrap()
        .receipt
        .unwrap()
        .session_id;
    drop(store);
    let cfg = p.config(COMPLETED);
    let _server = p.serve(&cfg);
    p.rejects(
        OWNER,
        &["session", "get", "--session-id", id.as_str()],
        "NOT_AUTHORIZED",
    );
    p.rejects(
        OWNER,
        &submit_args(id.as_str(), "blocked", "0", "1"),
        "NOT_AUTHORIZED",
    );
    assert!(p.starts().is_empty());
}
