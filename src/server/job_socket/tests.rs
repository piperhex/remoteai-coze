use super::*;
use crate::{
    collaboration_access::{AccessIssue, Role as GrantRole},
    database::Database,
    embedding::LocalEmbedder,
    model::{ResourceInput, ResourceKind},
    proxy::ModelProxy,
    resources,
};
use tokio::net::TcpStream;
use tokio_tungstenite::{client_async, tungstenite::client::IntoClientRequest};

type Client = WebSocketStream<TcpStream>;
const TOKEN: &str = "test-only-012345678901234567890123456789";
struct Fixture {
    host: Arc<Host>,
    services: Arc<Services>,
}

fn exercise(test: impl AsyncFnOnce(&Fixture)) {
    let root = tempfile::tempdir().unwrap();
    let f = Fixture {
        host: Arc::new(Host::bind(TOKEN.into(), root.path().to_owned()).unwrap()),
        services: Arc::new(Services::new(
            Database::open(root.path()).unwrap(),
            Arc::new(LocalEmbedder::new(root.path())),
            ModelProxy::new("http://127.0.0.1:1/v1", "fixture".into()).unwrap(),
        )),
    };
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let worker = tokio::spawn(f.host.clone().serve(f.services.clone()));
            timeout(Duration::from_secs(20), test(&f)).await.unwrap();
            worker.abort();
        });
}

impl Fixture {
    async fn open(
        &self,
        origin: Option<&str>,
        host: Option<&str>,
        suffix: &str,
    ) -> std::result::Result<Client, u16> {
        let addr = self.host.address;
        let mut request = format!("ws://{addr}{PATH}{suffix}")
            .into_client_request()
            .unwrap();
        if let Some(value) = origin {
            request
                .headers_mut()
                .insert("origin", value.parse().unwrap());
        }
        if let Some(value) = host {
            request.headers_mut().insert("host", value.parse().unwrap());
        }
        match client_async(request, TcpStream::connect(addr).await.unwrap()).await {
            Ok((socket, _)) => Ok(socket),
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
                Err(response.status().as_u16())
            }
            Err(error) => panic!("handshake failed: {error}"),
        }
    }

    async fn connect(&self, token: &str) -> Client {
        let mut socket = self.open(Some(&self.host.url), None, "").await.unwrap();
        write_json(&mut socket, json!({"type":"authenticate","token":token})).await;
        assert_eq!(read_json(&mut socket).await, json!({"type":"ready"}));
        socket
    }

    async fn post(&self, path: &str, value: Value) -> Value {
        reqwest::Client::new()
            .post(format!("{}{path}", self.host.url))
            .bearer_auth(TOKEN)
            .json(&value)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    fn start(
        &self,
        task: impl FnOnce(crate::jobs::JobControl) -> Result<Value> + Send + 'static,
    ) -> String {
        self.services.jobs.start(task).unwrap()["id"]
            .as_str()
            .unwrap()
            .into()
    }

    fn publish(&self, kind: ResourceKind, draft: Value) -> String {
        let item = resources::save(
            &self.services.db,
            ResourceInput {
                id: None,
                kind,
                name: "Shared".into(),
                description: String::new(),
                draft,
                revision: None,
            },
        )
        .unwrap();
        resources::publish(&self.services.db, &item.id, item.revision, true).unwrap();
        item.id
    }
}

async fn write_json(socket: &mut Client, value: Value) {
    socket.send(Message::text(value.to_string())).await.unwrap();
}

async fn read_json(socket: &mut Client) -> Value {
    let message = socket.next().await.unwrap().unwrap();
    serde_json::from_str(message.to_text().unwrap()).unwrap()
}

async fn watch(socket: &mut Client, id: &str, subscription: u32, after: u64) -> Value {
    write_json(
        socket,
        json!({"type":"subscribe","subscription":subscription,"id":id,"after":after}),
    )
    .await;
    read_json(socket).await
}

#[test]
fn exact_origin_host_and_first_frame_are_required() {
    exercise(async |f| {
        for (origin, host, suffix) in [
            (None, None, ""),
            (Some("https://other.example"), None, ""),
            (Some(f.host.url.as_str()), Some("other.example"), ""),
            (Some(f.host.url.as_str()), None, "?token=not-permitted"),
        ] {
            assert_eq!(f.open(origin, host, suffix).await.unwrap_err(), 401);
        }
        for message in [
            json!({"type":"authenticate","token":"wrong"}),
            json!({"type":"subscribe","subscription":1,"id":"private","after":0}),
        ] {
            let mut socket = f.open(Some(&f.host.url), None, "").await.unwrap();
            write_json(&mut socket, message).await;
            let denied = read_json(&mut socket).await;
            assert_eq!(denied["status"], 401);
            assert!(denied.get("events").is_none());
            assert!(!denied.to_string().contains(TOKEN));
        }
    });
}

