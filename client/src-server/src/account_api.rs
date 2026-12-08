//! Account and invite management for the admin. [`crate::auth::gate`] keeps
//! members and guests away from every `/api/accounts` route.

use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Extension, Json,
};

use crate::accounts::{AccountError, Identity};
use crate::state::AppState;

fn failure(error: AccountError) -> Response {
    let status = match error {
        AccountError::NotFound => StatusCode::NOT_FOUND,
        AccountError::Storage => StatusCode::INTERNAL_SERVER_ERROR,
        _ => StatusCode::BAD_REQUEST,
    };
    (status, error.message()).into_response()
}

fn unavailable() -> Response {
    (StatusCode::NOT_FOUND, "Accounts are not enabled.").into_response()
}

pub(crate) async fn overview(State(state): State<AppState>) -> Response {
    match state.auth.as_ref() {
        Some(auth) => Json(auth.accounts.overview().await).into_response(),
        None => unavailable(),
    }
}

pub(crate) async fn create_invite(State(state): State<AppState>) -> Response {
    let Some(auth) = state.auth.as_ref() else {
        return unavailable();
    };

    match auth.accounts.create_invite().await {
        Ok(invite) => Json(invite).into_response(),
        Err(error) => failure(error),
    }
}

pub(crate) async fn revoke_invite(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let Some(auth) = state.auth.as_ref() else {
        return unavailable();
    };

    match auth.accounts.revoke_invite(&id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => failure(error),
    }
}

pub(crate) async fn remove_account(
    State(state): State<AppState>,
    Extension(identity): Extension<Identity>,
    Path(id): Path<String>,
) -> Response {
    let Some(auth) = state.auth.as_ref() else {
        return unavailable();
    };

    match auth
        .accounts
        .remove_account(&id, &identity.account_id)
        .await
    {
        Ok(()) => {
            // The removed account's profiles and scores go to the admin.
            let released = tokio::task::spawn_blocking(move || {
                app_core::ProfileStore::load().release_owner(&id);
            })
            .await;
            if released.is_err() {
                tracing::warn!("could not hand over the removed account's profiles");
            }
            StatusCode::NO_CONTENT.into_response()
        }
        Err(error) => failure(error),
    }
}
