//! Optional sign-in gate for the self-hosted server.
//!
//! Enabled by setting `NIGHTINGALE_PASSWORD`. Three roles exist:
//!
//! - **Admin**: the first account, created at `/login` with the server
//!   password. Gets the full app and manages accounts and invite codes.
//! - **Member**: registers at `/register` with a one-use invite code from the
//!   admin. Gets the app without server administration.
//! - **Guest**: opens the invite link from the host screen's QR code
//!   (`/join?k=<guest key>`) and may only use the karaoke lobby: the `/join`
//!   page, the event WebSocket, media, and a short list of read-only or
//!   party commands. Party commands additionally need the join ticket a guest
//!   gets for entering the PIN.
//!
//! The server password is only asked for when the first account is created.
//! The guest key is derived from it, so changing it invalidates old QR links.

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::Next,
    response::{Html, IntoResponse, Redirect, Response},
    Form, Json,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::accounts::{AccountError, Accounts, Identity, Role};
use crate::state::AppState;

const COOKIE: &str = "ng_session";
const ACCOUNT_MAX_AGE_SECS: u64 = 30 * 24 * 60 * 60;
const GUEST_MAX_AGE_SECS: u64 = 7 * 24 * 60 * 60;
const FAILED_LOGIN_DELAY_MS: u64 = 750;

/// Branding the browser fetches before any cookie exists.
const PUBLIC_PATHS: &[&str] = &["/favicon.png", "/favicon.ico", "/apple-touch-icon.png"];

/// Pages that sign a visitor in, reachable without a session.
const SIGN_IN_PATHS: &[&str] = &["/login", "/setup", "/register", "/logout"];

/// Commands the guest lobby (`/join`) and the shared app shell may call.
/// Everything else needs a signed-in account.
const GUEST_COMMANDS: &[&str] = &[
    "frontend_ready",
    "load_interface_language",
    "load_songs",
    "load_songs_meta",
    "load_songs_by_hashes",
    "load_analysis_queue",
    "load_library_menu_items",
    "load_playback_queue",
    "get_media_endpoint",
    "song_request_lookup_guest",
    "song_request_enqueue_guest",
    "song_request_queue",
    "load_playback_status",
    "load_playback_progress",
    "load_playback_options",
    "load_party",
    "party_join",
    "party_resume",
    "party_leave",
    "party_queue_add",
    "party_queue_remove",
    "party_queue_move",
    "party_playback_command",
    "party_playback_control",
    "party_reaction",
];

/// Server administration: the library source, caches, analyzer setup,
/// backgrounds, and standing playlist watches. Members get everything else.
const ADMIN_COMMANDS: &[&str] = &[
    "set_library_source",
    "remove_library_source",
    "clear_library_source",
    "jellyfin_login",
    "navidrome_login",
    "plex_begin_pin",
    "plex_poll_pin",
    "plex_manual_login",
    "clear_videos_command",
    "clear_models_command",
    "clear_all",
    "read_log",
    "reanalyze_all",
    "trigger_setup",
    "add_custom_background_url",
    "remove_custom_background",
    "song_request_watch",
    "song_request_unwatch",
    "song_request_watch_check",
];

/// Settings a member's `save_config` cannot change. Members still save their
/// playback and library preferences through the same command.
pub(crate) const ADMIN_CONFIG_KEYS: &[&str] = &[
    "data_path",
    "cache_paths",
    "last_folder",
    "library_source",
    "library_sources",
    "custom_backgrounds",
    "whisper_model",
    "beam_size",
    "batch_size",
    "separator",
    "asr_engine",
    "align_backend",
    "vocal_detection_threshold_pct",
    "auto_analyze",
    "auto_rescan_seconds",
    "auto_analyze_new_content",
    "language",
    "language_overrides",
    "karaoke_enabled",
    "karaoke_pin",
    "karaoke_display_name",
    "karaoke_allow_guest_controls",
    "karaoke_fair_rotation",
    "karaoke_reactions",
    "karaoke_countdown",
    "song_request_guest_list_limit",
    "song_request_videos",
    "analyzer_setup_version",
];

/// Who the current request belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Access {
    Admin,
    Member,
    Guest,
}

pub struct AuthConfig {
    password_digest: [u8; 32],
    guest_token: String,
    pub(crate) accounts: Accounts,
}

