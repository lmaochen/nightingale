//! Accounts, sign-in sessions, and invite codes for the self-hosted server.
//!
//! Everything lives in `accounts.json` in the data folder. Passwords are
//! stored as Argon2id hashes; session tokens and invite codes are stored as
//! SHA-256 digests, so the file alone cannot be used to sign in or register.

use std::{
    io,
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};

use argon2::{
    password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

const SESSION_MAX_AGE_SECS: u64 = 30 * 24 * 60 * 60;
const INVITE_MAX_AGE_SECS: u64 = 7 * 24 * 60 * 60;
const USERNAME_MIN_CHARS: usize = 3;
const USERNAME_MAX_CHARS: usize = 32;
const PASSWORD_MIN_CHARS: usize = 8;
const PASSWORD_MAX_BYTES: usize = 256;
const INVITE_CODE_CHARS: usize = 10;
/// No 0/O, 1/I/L: codes get read aloud and typed on phones.
const INVITE_ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Role {
    Admin,
    Member,
}

/// The signed-in account a request belongs to.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Identity {
    #[serde(skip)]
    pub(crate) account_id: String,
    pub(crate) username: String,
    pub(crate) role: Role,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AccountError {
    UsernameInvalid,
    UsernameTaken,
    PasswordInvalid,
    InviteInvalid,
    SetupClosed,
    NotFound,
    OwnAccount,
    Storage,
}

impl AccountError {
    pub(crate) fn message(self) -> &'static str {
        match self {
            Self::UsernameInvalid => {
                "Usernames are 3 to 32 characters: letters, numbers, dots, dashes and underscores."
            }
            Self::UsernameTaken => "That username is already taken.",
            Self::PasswordInvalid => "Passwords need at least 8 characters.",
            Self::InviteInvalid => "That invite code is not valid, was already used, or expired.",
            Self::SetupClosed => "An admin account already exists. Sign in instead.",
            Self::NotFound => "That entry no longer exists.",
            Self::OwnAccount => "You cannot remove your own account.",
            Self::Storage => "The account could not be saved. Check the server log.",
        }
    }
}

#[derive(Serialize, Deserialize)]
struct StoredAccount {
    id: String,
    username: String,
    role: Role,
    password_hash: String,
    created_at: u64,
}

#[derive(Serialize, Deserialize)]
struct StoredInvite {
    id: String,
    code_digest: String,
    created_at: u64,
    expires_at: u64,
}

