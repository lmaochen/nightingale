use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    response::IntoResponse,
};
use futures_util::{sink::SinkExt, stream::StreamExt};
use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;

use crate::events::EventEnvelope;
use crate::state::AppState;

/// Sent to a client that fell behind the broadcast and lost events, so it
/// reloads what it mirrors instead of showing stale state.
const EVENTS_LAGGED: &str = "events-lagged";

pub(crate) async fn handle_upgrade(
    State(state): State<AppState>,
    upgrade: WebSocketUpgrade,
) -> impl IntoResponse {
    upgrade.on_upgrade(move |socket| run(state, socket))
}

/// One-way event stream. Clients change state through commands, which carry
/// their own authorization; nothing a client sends here is acted on.
async fn run(state: AppState, socket: WebSocket) {
    let (mut sender, mut receiver) = socket.split();
    let mut events = state.events.subscribe();

    let outbound = async move {
        loop {
            let envelope = match events.recv().await {
                Ok(envelope) => envelope,
                Err(RecvError::Lagged(skipped)) => {
                    tracing::warn!(%skipped, "ws lagged behind broadcast");
                    EventEnvelope {
                        r#type: EVENTS_LAGGED.to_string(),
                        payload: Value::Null,
                    }
                }
                Err(RecvError::Closed) => break,
            };
            let Ok(text) = serde_json::to_string(&envelope) else {
                continue;
            };
            if sender.send(Message::Text(text)).await.is_err() {
                break;
            }
        }
    };

    let inbound = async move {
        while let Some(Ok(message)) = receiver.next().await {
            if matches!(message, Message::Close(_)) {
                break;
            }
        }
    };

    tokio::select! {
        () = outbound => {},
        () = inbound => {},
    }
}
