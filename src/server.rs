mod job_socket;

use crate::{
    api::{self, Services},
    error::{ApiError, Error, Result},
    mcp,
};
use futures_util::TryStreamExt;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full, StreamBody};
use hyper::{
    body::{Bytes, Frame, Incoming},
    server::conn::http1,
    service::service_fn,
    HeaderMap, Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::Value;
use std::{
    convert::Infallible,
    io::{self, Read},
    net::{SocketAddr, TcpListener},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::Semaphore;
use tokio_util::io::{ReaderStream, StreamReader, SyncIoBridge};

type Body = UnsyncBoxBody<Bytes, io::Error>;
type Reply = Response<Body>;
const MAX_REQUEST: u64 = 48 * 1024 * 1024;
const WORKERS: usize = 8;

pub struct Host {
    listener: Mutex<Option<TcpListener>>,
    address: SocketAddr,
    pub url: String,
    token: String,
    assets: PathBuf,
    slots: Arc<Semaphore>,
    workers: Arc<Semaphore>,
    sockets: Arc<Semaphore>,
}

impl Host {
    pub fn bind(token: String, assets: PathBuf) -> Result<Self> {
        if token.len() < 32 {
            return Err(Error::Unauthorized);
        }
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let address = listener.local_addr()?;
        Ok(Self {
            url: format!("http://{address}"),
            listener: Mutex::new(Some(listener)),
            address,
            token,
            assets,
            slots: Arc::new(Semaphore::new(WORKERS + 16)),
            workers: Arc::new(Semaphore::new(WORKERS)),
            sockets: Arc::new(Semaphore::new(32)),
        })
    }

    pub fn run(self: Arc<Self>, services: Arc<Services>) -> Result<()> {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?
            .block_on(self.serve(services))
    }

    async fn serve(self: Arc<Self>, services: Arc<Services>) -> Result<()> {
        // Transfer the original listener without duplicating its socket handle on Windows.
        let listener = self
            .listener
            .lock()
            .map_err(|_| Error::Conflict)?
            .take()
            .ok_or(Error::Conflict)?;
        listener.set_nonblocking(true)?;
        let listener = tokio::net::TcpListener::from_std(listener)?;
        loop {
            let (stream, _) = listener.accept().await?;
            let (host, services) = (self.clone(), services.clone());
            tokio::spawn(async move {
                let handler = service_fn(move |request| {
                    let (host, services) = (host.clone(), services.clone());
                    async move {
                        let reply = host
                            .route(services, request)
                            .await
                            .unwrap_or_else(error_reply);
                        Ok::<_, Infallible>(reply)
                    }
                });
                // Never include request headers or payloads in transport diagnostics.
                if let Err(error) = http1::Builder::new()
                    .timer(TokioTimer::new())
                    .header_read_timeout(Duration::from_secs(15))
                    .serve_connection(TokioIo::new(stream), handler)
                    .with_upgrades()
                    .await
                {
                    if !error.is_incomplete_message() && !error.is_canceled() {
                        eprintln!("Coze local HTTP connection failed");
                    }
                }
            });
        }
    }

    async fn route(
        self: Arc<Self>,
        services: Arc<Services>,
        request: Request<Incoming>,
    ) -> Result<Reply> {
        if request.uri().path() == job_socket::PATH {
            return job_socket::upgrade(self, services, request);
        }
        if request.uri() == "/health" {
            return Ok(reply(
                StatusCode::OK,
                br#"{"ready":true}"#.to_vec(),
                "application/json",
            ));
        }
        // Preserve the bounded HTTP worker pool. Long-lived subscriptions never hold a worker.
        let Ok(slot) = self.slots.clone().try_acquire_owned() else {
            return Ok(reply(
                StatusCode::SERVICE_UNAVAILABLE,
                b"Busy".to_vec(),
                "text/plain",
            ));
        };
        let worker = self
            .workers
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| Error::Limit)?;
        tokio::task::spawn_blocking(move || {
            let _permits = (slot, worker);
            self.handle(&services, request)
        })
        .await
        .map_err(|_| Error::Limit)?
    }

    fn handle(&self, services: &Services, request: Request<Incoming>) -> Result<Reply> {
        let path = request.uri().path();
        if request.method() == Method::GET && !matches!(path, "/api" | "/mcp" | "/backup") {
            let mut response = match asset(&self.assets, path) {
                Ok((bytes, mime)) => reply(StatusCode::OK, bytes, mime),
                Err(_) => reply(StatusCode::NOT_FOUND, b"Not found".to_vec(), "text/plain"),
            };
            // WebViews differ in whether 'self' matches a WebSocket. Allow only this listener.
            let policy = format!("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
                img-src 'self' data: blob:; connect-src 'self' ws://{}; object-src 'none'; base-uri 'none'; form-action 'none'",
                self.address);
            response.headers_mut().insert(
                "content-security-policy",
                policy.parse().map_err(|_| Error::Invalid)?,
            );
            return Ok(response);
        }
        let scoped = self.authorize(services, request.headers())?;
        let (parts, body) = request.into_parts();
        let reader = SyncIoBridge::new(StreamReader::new(
            body.into_data_stream().map_err(io::Error::other),
        ));
        if parts.uri.path() == "/backup" {
            if !scoped.principal.is_owner() {
                return Err(Error::Unauthorized);
            }
            return match parts.method {
                Method::GET => backup_reply(crate::backup::download(&scoped)?),
                Method::POST => {
                    crate::backup::restore_request(&scoped, reader)?;
                    Ok(reply(StatusCode::OK, b"{}".to_vec(), "application/json"))
                }
                _ => Err(Error::Invalid),
            };
        }
        let mcp = parts.uri == "/mcp";
        if parts.method != Method::POST || (!mcp && parts.uri != "/api") {
            return Err(Error::Invalid);
        }
        let mut bytes = Vec::new();
        reader.take(MAX_REQUEST + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_REQUEST {
            return Err(Error::Limit);
        }
        let value = if mcp {
            let _lease = scoped.maintenance.read().map_err(|_| Error::Conflict)?;
            let value: Value = serde_json::from_slice(&bytes).map_err(|_| Error::Invalid)?;
            mcp::dispatch(&scoped, &value).unwrap_or(Value::Null)
        } else {
            let command = serde_json::from_slice(&bytes).map_err(|_| Error::Invalid)?;
            api::dispatch(&scoped, command)?
        };
        Ok(reply(
            StatusCode::OK,
            value.to_string().into_bytes(),
            "application/json",
        ))
    }

    fn authorize(&self, services: &Services, headers: &HeaderMap) -> Result<Services> {
        if headers
            .get_all("origin")
            .iter()
            .any(|origin| origin != self.url.as_str())
        {
            return Err(Error::Unauthorized);
        }
        let token = headers
            .get("authorization")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .ok_or(Error::Unauthorized)?;
        self.scope(services, token)
    }

    fn scope(&self, services: &Services, token: &str) -> Result<Services> {
        let actual = token.as_bytes();
        let different = actual
            .iter()
            .zip(self.token.bytes())
            .fold(0_u8, |difference, (a, b)| difference | (a ^ b));
        let principal = if actual.len() == self.token.len() && different == 0 {
            crate::collaboration_access::Principal::Owner
        } else {
            crate::collaboration_access::authenticate(&services.db, token)?
        };
        Ok(crate::collaboration_access::scoped(services, principal))
    }
}

fn full(bytes: Vec<u8>) -> Body {
    Full::new(Bytes::from(bytes))
        .map_err(|never| match never {})
        .boxed_unsync()
}

fn reply(status: StatusCode, bytes: Vec<u8>, mime: &'static str) -> Reply {
    Response::builder()
        .status(status)
        .header("content-type", mime)
        .header("x-content-type-options", "nosniff")
        .header("cache-control", "no-store")
        .header("referrer-policy", "no-referrer")
        .header(
            "content-security-policy",
            "default-src 'none'; base-uri 'none'; form-action 'none'",
        )
        .body(full(bytes))
        .expect("static response headers")
}

fn error_reply(error: Error) -> Reply {
    let body = serde_json::to_vec(&ApiError {
        error: error.to_string(),
    })
    .unwrap_or_default();
    reply(
        StatusCode::from_u16(error.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        body,
        "application/json",
    )
}

fn backup_reply(file: std::fs::File) -> Result<Reply> {
    let length = file.metadata()?.len();
    let stream = ReaderStream::new(tokio::fs::File::from_std(file)).map_ok(Frame::data);
    Response::builder()
        .header("content-type", "application/octet-stream")
        .header(
            "content-disposition",
            "attachment; filename=remoteai-coze.coze",
        )
        .header("content-length", length)
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .body(StreamBody::new(stream).boxed_unsync())
        .map_err(|_| Error::Invalid)
}

// The separately configured external tools listener retains its original HTTP transport.
pub(crate) fn respond(request: tiny_http::Request, status: u16, body: Vec<u8>, mime: &str) {
    use tiny_http::{Header, Response, StatusCode};
    let mut response = Response::from_data(body).with_status_code(StatusCode(status));
    for (key, value) in [("Content-Type", mime), ("X-Content-Type-Options", "nosniff"),
        ("Cache-Control", "no-store"), ("Referrer-Policy", "no-referrer"),
        ("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
            img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'")] {
        if let Ok(header) = Header::from_bytes(key, value) { response.add_header(header); }
    }
    if let Err(error) = request.respond(response) {
        eprintln!("Coze client disconnected: {error}");
    }
}

fn asset(root: &Path, path: &str) -> Result<(Vec<u8>, &'static str)> {
    let relative = path.trim_start_matches('/');
    if relative.contains('\\')
        || relative.contains('%')
        || relative.split('/').any(|part| part == "..")
    {
        return Err(Error::Invalid);
    }
    let path = root
        .join(if relative.is_empty() {
            "index.html"
        } else {
            relative
        })
        .canonicalize()?;
    if !path.starts_with(root.canonicalize()?) {
        return Err(Error::Invalid);
    }
    let mime = match path.extension().and_then(|extension| extension.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript",
        Some("css") => "text/css",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    };
    Ok((std::fs::read(path)?, mime))
}
