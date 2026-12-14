//! The foreground engine chooses a binding once, never from an incoming mailbox request.
use super::{Connection, Credentials, Result, Scope, Store, allow, params};
use vocs_engine_protocol::worker::RouteName;

#[derive(Clone)]
pub struct ChatRoute {
    pub(super) key: String,
    workspace: String,
}

impl ChatRoute {
    /// Profile is a non-secret local reference, never a credential or an environment dump.
    pub fn new(provider: RouteName, profile: &str, model: &str, workspace: &str) -> Result<Self> {
        for field in [profile, model, workspace] {
            allow(
                !field.trim().is_empty()
                    && field.len() <= 4096
                    && !field.chars().any(char::is_control),
            )?;
        }
        Ok(Self {
            key: serde_json::json!([
                "subscription:text-only:v1",
                provider,
                profile,
                model,
                workspace
            ])
            .to_string(),
            workspace: workspace.into(),
        })
    }
}

impl Store {
    /// Only the foreground host calls this. A normal open always selects offline Pi.
    pub fn into_chat(mut self, auth: Credentials<'_>, route: ChatRoute) -> Result<Self> {
        self.check()?;
        allow(self.chat.is_none())?;
        check(
            &self.db,
            auth,
            Scope::WorkspaceCreate(&route.workspace),
            Some(&route),
        )?;
        self.chat = Some(route);
        Ok(self)
    }
}

pub(super) fn check(
    db: &Connection,
    auth: Credentials<'_>,
    scope: Scope<'_>,
    chat: Option<&ChatRoute>,
) -> Result<()> {
    if let Some(route) = chat {
        // init issues the original owner token with both scopes. grant create can only
        // issue one scope per fresh token, even when a delegate names itself "owner".
        allow(auth.client.as_str() == "owner")?;
        if let Scope::WorkspaceCreate(path) = scope {
            allow(path == route.workspace)?;
        }
        allow(db.query_row("SELECT count(*)=2 FROM grants WHERE client_id='owner' AND token=?1 AND revoked_ms IS NULL AND can_view=1 AND can_control=1 AND ((scope='bot_create' AND target='') OR (scope='workspace_create' AND target=?2))", params![auth.token, route.workspace], |r| r.get(0))?)?;
    }
    if let Scope::Session(id) = scope {
        let expected = chat.map_or("pi:offline", |route| route.key.as_str());
        allow(db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1 AND route=?2)",
            params![id.as_str(), expected],
            |r| r.get(0),
        )?)?;
    }
    Ok(())
}
