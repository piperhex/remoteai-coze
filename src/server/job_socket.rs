//! Same-origin job subscriptions. Credentials never enter the URL or a response.
#[cfg(test)]
mod tests;
use super::{full, Host, Reply};
use crate::{
    api::{self, Command, Services},
    collaboration_access,
    error::{Error, Result},
    model::validate_id,
};
use futures_util::{future::select_all, SinkExt, StreamExt};
use hyper::{body::Incoming, upgrade::Upgraded, Request};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{sync::watch, time::timeout};
use tokio_tungstenite::{
    tungstenite::{
        handshake::server::create_response_with_body,
        protocol::{Role, WebSocketConfig},
        Message,
    },
    WebSocketStream,
};

pub(super) const PATH: &str = "/api/v1/jobs/ws";
const DEADLINE: Duration = Duration::from_secs(10);
const MAX_SUBSCRIPTIONS: usize = 16;
type Socket = WebSocketStream<TokioIo<Upgraded>>;
type Subscriptions = HashMap<u32, Subscription>;

pub(super) fn upgrade(
    host: Arc<Host>,
    services: Arc<Services>,
    mut request: Request<Incoming>,
) -> Result<Reply> {
    let headers = request.headers();
    let exact = |name, value: &str| {
        let mut values = headers.get_all(name).iter();
        values.next().is_some_and(|v| v == value) && values.next().is_none()
    };
    if request.uri() != PATH
        || !exact("origin", &host.url)
        || !exact("host", &host.address.to_string())
        || headers.contains_key("authorization")
    {
        return Err(Error::Unauthorized);
    }
    let response =
        create_response_with_body(&request, || full(Vec::new())).map_err(|_| Error::Invalid)?;
    let slot = host
        .sockets
        .clone()
        .try_acquire_owned()
        .map_err(|_| Error::Limit)?;
    let upgraded = hyper::upgrade::on(&mut request);
    tokio::spawn(async move {
        let _slot = slot;
        let Ok(Ok(stream)) = timeout(DEADLINE, upgraded).await else {
            return;
        };
        let options = WebSocketConfig::default()
            .max_frame_size(Some(16 * 1024))
            .max_message_size(Some(16 * 1024));
        let mut socket =
            WebSocketStream::from_raw_socket(TokioIo::new(stream), Role::Server, Some(options))
                .await;
        match serve(&mut socket, host, services).await {
            Ok(()) | Err(Error::Network) => {}
            Err(error) => {
                if send(&mut socket, failure(None, &error)).await.is_err() {
                    return;
                }
            }
        }
        let _ = timeout(DEADLINE, socket.close(None)).await;
    });
    Ok(response)
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case", tag = "type", deny_unknown_fields)]
enum Control {
    Authenticate {
        token: String,
    },
    Subscribe {
        subscription: u32,
        id: String,
        after: u64,
    },
    Unsubscribe {
        subscription: u32,
    },
}

fn control(message: Message) -> Result<Control> {
    let Message::Text(text) = message else {
        return Err(Error::Invalid);
    };
    serde_json::from_str(&text).map_err(|_| Error::Invalid)
}

fn failure(subscription: Option<u32>, error: &Error) -> Value {
    json!({"type":"error", "subscription":subscription, "status":error.status(), "error":error.to_string()})
}

async fn send(socket: &mut Socket, value: Value) -> Result<()> {
    write(socket, Message::text(value.to_string())).await
}

async fn write(socket: &mut Socket, message: Message) -> Result<()> {
    timeout(DEADLINE, socket.send(message))
        .await
        .map_err(|_| Error::Network)?
        .map_err(|_| Error::Network)
}

async fn serve(socket: &mut Socket, host: Arc<Host>, services: Arc<Services>) -> Result<()> {
    let first = timeout(DEADLINE, socket.next())
        .await
        .ok()
        .flatten()
        .and_then(std::result::Result::ok)
        .ok_or(Error::Network)?;
    let Control::Authenticate { token } = control(first)? else {
        return Err(Error::Unauthorized);
    };
    let scoped = tokio::task::spawn_blocking(move || {
        let scoped = host.scope(&services, &token)?;
        collaboration_access::authorize(&scoped, &Command::AccessInfo)?;
        Ok::<_, Error>(scoped)
    })
    .await
    .map_err(|_| Error::Limit)??;
    send(socket, json!({"type":"ready"})).await?;
    let mut jobs = Subscriptions::new();
    let mut heartbeat = tokio::time::interval(Duration::from_secs(30));
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    heartbeat.tick().await;
    let mut awaiting_pong = false;
    loop {
        let subscription = tokio::select! {
            _ = tokio::time::sleep(DEADLINE), if jobs.is_empty() => return Ok(()),
            _ = heartbeat.tick() => {
                if awaiting_pong { return Err(Error::Network); }
                write(socket, Message::Ping(Default::default())).await?;
                awaiting_pong = true;
                continue;
            }
            message = socket.next() => {
                let message = match message {
                    None | Some(Ok(Message::Close(_))) => return Ok(()),
                    Some(Err(_)) => return Err(Error::Network),
                    Some(Ok(Message::Pong(_))) => { awaiting_pong = false; continue; }
                    Some(Ok(Message::Ping(_))) => continue,
                    Some(Ok(message)) => message,
                };
                match control(message)? {
                    Control::Authenticate { .. } => return Err(Error::Invalid),
                    Control::Unsubscribe { subscription } => {
                        jobs.remove(&subscription);
                        continue;
                    }
                    Control::Subscribe { subscription, id, after } => {
                        if jobs.contains_key(&subscription) { return Err(Error::Invalid); }
                        if jobs.len() >= MAX_SUBSCRIPTIONS {
                            send(socket, failure(Some(subscription), &Error::Limit)).await?;
                            continue;
                        }
                        match subscribe(scoped.clone(), id, after).await {
                            Ok(job) => { jobs.insert(subscription, job); }
                            Err(error) => {
                                send(socket, failure(Some(subscription), &error)).await?;
                                continue;
                            }
                        }
                        subscription
                    }
                }
            }
            subscription = changed(&mut jobs), if !jobs.is_empty() => subscription,
        };
        let job = jobs.get_mut(&subscription).ok_or(Error::Invalid)?;
        match job.push(socket, &scoped, subscription).await {
            Ok(false) => continue,
            Ok(true) => {}
            Err(Error::Network) => return Err(Error::Network),
            Err(error) => send(socket, failure(Some(subscription), &error)).await?,
        }
        jobs.remove(&subscription);
    }
}

// Receiver::changed is cancellation safe. We wait on the subscribed journals
// only, without periodically inspecting job status or waking on unrelated jobs.
async fn changed(jobs: &mut Subscriptions) -> u32 {
    let waiters = jobs.iter_mut().map(|(&id, job)| {
        Box::pin(async move {
            // Eviction also resolves this future and the next scoped read returns 404.
            let _ = job.updates.changed().await;
            id
        })
    });
    select_all(waiters).await.0
}

struct Subscription {
    id: String,
    after: u64,
    initial: bool,
    updates: watch::Receiver<()>,
}

async fn subscribe(services: Services, id: String, after: u64) -> Result<Subscription> {
    validate_id(&id)?;
    tokio::task::spawn_blocking(move || {
        let _lease = services.maintenance.read().map_err(|_| Error::Conflict)?;
        // Check ownership before looking up the journal, even when the job is gone.
        collaboration_access::authorize(
            &services,
            &Command::JobStatus {
                id: id.clone(),
                after,
            },
        )?;
        let updates = services.jobs.subscribe(&id)?;
        Ok(Subscription {
            id,
            after,
            initial: true,
            updates,
        })
    })
    .await
    .map_err(|_| Error::Limit)?
}

impl Subscription {
    async fn push(
        &mut self,
        socket: &mut Socket,
        scoped: &Services,
        subscription: u32,
    ) -> Result<bool> {
        loop {
            // A concurrent update after this point is either in this page or
            // still marked as changed when we resume waiting.
            drop(self.updates.borrow_and_update());
            let command = Command::JobStatus {
                id: self.id.clone(),
                after: self.after,
            };
            let services = scoped.clone();
            // Recheck revocation, expiry, execution ownership and result permissions per page.
            let mut job = tokio::task::spawn_blocking(move || api::dispatch(&services, command))
                .await
                .map_err(|_| Error::Limit)??;
            let last = job["lastSequence"].as_u64().ok_or(Error::Invalid)?;
            if self.after > last {
                return Err(Error::Invalid);
            }
            let events = job["events"].as_array().ok_or(Error::Invalid)?;
            let next = events
                .last()
                .and_then(|entry| entry["sequence"].as_u64())
                .unwrap_or(self.after);
            if !self.initial && next == self.after && job["status"] == "running" {
                return Ok(false);
            }
            let more = next < last;
            if more {
                // Send the result just once, after every page has been delivered.
                job["status"] = json!("running");
                job["result"] = Value::Null;
                job["error"] = Value::Null;
            }
            let terminal = job["status"] != "running";
            job["type"] = json!("job");
            job["subscription"] = json!(subscription);
            send(socket, job).await?;
            self.initial = false;
            self.after = next;
            if !more {
                return Ok(terminal);
            }
        }
    }
}
