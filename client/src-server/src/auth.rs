//! Optional password gate for the self-hosted server.
//!
//! Enabled by setting `NIGHTINGALE_PASSWORD`. Two roles exist:
//!
//! - **Admin**: signs in at `/login` with the password and gets the full app.
//! - **Guest**: opens the invite link from the host screen's QR code
//!   (`/join?k=<guest key>`) and may only use the karaoke lobby: the `/join`
//!   page, the event WebSocket, media, and a short list of read-only or
//!   party commands. Party commands additionally need the join ticket a guest
//!   gets for entering the PIN.
//!
//! Both session cookies are HMACs of a key derived from the password, so
//! changing the password signs everyone out and invalidates old QR links.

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

use crate::state::AppState;

const COOKIE: &str = "ng_session";
const ADMIN_MAX_AGE_SECS: u64 = 30 * 24 * 60 * 60;
const GUEST_MAX_AGE_SECS: u64 = 7 * 24 * 60 * 60;
const FAILED_LOGIN_DELAY_MS: u64 = 750;

/// Branding the browser fetches before any cookie exists.
const PUBLIC_PATHS: &[&str] = &["/favicon.png", "/favicon.ico", "/apple-touch-icon.png"];

/// Commands the guest lobby (`/join`) and the shared app shell may call.
/// Everything else (settings, library management, analysis, cache, profiles,
/// backgrounds, config) needs an admin session.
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

/// Who the current request belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Access {
    Admin,
    Guest,
}

pub struct AuthConfig {
    password_digest: [u8; 32],
    admin_token: String,
    guest_token: String,
}

impl AuthConfig {
    /// Returns `None` when the password is empty, which leaves the server open.
    pub fn from_password(password: &str) -> Option<Arc<Self>> {
        if password.is_empty() {
            return None;
        }
        let password_digest: [u8; 32] = Sha256::digest(password.as_bytes()).into();
        let mut key = Sha256::new();
        key.update(b"nightingale-auth-v1\0");
        key.update(password.as_bytes());
        let key: [u8; 32] = key.finalize().into();

        Some(Arc::new(Self {
            password_digest,
            admin_token: format!("a.{}", hex(&hmac_sha256(&key, b"admin"))),
            guest_token: hex(&hmac_sha256(&key, b"guest")),
        }))
    }

    fn password_matches(&self, candidate: &str) -> bool {
        let digest: [u8; 32] = Sha256::digest(candidate.as_bytes()).into();
        constant_time_eq(&digest, &self.password_digest)
    }

    fn guest_cookie(&self) -> String {
        format!("g.{}", self.guest_token)
    }

    fn access_for(&self, headers: &HeaderMap) -> Option<Access> {
        let value = cookie_value(headers)?;
        if constant_time_eq(value.as_bytes(), self.admin_token.as_bytes()) {
            Some(Access::Admin)
        } else if constant_time_eq(value.as_bytes(), self.guest_cookie().as_bytes()) {
            Some(Access::Guest)
        } else {
            None
        }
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
    if PUBLIC_PATHS.contains(&path.as_str()) || path == "/login" || path == "/logout" {
        return next.run(request).await;
    }

    let access = auth.access_for(request.headers());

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
            if access != Some(Access::Admin) {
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

    match access {
        Some(Access::Admin) => {
            request.extensions_mut().insert(Access::Admin);
            next.run(request).await
        }
        Some(Access::Guest) => {
            if guest_allowed(request.method(), &path) {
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
            }
        }
        None => {
            if is_api_path(&path) {
                (StatusCode::UNAUTHORIZED, "Sign in required.").into_response()
            } else {
                let next_path = request
                    .uri()
                    .path_and_query()
                    .map_or("/", |value| value.as_str());
                Redirect::to(&format!("/login?next={}", encode_component(next_path)))
                    .into_response()
            }
        }
    }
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
    error: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct LoginForm {
    password: String,
    next: Option<String>,
}

pub(crate) async fn login_page(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::extract::Query(query): axum::extract::Query<LoginQuery>,
) -> Response {
    let next = safe_next(query.next.as_deref());
    match state.auth.as_ref() {
        None => Redirect::to(&next).into_response(),
        Some(auth) if auth.access_for(&headers) == Some(Access::Admin) => {
            Redirect::to(&next).into_response()
        }
        Some(_) => Html(render_login(&next, query.error.is_some())).into_response(),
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

    if !auth.password_matches(&form.password) {
        tokio::time::sleep(std::time::Duration::from_millis(FAILED_LOGIN_DELAY_MS)).await;
        tracing::warn!("failed login attempt");
        return Redirect::to(&format!("/login?error=1&next={}", encode_component(&next)))
            .into_response();
    }

    let mut response = Redirect::to(&next).into_response();
    set_cookie(
        &mut response,
        &auth.admin_token,
        ADMIN_MAX_AGE_SECS,
        is_https(&headers),
    );
    response
}

pub(crate) async fn logout(headers: HeaderMap) -> Response {
    let mut response = Redirect::to("/login").into_response();
    set_cookie(&mut response, "", 0, is_https(&headers));
    response
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KaraokeInvite {
    url: Option<String>,
    qr_svg: Option<String>,
    /// Join code for guests who type the address instead of scanning.
    pin: String,
}

/// Guest invite link and QR for the host screen. Admin-only via [`gate`].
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

fn render_login(next: &str, failed: bool) -> String {
    let error = if failed {
        r#"<p class="error" role="alert">Wrong password. Try again.</p>"#
    } else {
        ""
    };
    let next = html_escape(next);
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Sign in · Nightingale</title>
<style>
  :root {{ color-scheme: dark; }}
  body {{ margin: 0; min-height: 100dvh; display: grid; place-items: center;
    font-family: system-ui, -apple-system, sans-serif; background: #09090b; color: #fafafa; }}
  form {{ box-sizing: border-box; width: min(26rem, 90vw); display: grid; gap: 0.9rem; padding: 2rem;
    border: 1px solid #27272a; border-radius: 0.75rem; background: #18181b; }}
  h1 {{ margin: 0; font-size: 1.35rem; }}
  p {{ margin: 0; color: #a1a1aa; font-size: 0.9rem; }}
  label {{ font-size: 0.85rem; color: #d4d4d8; }}
  input {{ min-width: 0; padding: 0.7rem 0.8rem; border-radius: 0.5rem; border: 1px solid #3f3f46;
    background: #09090b; color: inherit; font-size: 1rem; }}
  input:focus-visible, button:focus-visible {{ outline: 2px solid #a78bfa; outline-offset: 2px; }}
  button {{ padding: 0.75rem; border: 0; border-radius: 0.5rem; background: #fafafa;
    color: #09090b; font-weight: 600; font-size: 1rem; cursor: pointer; }}
  .error {{ color: #fca5a5; }}
</style>
</head>
<body>
<form method="post" action="/login">
  <h1>Nightingale</h1>
  <p>Host sign-in. Guests join by scanning the QR code on the host screen.</p>
  {error}
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
  <input type="hidden" name="next" value="{next}">
  <button type="submit">Sign in</button>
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