#[test]
fn live_pages_reconnect_cancel_and_http_compatibility() {
    exercise(async |f| {
        let (next, wait) = std::sync::mpsc::channel();
        let id = f.start(move |control| {
            for value in wait {
                control.check()?;
                control.emit(value)?;
            }
            Ok(json!({"ok":true}))
        });
        let mut socket = f.connect(TOKEN).await;
        let initial = watch(&mut socket, &id, 1, 0).await;
        assert_eq!(initial["events"], json!([]));
        assert_eq!(initial["status"], "running");
        next.send(json!({"type":"delta","text":"first"})).unwrap();
        let first = read_json(&mut socket).await;
        assert_eq!(first["events"][0]["sequence"], 1);
        let legacy = f
            .post(
                "/api",
                json!({"method":"job_status","params":{"id":id,"after":0}}),
            )
            .await;
        assert_eq!(legacy["events"], first["events"]);
        socket.close(None).await.unwrap();
        next.send(json!({"type":"delta","text":"second"})).unwrap();
        let mut socket = f.connect(TOKEN).await;
        let mut update = watch(&mut socket, &id, 2, 1).await;
        if update["events"] == json!([]) {
            update = read_json(&mut socket).await;
        }
        assert_eq!(
            update["events"],
            json!([{"sequence":2,"event":{"type":"delta","text":"second"}}])
        );
        assert_eq!(watch(&mut socket, &id, 3, 999).await["status"], 400);
        let cancelled = f
            .post("/api", json!({"method":"job_cancel","params":{"id":id}}))
            .await;
        assert_eq!(cancelled["cancelled"], true);
        drop(next);
        let end = read_json(&mut socket).await;
        assert_eq!(end["subscription"], 2);
        assert_eq!(end["status"], "cancelled");
        assert_eq!(end["events"], json!([]));

        let (emitted, buffered) = tokio::sync::oneshot::channel();
        let backlog = f.start(move |control| {
            for i in 1..=300 {
                control.emit(json!({"type":"node","n":i}))?;
            }
            emitted.send(()).unwrap();
            Ok(json!({"done":true}))
        });
        buffered.await.unwrap();
        let page = watch(&mut socket, &backlog, 4, 1).await;
        assert_eq!(page["events"][0]["sequence"], 2);
        assert_eq!(page["events"].as_array().unwrap().len(), 256);
        assert_eq!(page["status"], "running");
        assert!(page["result"].is_null());
        let page = read_json(&mut socket).await;
        assert_eq!(page["events"][0]["sequence"], 258);
        assert_eq!(page["events"].as_array().unwrap().len(), 43);
        let end = if page["status"] == "running" {
            read_json(&mut socket).await
        } else {
            page
        };
        assert_eq!(end["status"], "completed");
        assert_eq!(end["result"]["done"], true);
        assert_eq!(
            watch(&mut socket, &uuid::Uuid::new_v4().to_string(), 5, 0).await["status"],
            404
        );
    });
}

#[test]
fn subscriptions_are_isolated_and_rechecked_after_revocation() {
    exercise(async |f| {
        let agent = f.publish(
            ResourceKind::Agent,
            json!({"model":"test","prompt":"public"}),
        );
        let app = f.publish(
            ResourceKind::App,
            json!({"entryId":agent,"resourceIds":[agent]}),
        );
        let issue = || {
            collaboration_access::issue(
                &f.services.db,
                AccessIssue {
                    app_id: app.clone(),
                    name: "Guest".into(),
                    role: GrantRole::Runner,
                    expires_days: 1,
                },
            )
            .unwrap()
        };
        let first = issue();
        let token = first["token"].as_str().unwrap();
        let grant = collaboration_access::authenticate(&f.services.db, token).unwrap();
        let runner = collaboration_access::scoped(&f.services, grant);
        let (finish, wait) = std::sync::mpsc::channel();
        let id = f.start(move |control| {
            wait.recv().unwrap();
            control.emit(json!({"type":"delta","text":"private"}))?;
            Ok(json!({"secret":"private"}))
        });
        collaboration_access::register_execution(&runner, "job", &id).unwrap();
        let mut stranger = f.connect(issue()["token"].as_str().unwrap()).await;
        assert_eq!(watch(&mut stranger, &id, 1, 0).await["status"], 401);
        let mut socket = f.connect(token).await;
        assert_eq!(watch(&mut socket, &id, 2, 0).await["status"], "running");
        assert_eq!(watch(&mut socket, &id, 3, 0).await["status"], "running");
        write_json(&mut socket, json!({"type":"unsubscribe","subscription":2})).await;
        // An acknowledged subsequent request makes unsubscription deterministic.
        assert_eq!(
            watch(&mut socket, &uuid::Uuid::new_v4().to_string(), 4, 0).await["status"],
            401
        );
        collaboration_access::revoke(&f.services, first["id"].as_str().unwrap()).unwrap();
        finish.send(()).unwrap();
        let denied = read_json(&mut socket).await;
        assert_eq!(denied["subscription"], 3);
        assert_eq!(denied["status"], 401);
        assert!(!denied.to_string().contains("private"));
    });
}

#[test]
fn local_editor_still_serves_assets_mcp_and_streaming_backup() {
    exercise(async |f| {
        std::fs::write(f.host.assets.join("index.html"), "editor").unwrap();
        let client = reqwest::Client::new();
        let editor = client.get(&f.host.url).send().await.unwrap();
        assert!(editor.headers()["content-security-policy"]
            .to_str()
            .unwrap()
            .contains(&format!("ws://{}", f.host.address)));
        assert_eq!(editor.text().await.unwrap(), "editor");
        let pong = f
            .post("/mcp", json!({"jsonrpc":"2.0","method":"ping","id":1}))
            .await;
        assert_eq!(pong["result"], json!({}));
        let url = format!("{}/backup", f.host.url);
        let blocked = client
            .get(&url)
            .bearer_auth(TOKEN)
            .header("Origin", "http://other.example")
            .send()
            .await
            .unwrap();
        assert_eq!(blocked.status(), 401);
        let backup = client
            .get(&url)
            .bearer_auth(TOKEN)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .bytes()
            .await
            .unwrap();
        assert!(backup.starts_with(b"SQLite format 3"));
        let restored = client
            .post(&url)
            .bearer_auth(TOKEN)
            .body(backup)
            .send()
            .await
            .unwrap();
        assert_eq!(restored.status(), 200);
    });
}