impl AuthConfig {
    /// Returns `None` when the password is empty, which leaves the server open.
    ///
    /// # Errors
    ///
    /// Fails when the stored accounts exist but cannot be read.
    pub fn from_password(password: &str) -> std::io::Result<Option<Arc<Self>>> {
        if password.is_empty() {
            return Ok(None);
        }
        let password_digest: [u8; 32] = Sha256::digest(password.as_bytes()).into();
        let mut key = Sha256::new();
        key.update(b"nightingale-auth-v1\0");
        key.update(password.as_bytes());
        let key: [u8; 32] = key.finalize().into();

        Ok(Some(Arc::new(Self {
            password_digest,
            guest_token: hex(&hmac_sha256(&key, b"guest")),
            accounts: Accounts::load()?,
        })))
    }

    fn password_matches(&self, candidate: &str) -> bool {
        let digest: [u8; 32] = Sha256::digest(candidate.as_bytes()).into();
        constant_time_eq(&digest, &self.password_digest)
    }

    fn guest_cookie(&self) -> String {
        format!("g.{}", self.guest_token)
    }

    async fn identity_for(&self, headers: &HeaderMap) -> Option<Identity> {
        let token = cookie_value(headers)?.strip_prefix("u.")?;
        self.accounts.identity(token).await
    }

    fn is_guest(&self, headers: &HeaderMap) -> bool {
        cookie_value(headers)
            .is_some_and(|value| constant_time_eq(value.as_bytes(), self.guest_cookie().as_bytes()))
    }
}

/// Router middleware. A no-op when no password is configured.
pub(crate) async fn gate(
    State(state): State<AppState>,
    mut request: Request,
    next: Next,
) -> Response {
    let Some(auth) = state.auth.clone() else {
        request.extensions_mut().insert(Access::Admin);
        return next.run(request).await;
    };

    let path = request.uri().path().to_string();
    if PUBLIC_PATHS.contains(&path.as_str()) || SIGN_IN_PATHS.contains(&path.as_str()) {
        return next.run(request).await;
    }

    let identity = auth.identity_for(request.headers()).await;

    // Invite link from the host QR code: swap the key for a guest cookie and
    // drop it from the URL so it doesn't linger on screen or in history.
    if path == "/join" {
        if let Some(key) = query_param(request.uri().query(), "k") {
            if !constant_time_eq(key.as_bytes(), auth.guest_token.as_bytes()) {
                return (
                    StatusCode::FORBIDDEN,
                    "This invite link is no longer valid.",
                )
                    .into_response();
            }
            let target = join_target(request.uri().query());
            let mut response = Redirect::to(&target).into_response();
            if identity.is_none() {
                set_cookie(
                    &mut response,
                    &auth.guest_cookie(),
                    GUEST_MAX_AGE_SECS,
                    is_https(request.headers()),
                );
            }
            return response;
        }
    }

    if let Some(identity) = identity {
        let access = match identity.role {
            Role::Admin => Access::Admin,
            Role::Member => Access::Member,
        };
        if access == Access::Member && !member_allowed(&path) {
            return if is_api_path(&path) {
                (StatusCode::FORBIDDEN, "Only the admin can do this.").into_response()
            } else {
                Redirect::to("/").into_response()
            };
        }

        request.extensions_mut().insert(access);
        request.extensions_mut().insert(identity);
        return next.run(request).await;
    }

    if auth.is_guest(request.headers()) {
        return if guest_allowed(request.method(), &path) {
            request.extensions_mut().insert(Access::Guest);
            next.run(request).await
        } else if is_api_path(&path) {
            (
                StatusCode::FORBIDDEN,
                "Guests can only use the karaoke lobby.",
            )
                .into_response()
        } else {
            Redirect::to("/join").into_response()
        };
    }

    if is_api_path(&path) {
        (StatusCode::UNAUTHORIZED, "Sign in required.").into_response()
    } else {
        let next_path = request
            .uri()
            .path_and_query()
            .map_or("/", |value| value.as_str());
        Redirect::to(&format!("/login?next={}", encode_component(next_path))).into_response()
    }
}

fn member_allowed(path: &str) -> bool {
    if path == "/settings" || path == "/api/backgrounds/upload" || path.starts_with("/api/accounts")
    {
        return false;
    }

    path.strip_prefix("/api/cmd/")
        .is_none_or(|name| !ADMIN_COMMANDS.contains(&name))
}

fn guest_allowed(method: &Method, path: &str) -> bool {
    if path == "/join" || path == "/ws" || path == "/api/asset" || path == "/api/bootstrap" {
        return true;
    }
    if path.starts_with("/media/") {
        return true;
    }
    if let Some(name) = path.strip_prefix("/api/cmd/") {
        return method == Method::POST && GUEST_COMMANDS.contains(&name);
    }
    // Built frontend assets (scripts, styles, fonts, images) but no other pages.
    !is_api_path(path) && has_file_extension(path)
}

