//! An authenticated SSH session provides the same byte streams as desktop OpenSSH.
//! Only the native login form can create a target or answer a host key challenge.
use crate::{
    service::{install_plan, installed, Cancellation, Update, BRIDGE, PROBE},
    Sink,
};
use russh::{
    client,
    keys::{
        ssh_key::private::Ed25519Keypair, HashAlg, PrivateKey, PrivateKeyWithHashAlg,
        PublicKeyOrCertificate,
    },
    ChannelMsg,
};
use serde_json::json;
use std::{
    io::{self, Read, Write},
    net::{Shutdown, TcpStream},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{
    net::TcpStream as Socket,
    runtime::Handle,
    sync::{oneshot, watch},
    time::timeout,
};
use tokio_util::io::SyncIoBridge;
use zeroize::Zeroizing;

const IO_ERROR: &str = "Could not connect to the SSH host. Check the address, port and network.";
const SETUP_ERROR: &str =
    "Remote setup failed. Check Linux tools and ~/.fairedit permissions (0700).";
const CLOSED: &str = "SSH connection closed.";
static CHALLENGE: AtomicU64 = AtomicU64::new(1);

pub enum Login {
    Password(Zeroizing<String>),
    Device(Arc<PrivateKey>),
}

impl Login {
    pub fn device(seed: &[u8; 32]) -> Self {
        Self::Device(Arc::new(Ed25519Keypair::from_seed(seed).into()))
    }
}

pub struct Account {
    pub address: String,
    pub port: u16,
    pub user: String,
    pub login: Login,
    pub install: bool,
    pub fingerprint: Option<String>,
}

struct Trust {
    sink: Sink,
    pin: Mutex<Option<String>>,
    question: Mutex<Option<(u64, oneshot::Sender<bool>)>>,
}

impl Trust {
    async fn verify(&self, fingerprint: String) -> bool {
        let (tx, rx) = oneshot::channel();
        let id = CHALLENGE.fetch_add(1, Ordering::Relaxed);
        {
            let mut question = self.question.lock().unwrap();
            if let Some(pin) = self.pin.lock().unwrap().as_ref() {
                return pin == &fingerprint;
            }
            if question.is_some() {
                return false;
            }
            *question = Some((id, tx));
        }
        self.sink
            .send(1, json!({"challenge":id,"fingerprint":fingerprint}));
        let accepted = matches!(timeout(Duration::from_secs(90), rx).await, Ok(Ok(true)));
        let mut question = self.question.lock().unwrap();
        if accepted {
            *self.pin.lock().unwrap() = Some(fingerprint);
        }
        question.take_if(|(token, _)| *token == id);
        accepted
    }
}

struct Verify {
    trust: Arc<Trust>,
    failure: Arc<Mutex<&'static str>>,
}

impl client::Handler for Verify {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = server else {
            *self.failure.lock().unwrap() = "SSH host certificates are not supported on iPad.";
            return Ok(false);
        };
        let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
        let ok = self.trust.verify(fingerprint).await;
        if !ok {
            *self.failure.lock().unwrap() = if self.trust.pin.lock().unwrap().is_some() {
                "SSH host key changed. Verify the server identity before updating the saved key."
            } else {
                "SSH host key was not accepted."
            };
        }
        Ok(ok)
    }

    async fn kex_done(
        &mut self,
        _: Option<&[u8]>,
        _: &russh::Names,
        session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        let ident = session.remote_sshid();
        if ident.windows(7).any(|v| v.eq_ignore_ascii_case(b"windows")) {
            *self.failure.lock().unwrap() = "SSH reports Windows. Remote workspaces require Linux.";
            return Err(russh::Error::Disconnect);
        }
        Ok(())
    }
}

#[derive(Clone)]
pub struct Target {
    pub host: String,
    pub path: String,
    account: Arc<Account>,
    trust: Arc<Trust>,
    interrupt: watch::Sender<bool>,
}

// A shutdown on the duplicate descriptor wakes readers and writers even if
// the peer stopped acknowledging packets. No process is launched on iPad.
struct Transport {
    socket: TcpStream,
    handle: client::Handle<Verify>,
}