#[derive(Serialize, Deserialize)]
struct StoredSession {
    token_digest: String,
    account_id: String,
    expires_at: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct Stored {
    #[serde(default)]
    accounts: Vec<StoredAccount>,
    #[serde(default)]
    invites: Vec<StoredInvite>,
    #[serde(default)]
    sessions: Vec<StoredSession>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountSummary {
    id: String,
    username: String,
    role: Role,
    created_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InviteSummary {
    id: String,
    created_at: u64,
    expires_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Overview {
    accounts: Vec<AccountSummary>,
    invites: Vec<InviteSummary>,
}

/// The only time an invite code is readable; it is stored as a digest.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NewInvite {
    id: String,
    code: String,
    expires_at: u64,
}

pub(crate) struct Accounts {
    path: PathBuf,
    stored: Mutex<Stored>,
    /// Verified against when the username is unknown, so a wrong username
    /// takes as long as a wrong password.
    decoy_hash: String,
}

impl Accounts {
    /// A missing file means no accounts yet. An unreadable or corrupt file is
    /// an error rather than an empty store, so it can never reopen setup.
    pub(crate) fn load() -> io::Result<Self> {
        let path = app_core::default_nightingale_dir().join("accounts.json");
        let stored = match std::fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str(&raw)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => Stored::default(),
            Err(error) => return Err(error),
        };
        let decoy_hash = hash_password(&random_hex(16))
            .map_err(|()| io::Error::other("could not prepare password hashing"))?;

        Ok(Self {
            path,
            stored: Mutex::new(stored),
            decoy_hash,
        })
    }

    pub(crate) async fn has_accounts(&self) -> bool {
        !self.stored.lock().await.accounts.is_empty()
    }

    pub(crate) async fn identity(&self, token: &str) -> Option<Identity> {
        let digest = digest_hex(token);
        let now = now_secs();
        let stored = self.stored.lock().await;
        let session = stored
            .sessions
            .iter()
            .find(|session| session.token_digest == digest && session.expires_at > now)?;
        let account = stored
            .accounts
            .iter()
            .find(|account| account.id == session.account_id)?;

        Some(Identity {
            account_id: account.id.clone(),
            username: account.username.clone(),
            role: account.role,
        })
    }

    /// Returns a session token, or `None` for a wrong username or password.
    pub(crate) async fn sign_in(&self, username: &str, password: &str) -> Option<String> {
        let wanted = username.trim().to_lowercase();
        let found = {
            let stored = self.stored.lock().await;
            stored
                .accounts
                .iter()
                .find(|account| account.username.to_lowercase() == wanted)
                .map(|account| (account.id.clone(), account.password_hash.clone()))
        };
        let (account_id, hash) = match found {
            Some((id, hash)) => (Some(id), hash),
            None => (None, self.decoy_hash.clone()),
        };
        let matches = verify_password(password.to_string(), hash).await;
        let account_id = account_id.filter(|_| matches)?;

        self.start_session(account_id).await.ok()
    }

    /// The first account becomes the admin. Refused once any account exists.
    pub(crate) async fn create_admin(
        &self,
        username: &str,
        password: &str,
    ) -> Result<String, AccountError> {
        let username = valid_username(username)?;
        let password_hash = hash_new_password(password).await?;
        let mut stored = self.stored.lock().await;
        if !stored.accounts.is_empty() {
            return Err(AccountError::SetupClosed);
        }

        let token = add_account(&mut stored, username, Role::Admin, password_hash);
        self.persist(&stored).await?;
        Ok(token)
    }

    /// Registers a member and uses up the invite code.
    pub(crate) async fn register(
        &self,
        code: &str,
        username: &str,
        password: &str,
    ) -> Result<String, AccountError> {
        let code_digest = digest_hex(&normalize_code(code));
        if !self.invite_is_open(&code_digest).await {
            return Err(AccountError::InviteInvalid);
        }
        let username = valid_username(username)?;
        let password_hash = hash_new_password(password).await?;

        let mut stored = self.stored.lock().await;
        let now = now_secs();
        let Some(position) = stored
            .invites
            .iter()
            .position(|invite| invite.code_digest == code_digest && invite.expires_at > now)
        else {
            return Err(AccountError::InviteInvalid);
        };
        if username_taken(&stored, &username) {
            return Err(AccountError::UsernameTaken);
        }

        stored.invites.remove(position);
        let token = add_account(&mut stored, username, Role::Member, password_hash);
        self.persist(&stored).await?;
        Ok(token)
    }

    pub(crate) async fn sign_out(&self, token: &str) {
        let digest = digest_hex(token);
        let mut stored = self.stored.lock().await;
        let before = stored.sessions.len();
        stored
            .sessions
            .retain(|session| session.token_digest != digest);
        if stored.sessions.len() != before {
            let _ = self.persist(&stored).await;
        }
    }

    pub(crate) async fn overview(&self) -> Overview {
        let now = now_secs();
        let stored = self.stored.lock().await;

        Overview {
            accounts: stored
                .accounts
                .iter()
                .map(|account| AccountSummary {
                    id: account.id.clone(),
                    username: account.username.clone(),
                    role: account.role,
                    created_at: account.created_at,
                })
                .collect(),
            invites: stored
                .invites
                .iter()
                .filter(|invite| invite.expires_at > now)
                .map(|invite| InviteSummary {
                    id: invite.id.clone(),
                    created_at: invite.created_at,
                    expires_at: invite.expires_at,
                })
                .collect(),
        }
    }

    pub(crate) async fn create_invite(&self) -> Result<NewInvite, AccountError> {
        let code = new_invite_code();
        let now = now_secs();
        let invite = StoredInvite {
            id: random_hex(8),
            code_digest: digest_hex(&code),
            created_at: now,
            expires_at: now + INVITE_MAX_AGE_SECS,
        };
        let created = NewInvite {
            id: invite.id.clone(),
            code: format!("{}-{}", &code[..5], &code[5..]),
            expires_at: invite.expires_at,
        };

        let mut stored = self.stored.lock().await;
        stored.invites.retain(|invite| invite.expires_at > now);
        stored.invites.push(invite);
        self.persist(&stored).await?;
        Ok(created)
    }

    pub(crate) async fn revoke_invite(&self, id: &str) -> Result<(), AccountError> {
        let mut stored = self.stored.lock().await;
        let before = stored.invites.len();
        stored.invites.retain(|invite| invite.id != id);
        if stored.invites.len() == before {
            return Err(AccountError::NotFound);
        }

        self.persist(&stored).await
    }

    /// Removes an account and signs it out everywhere. Admins cannot remove
    /// themselves, so the server always keeps its admin.
    pub(crate) async fn remove_account(&self, id: &str, acting: &str) -> Result<(), AccountError> {
        if id == acting {
            return Err(AccountError::OwnAccount);
        }

        let mut stored = self.stored.lock().await;
        let before = stored.accounts.len();
        stored.accounts.retain(|account| account.id != id);
        if stored.accounts.len() == before {
            return Err(AccountError::NotFound);
        }

        stored.sessions.retain(|session| session.account_id != id);
        self.persist(&stored).await
    }

    async fn invite_is_open(&self, code_digest: &str) -> bool {
        let now = now_secs();
        self.stored
            .lock()
            .await
            .invites
            .iter()
            .any(|invite| invite.code_digest == code_digest && invite.expires_at > now)
    }

    async fn start_session(&self, account_id: String) -> Result<String, AccountError> {
        let mut stored = self.stored.lock().await;
        let token = add_session(&mut stored, account_id);
        self.persist(&stored).await?;
        Ok(token)
    }

    /// Write then rename, so a crash mid-write cannot truncate the accounts.
    async fn persist(&self, stored: &Stored) -> Result<(), AccountError> {
        let json = serde_json::to_vec_pretty(stored).map_err(|error| {
            tracing::error!("failed serialising accounts: {error}");
            AccountError::Storage
        })?;
        let temporary = self.path.with_extension("json.part");
        let result = write_private(&temporary, &json).await;
        let result = match result {
            Ok(()) => tokio::fs::rename(&temporary, &self.path).await,
            Err(error) => Err(error),
        };

        result.map_err(|error| {
            tracing::error!("failed writing accounts: {error}");
            AccountError::Storage
        })
    }
}

async fn write_private(path: &std::path::Path, contents: &[u8]) -> io::Result<()> {
    use tokio::io::AsyncWriteExt as _;

    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(path).await?;
    file.write_all(contents).await?;
    file.sync_all().await
}

fn add_account(stored: &mut Stored, username: String, role: Role, password_hash: String) -> String {
    let id = random_hex(8);
    stored.accounts.push(StoredAccount {
        id: id.clone(),
        username,
        role,
        password_hash,
        created_at: now_secs(),
    });

    add_session(stored, id)
}

fn add_session(stored: &mut Stored, account_id: String) -> String {
    let now = now_secs();
    let token = random_hex(32);
    stored.sessions.retain(|session| session.expires_at > now);
    stored.sessions.push(StoredSession {
        token_digest: digest_hex(&token),
        account_id,
        expires_at: now + SESSION_MAX_AGE_SECS,
    });

    token
}

fn username_taken(stored: &Stored, username: &str) -> bool {
    let wanted = username.to_lowercase();
    stored
        .accounts
        .iter()
        .any(|account| account.username.to_lowercase() == wanted)
}

fn valid_username(username: &str) -> Result<String, AccountError> {
    let username = username.trim();
    let length = username.chars().count();
    let allowed = username
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'));
    if !allowed || !(USERNAME_MIN_CHARS..=USERNAME_MAX_CHARS).contains(&length) {
        return Err(AccountError::UsernameInvalid);
    }

    Ok(username.to_string())
}

async fn hash_new_password(password: &str) -> Result<String, AccountError> {
    if password.chars().count() < PASSWORD_MIN_CHARS || password.len() > PASSWORD_MAX_BYTES {
        return Err(AccountError::PasswordInvalid);
    }

    let password = password.to_string();
    tokio::task::spawn_blocking(move || hash_password(&password))
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or(AccountError::Storage)
}

fn hash_password(password: &str) -> Result<String, ()> {
    let salt = SaltString::encode_b64(&rand::random::<[u8; 16]>()).map_err(|_| ())?;
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|_| ())
}

async fn verify_password(password: String, hash: String) -> bool {
    if password.len() > PASSWORD_MAX_BYTES {
        return false;
    }

    tokio::task::spawn_blocking(move || {
        PasswordHash::new(&hash).is_ok_and(|parsed| {
            Argon2::default()
                .verify_password(password.as_bytes(), &parsed)
                .is_ok()
        })
    })
    .await
    .unwrap_or(false)
}

fn new_invite_code() -> String {
    use rand::Rng as _;

    let mut rng = rand::rng();
    (0..INVITE_CODE_CHARS)
        .map(|_| char::from(INVITE_ALPHABET[rng.random_range(0..INVITE_ALPHABET.len())]))
        .collect()
}

/// Codes are typed by hand: ignore case, dashes and spaces.
fn normalize_code(code: &str) -> String {
    code.chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

fn random_hex(bytes: usize) -> String {
    use std::fmt::Write as _;

    (0..bytes).fold(String::with_capacity(bytes * 2), |mut out, _| {
        let _ = write!(out, "{:02x}", rand::random::<u8>());
        out
    })
}

fn digest_hex(value: &str) -> String {
    use std::fmt::Write as _;

    Sha256::digest(value.as_bytes())
        .iter()
        .fold(String::with_capacity(64), |mut out, byte| {
            let _ = write!(out, "{byte:02x}");
            out
        })
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}
