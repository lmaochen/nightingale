use app_api::CommandError;
use axum::{
    extract::{Path as AxumPath, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde_json::Value;

use crate::accounts::Identity;
use crate::auth::{Access, ADMIN_CONFIG_KEYS};
use crate::remote::REMOTE_COMMANDS;
use crate::state::AppState;

const PROFILE_COMMANDS: &[&str] = &[
    "load_profiles",
    "create_profile",
    "switch_profile",
    "delete_profile",
    "add_score",
];

pub(crate) struct ApiError(CommandError);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.0.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        (status, self.0.to_string()).into_response()
    }
}

pub(crate) async fn handle_cmd(
    State(state): State<AppState>,
    Extension(access): Extension<Access>,
    identity: Option<Extension<Identity>>,
    AxumPath(name): AxumPath<String>,
    body: Option<Json<Value>>,
) -> Result<Json<Value>, ApiError> {
    let mut payload = body.map(|Json(value)| value).unwrap_or(Value::Null);
    if access == Access::Member && name == "save_config" {
        keep_admin_settings(&mut payload);
    }
    if PROFILE_COMMANDS.contains(&name.as_str()) {
        let owner = identity
            .filter(|_| access == Access::Member)
            .map(|Extension(identity)| identity.account_id);
        set_profile_owner(&mut payload, owner);
    }

    app_api::dispatch(state.commands.clone(), &name, payload)
        .await
        .map(Json)
        .map_err(ApiError)
}

/// Profile commands act on the caller's own profiles. The owner always comes
/// from the session, never from the request: a member's account, or nobody
/// for the admin, who keeps the shared profiles.
fn set_profile_owner(payload: &mut Value, owner: Option<String>) {
    if !payload.is_object() {
        *payload = Value::Object(serde_json::Map::new());
    }
    let Some(args) = payload.as_object_mut() else {
        return;
    };

    match owner {
        Some(owner) => args.insert("owner".to_string(), Value::String(owner)),
        None => args.remove("owner"),
    };
}

/// Members save playback and library preferences through `save_config`, which
/// carries the whole config. Their copy of every admin setting is replaced
/// with the stored value, so only the admin can change those.
fn keep_admin_settings(payload: &mut Value) {
    let Some(config) = payload.get_mut("config").and_then(Value::as_object_mut) else {
        return;
    };
    let Ok(Value::Object(mut stored)) = serde_json::to_value(app_core::AppConfig::load()) else {
        config.clear();
        return;
    };

    for key in ADMIN_CONFIG_KEYS {
        match stored.remove(*key) {
            Some(value) => config.insert((*key).to_string(), value),
            None => config.remove(*key),
        };
    }
}

/// Same dispatch as [`handle_cmd`], restricted to [`REMOTE_COMMANDS`].
/// Rejecting unknown names here (rather than only hiding them in the phone UI)
/// keeps the LAN surface honest when someone pokes the endpoint by hand.
pub(crate) async fn handle_remote_cmd(
    State(state): State<AppState>,
    AxumPath(name): AxumPath<String>,
    body: Option<Json<Value>>,
) -> Response {
    if !REMOTE_COMMANDS.contains(&name.as_str()) {
        return (
            StatusCode::FORBIDDEN,
            "command is not available to remote clients",
        )
            .into_response();
    }

    let mut payload = body.map(|Json(value)| value).unwrap_or(Value::Null);
    if PROFILE_COMMANDS.contains(&name.as_str()) {
        set_profile_owner(&mut payload, None);
    }

    match app_api::dispatch(state.commands.clone(), &name, payload).await {
        Ok(value) => Json(value).into_response(),
        Err(error) => ApiError(error).into_response(),
    }
}