impl Drop for Transport {
    fn drop(&mut self) {
        let _ = self.socket.shutdown(Shutdown::Both);
    }
}

pub struct Bridge {
    pub stdin: Option<Box<dyn Write + Send>>,
    pub stdout: Option<Box<dyn Read + Send>>,
    transport: Transport,
}

impl Bridge {
    pub fn kill(&mut self) -> io::Result<()> {
        self.transport.socket.shutdown(Shutdown::Both)
    }
    pub fn wait(&mut self) -> io::Result<()> {
        self.kill()
    }
}

impl Target {
    pub fn new(mut account: Account, sink: Sink) -> Option<Self> {
        let address = &account.address;
        let user = &account.user;
        if address.is_empty()
            || address.len() > 253
            || account.port == 0
            || !address
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-_:".contains(&b))
            || user.is_empty()
            || user.len() > 128
            || !user
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
        {
            return None;
        }
        let endpoint = if address.contains(':') {
            format!("[{address}]")
        } else {
            address.clone()
        };
        let mut host = format!("{user}@{endpoint}");
        if account.port != 22 {
            host.push_str(&format!(":{}", account.port));
        }
        let trust = Arc::new(Trust {
            sink,
            pin: Mutex::new(account.fingerprint.take()),
            question: Mutex::new(None),
        });
        Some(Self {
            host,
            path: String::new(),
            account: Arc::new(account),
            trust,
            interrupt: watch::channel(false).0,
        })
    }

    pub fn confirm(&self, id: u64, accept: bool) {
        if let Some((_, tx)) = self
            .trust
            .question
            .lock()
            .unwrap()
            .take_if(|(key, _)| *key == id)
        {
            let _ = tx.send(accept);
        }
    }

    pub fn background(&self, paused: bool) {
        self.interrupt.send_replace(paused);
        if paused {
            self.trust.question.lock().unwrap().take();
        }
    }

    async fn login(&self) -> Result<Transport, String> {
        let account = &self.account;
        let tcp = timeout(
            Duration::from_secs(10),
            Socket::connect((account.address.as_str(), account.port)),
        )
        .await
        .map_err(|_| "SSH connection timed out.")?
        .map_err(|_| IO_ERROR)?;
        let _ = tcp.set_nodelay(true);
        let tcp = tcp.into_std().map_err(|_| IO_ERROR)?;
        let socket = tcp.try_clone().map_err(|_| IO_ERROR)?;
        let stream = Socket::from_std(tcp).map_err(|_| IO_ERROR)?;
        let config = client::Config {
            keepalive_interval: Some(Duration::from_secs(10)),
            keepalive_max: 3,
            max_channels: 4,
            ..Default::default()
        };
        let failure = Arc::new(Mutex::new("SSH handshake failed."));
        let handler = Verify {
            trust: self.trust.clone(),
            failure: failure.clone(),
        };
        let limit = if self.trust.pin.lock().unwrap().is_some() {
            15
        } else {
            105
        };
        let handle = timeout(
            Duration::from_secs(limit),
            client::connect_stream(Arc::new(config), stream, handler),
        )
        .await
        .map_err(|_| "SSH handshake timed out.")?
        .map_err(|_| *failure.lock().unwrap())?;
        let mut connection = Transport { socket, handle };
        let user = account.user.as_str();
        let result = timeout(Duration::from_secs(15), async {
            match &account.login {
                Login::Device(key) => {
                    connection
                        .handle
                        .authenticate_publickey(user, PrivateKeyWithHashAlg::new(key.clone(), None))
                        .await
                }
                Login::Password(password) => {
                    connection
                        .handle
                        .authenticate_password(user, password.as_str())
                        .await
                }
            }
        })
        .await
        .map_err(|_| "SSH login timed out.")?
        .map_err(|_| "SSH authentication failed.")?;
        if !result.success() {
            return Err("SSH login refused. Check the user and login method.".into());
        }
        Ok(connection)
    }