fn is_api_path(path: &str) -> bool {
    path.starts_with("/api/") || path == "/ws" || path.starts_with("/media/")
}

fn has_file_extension(path: &str) -> bool {
    path.rsplit('/')
        .next()
        .is_some_and(|segment| segment.contains('.'))
}

#[derive(Deserialize)]
pub(crate) struct LoginQuery {
    next: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct LoginForm {
    username: String,
    password: String,
    next: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct SetupForm {
    server_password: String,
    username: String,
    password: String,
    next: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct RegisterQuery {
    code: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct RegisterForm {
    code: String,
    username: String,
    password: String,
}

pub(crate) async fn login_page(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::extract::Query(query): axum::extract::Query<LoginQuery>,
) -> Response {
    let next = safe_next(query.next.as_deref());
    let Some(auth) = state.auth.as_ref() else {
        return Redirect::to(&next).into_response();
    };
    if auth.identity_for(&headers).await.is_some() {
        return Redirect::to(&next).into_response();
    }

    if auth.accounts.has_accounts().await {
        Html(render_login(&next, "", None)).into_response()
    } else {
        Html(render_setup(&next, "", None)).into_response()
    }
}

pub(crate) async fn login_submit(
    State(state): State<AppState>,
    headers: HeaderMap,
    Form(form): Form<LoginForm>,
) -> Response {
    let next = safe_next(form.next.as_deref());
    let Some(auth) = state.auth.as_ref() else {
        return Redirect::to(&next).into_response();
    };

    match auth.accounts.sign_in(&form.username, &form.password).await {
        Some(token) => signed_in(&next, &token, &headers),
        None => {
            fail_delay().await;
            tracing::warn!("failed login attempt");
            rejected(render_login(
                &next,
                &form.username,
                Some("Wrong username or password. Try again."),
            ))
        }
    }
}

/// Creates the first account, which becomes the admin. Proving knowledge of
/// the server password keeps a stranger from claiming a fresh server.
pub(crate) async fn setup_submit(
    State(state): State<AppState>,
    headers: HeaderMap,
    Form(form): Form<SetupForm>,
) -> Response {
    let next = safe_next(form.next.as_deref());
    let Some(auth) = state.auth.as_ref() else {
        return Redirect::to(&next).into_response();
    };

    if !auth.password_matches(&form.server_password) {
        fail_delay().await;
        tracing::warn!("failed admin setup attempt");
        return rejected(render_setup(
            &next,
            &form.username,
            Some("Wrong server password. Try again."),
        ));
    }

    match auth
        .accounts
        .create_admin(&form.username, &form.password)
        .await
    {
        Ok(token) => {
            tracing::info!("admin account created");
            signed_in(&next, &token, &headers)
        }
        Err(AccountError::SetupClosed) => Redirect::to("/login").into_response(),
        Err(error) => rejected(render_setup(&next, &form.username, Some(error.message()))),
    }
}

pub(crate) async fn register_page(
    State(state): State<AppState>,
    axum::extract::Query(query): axum::extract::Query<RegisterQuery>,
) -> Response {
    if state.auth.is_none() {
        return Redirect::to("/").into_response();
    }

    Html(render_register(
        query.code.as_deref().unwrap_or_default(),
        "",
        None,
    ))
    .into_response()
}

pub(crate) async fn register_submit(
    State(state): State<AppState>,
    headers: HeaderMap,
    Form(form): Form<RegisterForm>,
) -> Response {
    let Some(auth) = state.auth.as_ref() else {
        return Redirect::to("/").into_response();
    };

    match auth
        .accounts
        .register(&form.code, &form.username, &form.password)
        .await
    {
        Ok(token) => {
            tracing::info!("account registered with an invite code");
            if let Some(identity) = auth.accounts.identity(&token).await {
                create_own_profile(identity).await;
            }
            signed_in("/", &token, &headers)
        }
        Err(error) => {
            if error == AccountError::InviteInvalid {
                fail_delay().await;
                tracing::warn!("failed registration attempt");
            }
            rejected(render_register(
                &form.code,
                &form.username,
                Some(error.message()),
            ))
        }
    }
}

pub(crate) async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let (Some(auth), Some(token)) = (
        state.auth.as_ref(),
        cookie_value(&headers).and_then(|value| value.strip_prefix("u.")),
    ) {
        auth.accounts.sign_out(token).await;
    }

    let mut response = Redirect::to("/login").into_response();
    set_cookie(&mut response, "", 0, is_https(&headers));
    response
}

/// A new member starts with a profile under their username. A name someone
/// else already uses is left alone; the member then picks their own.
async fn create_own_profile(identity: Identity) {
    let created = tokio::task::spawn_blocking(move || {
        app_core::ProfileStore::load().create_profile(identity.username, Some(&identity.account_id))
    })
    .await;
    if !matches!(created, Ok(Ok(()))) {
        tracing::info!("no profile created for the new account");
    }
}

fn signed_in(next: &str, token: &str, headers: &HeaderMap) -> Response {
    let mut response = Redirect::to(next).into_response();
    set_cookie(
        &mut response,
        &format!("u.{token}"),
        ACCOUNT_MAX_AGE_SECS,
        is_https(headers),
    );
    response
}

fn rejected(page: String) -> Response {
    (StatusCode::UNPROCESSABLE_ENTITY, Html(page)).into_response()
}

async fn fail_delay() {
    tokio::time::sleep(std::time::Duration::from_millis(FAILED_LOGIN_DELAY_MS)).await;
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KaraokeInvite {
    url: Option<String>,
    qr_svg: Option<String>,
    /// Join code for guests who type the address instead of scanning.
    pin: String,
}

/// Guest invite link and QR for the host screen. Accounts only, via [`gate`].
pub(crate) async fn karaoke_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Json<KaraokeInvite> {
    let pin = app_core::AppConfig::load().karaoke_pin();
    let Some(base) = state.public_base(&headers) else {
        return Json(KaraokeInvite {
            url: None,
            qr_svg: None,
            pin,
        });
    };
    let mut url = format!(
        "{}/join?pin={}",
        base.trim_end_matches('/'),
        encode_component(&pin)
    );
    if let Some(auth) = state.auth.as_ref() {
        url.push_str("&k=");
        url.push_str(&auth.guest_token);
    }
    let qr_svg = app_core::qr_svg(&url).ok();
    Json(KaraokeInvite {
        url: Some(url),
        qr_svg,
        pin,
    })
}

const USERNAME_FIELD: &str = r#"<label for="username">Username</label>
  <input id="username" name="username" type="text" autocomplete="username" autocapitalize="none"
    spellcheck="false" minlength="3" maxlength="32" pattern="[A-Za-z0-9._\-]+" required"#;

fn render_login(next: &str, username: &str, error: Option<&str>) -> String {
    let fields = format!(
        r#"{USERNAME_FIELD} value="{username}" autofocus>
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required>
  <input type="hidden" name="next" value="{next}">"#,
        username = html_escape(username),
        next = html_escape(next),
    );

    render_page(&Page {
        title: "Sign in",
        intro: "Guests join by scanning the QR code on the host screen.",
        action: "/login",
        fields: &fields,
        submit: "Sign in",
        footer: r#"<p>Got an invite code? <a href="/register">Create an account</a></p>"#,
        error,
    })
}

fn render_setup(next: &str, username: &str, error: Option<&str>) -> String {
    let fields = format!(
        r#"<label for="server_password">Server password</label>
  <input id="server_password" name="server_password" type="password" autocomplete="off" required autofocus>
  {USERNAME_FIELD} value="{username}">
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required>
  <input type="hidden" name="next" value="{next}">"#,
        username = html_escape(username),
        next = html_escape(next),
    );

    render_page(&Page {
        title: "Create the admin account",
        intro: "This server has no accounts yet. Enter the server password once to create the admin account.",
        action: "/setup",
        fields: &fields,
        submit: "Create admin account",
        footer: "",
        error,
    })
}

fn render_register(code: &str, username: &str, error: Option<&str>) -> String {
    let fields = format!(
        r#"<label for="code">Invite code</label>
  <input id="code" name="code" type="text" autocomplete="off" autocapitalize="characters"
    spellcheck="false" maxlength="32" value="{code}" required>
  {USERNAME_FIELD} value="{username}">
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required>"#,
        code = html_escape(code),
        username = html_escape(username),
    );

    render_page(&Page {
        title: "Create an account",
        intro: "You need an invite code from the admin.",
        action: "/register",
        fields: &fields,
        submit: "Create account",
        footer: r#"<p>Already have an account? <a href="/login">Sign in</a></p>"#,
        error,
    })
}

struct Page<'a> {
    title: &'a str,
    intro: &'a str,
    action: &'a str,
    /// Trusted markup; every interpolated value is escaped by the caller.
    fields: &'a str,
    submit: &'a str,
    footer: &'a str,
    error: Option<&'a str>,
}

fn render_page(page: &Page<'_>) -> String {
    let error = page.error.map_or_else(String::new, |message| {
        format!(
            r#"<p class="error" role="alert">{}</p>"#,
            html_escape(message)
        )
    });
    let Page {
        title,
        intro,
        action,
        fields,
        submit,
        footer,
        error: _,
    } = page;
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>{title} · Nightingale</title>
<style>
  :root {{ color-scheme: dark; }}
  body {{ margin: 0; min-height: 100dvh; display: grid; place-items: center;
    font-family: system-ui, -apple-system, sans-serif; background: #09090b; color: #fafafa; }}
  form {{ box-sizing: border-box; width: min(26rem, 90vw); display: grid; gap: 0.9rem; padding: 2rem;
    border: 1px solid #27272a; border-radius: 0.75rem; background: #18181b; }}
  h1 {{ margin: 0; font-size: 1.35rem; }}
  p {{ margin: 0; color: #a1a1aa; font-size: 0.9rem; }}
  a {{ color: #c4b5fd; }}
  label {{ font-size: 0.85rem; color: #d4d4d8; }}
  input {{ min-width: 0; padding: 0.7rem 0.8rem; border-radius: 0.5rem; border: 1px solid #3f3f46;
    background: #09090b; color: inherit; font-size: 1rem; }}
  input:focus-visible, button:focus-visible, a:focus-visible {{ outline: 2px solid #a78bfa; outline-offset: 2px; }}
  button {{ padding: 0.75rem; border: 0; border-radius: 0.5rem; background: #fafafa;
    color: #09090b; font-weight: 600; font-size: 1rem; cursor: pointer; }}
  .error {{ color: #fca5a5; }}
</style>
</head>
<body>
<form method="post" action="{action}">
  <h1>{title}</h1>
  <p>{intro}</p>
  {error}
  {fields}
  <button type="submit">{submit}</button>
  {footer}
</form>
</body>
</html>"#
    )
}

fn set_cookie(response: &mut Response, value: &str, max_age: u64, secure: bool) {
    let secure = if secure { "; Secure" } else { "" };
    let cookie =
        format!("{COOKIE}={value}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Lax{secure}");
    if let Ok(value) = HeaderValue::from_str(&cookie) {
        response.headers_mut().append(header::SET_COOKIE, value);
    }
}

fn cookie_value(headers: &HeaderMap) -> Option<&str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(name, _)| *name == COOKIE)
        .map(|(_, value)| value)
}

fn is_https(headers: &HeaderMap) -> bool {
    headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.eq_ignore_ascii_case("https"))
}

fn query_param<'a>(query: Option<&'a str>, key: &str) -> Option<&'a str> {
    query?
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(name, _)| *name == key)
        .map(|(_, value)| value)
}

/// `/join` with every query parameter except the invite key.
fn join_target(query: Option<&str>) -> String {
    let rest: Vec<&str> = query
        .unwrap_or_default()
        .split('&')
        .filter(|pair| !pair.is_empty() && !pair.starts_with("k="))
        .collect();
    if rest.is_empty() {
        "/join".to_string()
    } else {
        format!("/join?{}", rest.join("&"))
    }
}

/// Only same-site absolute paths, so `next` can't bounce to another origin.
fn safe_next(next: Option<&str>) -> String {
    match next {
        Some(path) if path.starts_with('/') && !path.starts_with("//") && !path.contains('\\') => {
            path.to_string()
        }
        _ => "/".to_string(),
    }
}

fn encode_component(value: &str) -> String {
    percent_encoding::utf8_percent_encode(value, percent_encoding::NON_ALPHANUMERIC).to_string()
}

fn html_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn hmac_sha256(key: &[u8; 32], message: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut padded = [0_u8; BLOCK];
    padded[..key.len()].copy_from_slice(key);

    let mut inner = Sha256::new();
    inner.update(padded.map(|byte| byte ^ 0x36));
    inner.update(message);
    let inner = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(padded.map(|byte| byte ^ 0x5c));
    outer.update(inner);
    outer.finalize().into()
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes
        .iter()
        .fold(String::with_capacity(bytes.len() * 2), |mut out, byte| {
            let _ = write!(out, "{byte:02x}");
            out
        })
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right)
        .fold(0_u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}