    // The shared Remote runs setup on blocking workers.
    fn run<T>(
        &self,
        cancel: &Cancellation,
        task: impl std::future::Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        let mut interrupted = self.interrupt.subscribe();
        if *interrupted.borrow() {
            return Err(CLOSED.into());
        }
        Handle::current().block_on(async {
            cancel.check()?;
            tokio::select! {
                output = task => output,
                _ = interrupted.changed() => Err(CLOSED.into()),
                _ = async {
                    while cancel.check().is_ok() { tokio::time::sleep(Duration::from_millis(100)).await; }
                } => Err("SSH setup cancelled.".into()),
            }
        })
    }

    pub fn ensure_service(&self, mode: Update, cancel: &Cancellation) -> Result<bool, String> {
        self.run(cancel, async {
            self.login()
                .await?
                .install(self.account.install, mode, cancel)
                .await
        })
    }

    pub fn connect(&self, resuming: bool, cancel: &Cancellation) -> Result<Bridge, String> {
        self.run(cancel, async {
            let transport = self.login().await?;
            if !resuming {
                transport
                    .install(self.account.install, Update::Automatic, cancel)
                    .await?;
            }
            cancel.check()?;
            let channel = timeout(Duration::from_secs(15), transport.command(BRIDGE))
                .await
                .map_err(|_| "SSH bridge startup timed out.")??;
            let (reader, writer) = tokio::io::split(channel.into_stream());
            Ok(Bridge {
                stdin: Some(Box::new(SyncIoBridge::new(writer))),
                stdout: Some(Box::new(SyncIoBridge::new(reader))),
                transport,
            })
        })
    }
}

impl Transport {
    async fn command(&self, text: &str) -> Result<russh::Channel<client::Msg>, String> {
        let mut channel = self
            .handle
            .channel_open_session()
            .await
            .map_err(|_| CLOSED)?;
        channel
            .exec(true, text.as_bytes())
            .await
            .map_err(|_| CLOSED)?;
        loop {
            match channel.wait().await {
                Some(ChannelMsg::Success) => return Ok(channel),
                Some(ChannelMsg::WindowAdjusted { .. }) => continue,
                _ => return Err("The SSH server refused the remote command.".into()),
            }
        }
    }

    async fn exchange(&self, command: &str, body: &[u8], seconds: u64) -> Result<String, String> {
        timeout(Duration::from_secs(seconds), async {
            let (mut reader, writer) = self.command(command).await?.split();
            let send = async {
                writer.data(body).await.map_err(|_| CLOSED.to_owned())?;
                writer.eof().await.map_err(|_| CLOSED.to_owned())
            };
            let receive = async {
                let mut data = Vec::new();
                let mut ok = false;
                let mut stderr = 0usize;
                while let Some(message) = reader.wait().await {
                    match message {
                        ChannelMsg::Data { data: chunk } if data.len() + chunk.len() <= 512 => {
                            data.extend_from_slice(&chunk)
                        }
                        ChannelMsg::ExtendedData { data, .. } if stderr + data.len() <= 4096 => {
                            stderr += data.len()
                        }
                        ChannelMsg::ExitStatus { exit_status: 0 } => ok = true,
                        ChannelMsg::Close => break,
                        ChannelMsg::WindowAdjusted { .. } | ChannelMsg::Eof => (),
                        _ => return Err(SETUP_ERROR.to_owned()),
                    }
                }
                if !ok {
                    return Err(SETUP_ERROR.to_owned());
                }
                String::from_utf8(data).map_err(|_| SETUP_ERROR.to_owned())
            };
            let (_, output) = tokio::try_join!(send, receive)?;
            Ok(output)
        })
        .await
        .map_err(|_| "SSH setup timed out.")?
    }

    async fn install(
        &self,
        enabled: bool,
        mode: Update,
        cancel: &Cancellation,
    ) -> Result<bool, String> {
        let probe = self.exchange("/bin/sh -s", PROBE.as_bytes(), 15).await?;
        // Decompression runs on the blocking setup thread, off the main and SSH I/O threads.
        let Some((cmd, data)) = install_plan(&probe, enabled, mode, cancel)? else {
            return Ok(false);
        };
        installed(&self.exchange(&cmd, &data, 90).await?)
    }
}
