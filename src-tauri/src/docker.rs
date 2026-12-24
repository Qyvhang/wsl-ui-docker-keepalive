//! Docker Engine access for WSL distributions.
//!
//! Every request runs the `docker` CLI inside the selected distribution through
//! the WSL executor and passes each argument as its own argv element: there is
//! no shell and no string interpolation, so user-supplied IDs and names cannot
//! break out into the distribution's shell.
//!
//! Structured results come from `docker inspect` JSON rather than the
//! human-readable CLI tables. Detection is per distribution, so the same code
//! works when several distros run their own Docker daemon.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Read};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::validation::validate_distro_name;
use crate::wsl::executor::wsl_command::CommandOutput;
use crate::wsl::executor::wsl_executor;
use crate::wsl::WslError;

/// Distro the Docker window should open with (or switch to when it already exists).
static DOCKER_WINDOW_TARGET: LazyLock<Mutex<Option<String>>> = LazyLock::new(|| Mutex::new(None));

const DEFAULT_LOG_TAIL: usize = 200;
const MAX_LOG_TAIL: usize = 10_000;
/// Upper bound for each captured stream, so a chatty container cannot send an
/// unbounded payload over IPC.
const MAX_LOG_BYTES: usize = 2 * 1024 * 1024;

// ==================== Types ====================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DockerErrorKind {
    NotInstalled,
    DaemonUnavailable,
    PermissionDenied,
    Timeout,
    InvalidArgument,
    CommandFailed,
    Parse,
    Wsl,
    DistroNotRunning,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerError {
    pub kind: DockerErrorKind,
    pub message: String,
}

impl DockerError {
    fn new(kind: DockerErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerEngine {
    pub distro: String,
    pub available: bool,
    pub server_version: Option<String>,
    pub error: Option<DockerError>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerPortBinding {
    /// Container-side port, e.g. `80/tcp`.
    pub container_port: String,
    pub host_ip: Option<String>,
    pub host_port: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainer {
    pub id: String,
    pub name: String,
    pub image: String,
    pub state: String,
    pub running: bool,
    pub health: Option<String>,
    pub compose_project: Option<String>,
    pub compose_service: Option<String>,
    pub ports: Vec<DockerPortBinding>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerImage {
    pub id: String,
    pub repo_tags: Vec<String>,
    pub repo_digests: Vec<String>,
    /// RFC 3339 timestamp (the HTTP API reports epoch seconds; converted).
    pub created: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerVolume {
    pub name: String,
    pub driver: String,
    pub mountpoint: String,
    pub scope: String,
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerNetworkContainer {
    pub id: String,
    pub name: String,
    pub ipv4: String,
    pub ipv6: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerNetwork {
    pub id: String,
    pub name: String,
    pub driver: String,
    pub scope: String,
    pub internal: bool,
    pub containers: Vec<DockerNetworkContainer>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerLogs {
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerStats {
    pub id: String,
    pub name: String,
    pub cpu_percent: f64,
    pub memory_used: u64,
    pub memory_limit: u64,
    pub memory_percent: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContainerAction {
    Start,
    Stop,
    Restart,
    Remove,
    Unpause,
}

impl ContainerAction {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "start" => Some(Self::Start),
            "stop" => Some(Self::Stop),
            "restart" => Some(Self::Restart),
            "remove" => Some(Self::Remove),
            "unpause" => Some(Self::Unpause),
            _ => None,
        }
    }
}

// ==================== Process plumbing ====================

fn validate_distro(distro: &str) -> Result<(), DockerError> {
    validate_distro_name(distro).map_err(|e| {
        DockerError::new(
            DockerErrorKind::InvalidArgument,
            format!("invalid distribution name: {}", e),
        )
    })
}

fn validate_ref(value: &str, what: &str) -> Result<(), DockerError> {
    let mut chars = value.chars();
    let valid_start = matches!(chars.next(), Some(c) if c.is_ascii_alphanumeric());
    let valid_rest = value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
    if !valid_start || !valid_rest || value.len() > 256 {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            format!("invalid {}: '{}'", what, value),
        ));
    }
    Ok(())
}

/// Image references (IDs, tags, registry paths, digests) contain characters
/// such as `:`, `/` and `@`, so they cannot use the strict container/volume
/// charset. Arguments are passed to `wsl --exec docker` as argv (no shell), and
/// the whitelist below still only allows Docker reference characters.
fn validate_image_ref(value: &str) -> Result<(), DockerError> {
    let valid = !value.is_empty()
        && value.len() <= 512
        && !value.starts_with('-')
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-' | ':' | '/' | '@'));
    if !valid {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            format!("invalid image: '{}'", value),
        ));
    }
    Ok(())
}

fn classify_failure(distro: &str, stderr: &str, stdout: &str) -> DockerError {
    let combined = format!("{}\n{}", stderr, stdout).to_lowercase();
    let message = if stderr.trim().is_empty() {
        stdout.trim().to_string()
    } else {
        stderr.trim().to_string()
    };

    // Permission first: "dial unix /var/run/docker.sock: connect: permission
    // denied" must not be reported as a stopped daemon.
    if combined.contains("permission denied") || combined.contains("got permission denied") {
        return DockerError::new(
            DockerErrorKind::PermissionDenied,
            format!(
                "permission denied for the Docker socket in '{}' (is the user in the docker group?)",
                distro
            ),
        );
    }
    // Daemon/socket problems next: messages like "network foo not found" or
    // "No such image" must not be misreported as a missing Docker CLI.
    if combined.contains("cannot connect to the docker daemon")
        || combined.contains("is the docker daemon running")
        || combined.contains("failed to connect to the docker daemon")
        || combined.contains("dial unix /var/run/docker.sock")
    {
        return DockerError::new(
            DockerErrorKind::DaemonUnavailable,
            format!("Docker daemon is not running in '{}'", distro),
        );
    }
    // Only signals that the executable itself is missing mean "not installed".
    if combined.contains("command not found")
        || combined.contains("executable file not found")
        || combined.contains("docker: not found")
        || combined.contains("docker: no such file or directory")
    {
        return DockerError::new(
            DockerErrorKind::NotInstalled,
            format!("docker is not installed in '{}'", distro),
        );
    }

    DockerError::new(
        DockerErrorKind::CommandFailed,
        if message.is_empty() {
            format!("docker command failed in '{}'", distro)
        } else {
            message
        },
    )
}

fn map_wsl_error(distro: &str, error: WslError) -> DockerError {
    match error {
        WslError::Timeout(message) => DockerError::new(
            DockerErrorKind::Timeout,
            format!("docker command timed out in '{}': {}", distro, message),
        ),
        other => DockerError::new(DockerErrorKind::Wsl, other.to_string()),
    }
}

fn run_docker_output(distro: &str, args: &[&str]) -> Result<CommandOutput, DockerError> {
    let output = wsl_executor()
        .exec_program(distro, None, "docker", args)
        .map_err(|error| map_wsl_error(distro, error))?;
    if !output.success {
        return Err(classify_failure(distro, &output.stderr, &output.stdout));
    }
    Ok(output)
}

fn run_docker(distro: &str, args: &[&str]) -> Result<String, DockerError> {
    run_docker_output(distro, args).map(|output| output.stdout)
}

fn parse_inspect_array(stdout: &str, what: &str) -> Result<Vec<Value>, DockerError> {
    let value: Value = serde_json::from_str(stdout.trim()).map_err(|e| {
        DockerError::new(
            DockerErrorKind::Parse,
            format!("failed to parse docker {} inspect output: {}", what, e),
        )
    })?;
    value.as_array().cloned().ok_or_else(|| {
        DockerError::new(
            DockerErrorKind::Parse,
            format!("docker {} inspect output was not a JSON array", what),
        )
    })
}

fn str_at(value: &Value, pointer: &str) -> Option<String> {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn string_array(value: &Value, pointer: &str) -> Vec<String> {
    value
        .pointer(pointer)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// `wsl -d <distro> --exec ...` starts a stopped distribution, so every Docker
/// command verifies the distribution is running first. The running list is
/// cached briefly so parallel commands of one refresh share a single
/// `wsl -l --running`. The TTL is deliberately short: within it, a distro that
/// was stopped externally can still pass the check and be started again.
fn ensure_distro_running(distro: &str) -> Result<(), DockerError> {
    use std::time::{Duration, Instant};

    static CACHE: LazyLock<Mutex<Option<(Instant, Vec<String>)>>> =
        LazyLock::new(|| Mutex::new(None));
    const TTL: Duration = Duration::from_millis(500);

    let now = Instant::now();
    let cached = CACHE.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let running = match cached {
        Some((at, names)) if now.duration_since(at) < TTL => names,
        _ => {
            let names = crate::wsl::list_running_distribution_names().map_err(|error| {
                DockerError::new(
                    DockerErrorKind::Wsl,
                    format!("failed to list running distributions: {}", error),
                )
            })?;
            *CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some((now, names.clone()));
            names
        }
    };

    if running.iter().any(|name| name.eq_ignore_ascii_case(distro)) {
        Ok(())
    } else {
        Err(DockerError::new(
            DockerErrorKind::DistroNotRunning,
            format!("distribution '{}' is not running", distro),
        ))
    }
}

// ==================== Containers ====================

/// Containers that still hold resources (and appear in `docker stats`): the
/// CLI inspect `State.Running` flag disagrees with the list API for `paused`
/// containers, so both paths derive this from the status string instead.
fn state_is_running(state: &str) -> bool {
    matches!(state, "running" | "paused")
}

fn parse_container(container: Value) -> DockerContainer {
    let state = str_at(&container, "/State/Status").unwrap_or_else(|| "unknown".to_string());
    DockerContainer {
        id: str_at(&container, "/Id").unwrap_or_default(),
        name: str_at(&container, "/Name")
            .unwrap_or_default()
            .trim_start_matches('/')
            .to_string(),
        image: str_at(&container, "/Config/Image")
            .or_else(|| str_at(&container, "/Image"))
            .unwrap_or_default(),
        running: state_is_running(&state),
        state,
        health: str_at(&container, "/State/Health/Status"),
        compose_project: str_at(&container, "/Config/Labels/com.docker.compose.project"),
        compose_service: str_at(&container, "/Config/Labels/com.docker.compose.service"),
        ports: parse_ports(container.pointer("/NetworkSettings/Ports")),
    }
}

/// Same container, from the `GET /containers/json?all=1` HTTP response.
/// That shape omits `State.Health`, so the health word is read from the
/// trailing parenthesised part of `Status` (e.g. `Up 3 hours (healthy)`).
fn parse_container_http(container: &Value) -> DockerContainer {
    let state = str_at(container, "/State").unwrap_or_else(|| "unknown".to_string());
    DockerContainer {
        id: str_at(container, "/Id").unwrap_or_default(),
        name: str_at(container, "/Names/0")
            .unwrap_or_default()
            .trim_start_matches('/')
            .to_string(),
        image: str_at(container, "/Image").unwrap_or_default(),
        running: state_is_running(&state),
        state,
        health: health_from_status(&str_at(container, "/Status").unwrap_or_default()),
        compose_project: str_at(container, "/Labels/com.docker.compose.project"),
        compose_service: str_at(container, "/Labels/com.docker.compose.service"),
        ports: parse_http_ports(container.get("Ports")),
    }
}

/// Extract the health word Docker appends to the human `Status` text.
fn health_from_status(status: &str) -> Option<String> {
    let rest = status.trim().strip_suffix(')')?;
    let (_, keyword) = rest.rsplit_once('(')?;
    match keyword.trim() {
        "healthy" => Some("healthy".to_string()),
        "unhealthy" => Some("unhealthy".to_string()),
        "health: starting" => Some("starting".to_string()),
        _ => None,
    }
}

/// `Ports` in `/containers/json`: `{PrivatePort, PublicPort?, Type, IP?}`.
fn parse_http_ports(ports: Option<&Value>) -> Vec<DockerPortBinding> {
    let mut result = Vec::new();
    if let Some(items) = ports.and_then(Value::as_array) {
        for item in items {
            let Some(private_port) = item.get("PrivatePort").and_then(Value::as_u64) else {
                continue;
            };
            let protocol = item.get("Type").and_then(Value::as_str).unwrap_or("tcp");
            result.push(DockerPortBinding {
                container_port: format!("{}/{}", private_port, protocol),
                host_ip: str_at(item, "/IP"),
                host_port: item
                    .get("PublicPort")
                    .and_then(Value::as_u64)
                    .map(|port| port.to_string()),
            });
        }
    }
    sort_ports(result)
}

fn parse_ports(ports: Option<&Value>) -> Vec<DockerPortBinding> {
    let mut result = Vec::new();
    if let Some(map) = ports.and_then(Value::as_object) {
        for (container_port, bindings) in map {
            match bindings.as_array() {
                Some(bindings) if !bindings.is_empty() => {
                    for binding in bindings {
                        result.push(DockerPortBinding {
                            container_port: container_port.clone(),
                            host_ip: str_at(binding, "/HostIp"),
                            host_port: str_at(binding, "/HostPort"),
                        });
                    }
                }
                _ => result.push(DockerPortBinding {
                    container_port: container_port.clone(),
                    host_ip: None,
                    host_port: None,
                }),
            }
        }
    }
    sort_ports(result)
}

fn sort_ports(mut result: Vec<DockerPortBinding>) -> Vec<DockerPortBinding> {
    result.sort_by(|a, b| {
        a.container_port
            .cmp(&b.container_port)
            .then_with(|| a.host_port.cmp(&b.host_port))
    });
    result
}

pub fn container_action(
    distro: &str,
    container: &str,
    action: ContainerAction,
) -> Result<(), DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    validate_ref(container, "container")?;
    match action {
        ContainerAction::Start => {
            run_docker(distro, &["start", container])?;
        }
        ContainerAction::Stop => {
            run_docker(distro, &["stop", container])?;
        }
        ContainerAction::Restart => {
            run_docker(distro, &["restart", container])?;
        }
        ContainerAction::Remove => {
            run_docker(distro, &["rm", "-f", container])?;
        }
        ContainerAction::Unpause => {
            run_docker(distro, &["unpause", container])?;
        }
    }
    Ok(())
}

pub fn container_logs(
    distro: &str,
    container: &str,
    tail: Option<usize>,
) -> Result<DockerLogs, DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    validate_ref(container, "container")?;
    let tail = tail.unwrap_or(DEFAULT_LOG_TAIL);
    if tail == 0 || tail > MAX_LOG_TAIL {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            format!("log tail must be between 1 and {}", MAX_LOG_TAIL),
        ));
    }
    let tail_arg = tail.to_string();
    let output = run_docker_output(
        distro,
        &["logs", "--timestamps", "--tail", &tail_arg, container],
    )?;
    Ok(DockerLogs {
        stdout: truncate_stream(output.stdout),
        stderr: truncate_stream(output.stderr),
    })
}

// ==================== Container creation ====================

// Bounds that keep one `docker run` far below the distro's `execve` argv limit
// and stop a form from becoming an unbounded paste target.
const MAX_PORTS: usize = 64;
const MAX_MOUNTS: usize = 64;
const MAX_ENV: usize = 128;
const MAX_LABELS: usize = 64;
const MAX_NETWORKS: usize = 16;
const MAX_ALIASES: usize = 16;
const MAX_COMMAND_WORDS: usize = 64;
const MAX_ARGV: usize = 800;
const MAX_ENV_VALUE_LEN: usize = 8 * 1024;
const MAX_PATH_LEN: usize = 4096;
const MAX_TOKEN_LEN: usize = 1024;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortSpec {
    pub container_port: u16,
    #[serde(default)]
    pub host_port: Option<u16>,
    #[serde(default)]
    pub host_ip: Option<String>,
    #[serde(default)]
    pub protocol: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MountKind {
    Bind,
    Volume,
    Tmpfs,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MountSpec {
    /// Bind host path or named volume. A tmpfs mount has none.
    #[serde(default)]
    pub source: Option<String>,
    pub target: String,
    #[serde(default)]
    pub read_only: bool,
    pub kind: MountKind,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnvSpec {
    pub key: String,
    #[serde(default)]
    pub value: String,
}

/// Everything the create form collects. Field names map one-to-one onto the
/// `docker run` options in `build_create_args`; nothing here reaches a shell.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContainerCreateSpec {
    pub image: String,
    pub name: String,
    #[serde(default)]
    pub restart: Option<String>,
    #[serde(default)]
    pub ports: Vec<PortSpec>,
    #[serde(default)]
    pub mounts: Vec<MountSpec>,
    #[serde(default)]
    pub env: Vec<EnvSpec>,
    #[serde(default)]
    pub labels: Vec<EnvSpec>,
    #[serde(default)]
    pub networks: Vec<String>,
    #[serde(default)]
    pub network_aliases: Vec<String>,
    #[serde(default)]
    pub command: Vec<String>,
    #[serde(default)]
    pub entrypoint: Option<String>,
    #[serde(default)]
    pub working_dir: Option<String>,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub hostname: Option<String>,
    #[serde(default)]
    pub memory: Option<String>,
    #[serde(default)]
    pub memory_reservation: Option<String>,
    #[serde(default)]
    pub cpus: Option<String>,
    #[serde(default)]
    pub cpuset: Option<String>,
    #[serde(default)]
    pub privileged: bool,
    #[serde(default)]
    pub publish_all: bool,
    /// `--pull always`: refuse a stale local copy of the tag.
    #[serde(default)]
    pub pull_always: bool,
}

fn invalid(what: &str, value: &str) -> DockerError {
    DockerError::new(
        DockerErrorKind::InvalidArgument,
        format!("invalid {}: '{}'", what, value),
    )
}

fn too_many(what: &str, limit: usize) -> DockerError {
    DockerError::new(
        DockerErrorKind::InvalidArgument,
        format!("too many {}: the limit is {}", what, limit),
    )
}

/// Docker's own name rule: alphanumerics plus `_`, `.` and `-`, starting with an
/// alphanumeric.
fn validate_container_name(value: &str) -> Result<(), DockerError> {
    let valid = !value.is_empty()
        && value.len() <= 128
        && value
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
    if !valid {
        return Err(invalid("container name", value));
    }
    Ok(())
}

/// A single-token option value. The leading `-` is refused even though nothing
/// here goes through a shell: `wsl --exec docker -w -x /app` would hand `-x` to
/// the CLI as the working directory's flag instead of its value.
fn validate_option_value(value: &str, what: &str, max_len: usize) -> Result<(), DockerError> {
    let valid = !value.is_empty()
        && value.len() <= max_len
        && !value.starts_with('-')
        && !value.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f);
    if !valid {
        return Err(invalid(what, value));
    }
    Ok(())
}

/// Absolute path inside the distribution. `..` is refused so a bind source
/// cannot be quietly rewritten by the kernel's path resolution after we have
/// shown the preview.
fn validate_abs_path(value: &str, what: &str) -> Result<(), DockerError> {
    validate_option_value(value, what, MAX_PATH_LEN)?;
    if !value.starts_with('/') || value.split('/').any(|segment| segment == "..") {
        return Err(invalid(what, value));
    }
    Ok(())
}

fn validate_env_key(value: &str) -> Result<(), DockerError> {
    let mut chars = value.chars();
    let valid = value.len() <= 256
        && chars
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_');
    if !valid {
        return Err(invalid("environment variable name", value));
    }
    Ok(())
}

/// Values are free text (that is the point of an env var), so only the shapes
/// that would break the argv contract are refused.
fn validate_env_value(value: &str) -> Result<(), DockerError> {
    let valid = value.len() <= MAX_ENV_VALUE_LEN
        && !value
            .chars()
            .any(|c| (c as u32) < 0x20 && c != '\t' || (c as u32) == 0x7f);
    if !valid {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            "environment value must be plain text of at most 8192 characters".to_string(),
        ));
    }
    Ok(())
}

/// Label keys are freer than env keys (dots and dashes are conventional) but
/// still cannot contain the separator or look like an option.
fn validate_label_key(value: &str) -> Result<(), DockerError> {
    let valid = !value.is_empty()
        && value.len() <= 256
        && !value.starts_with('-')
        && !value.contains('=')
        && !value.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f);
    if !valid {
        return Err(invalid("label name", value));
    }
    Ok(())
}

fn validate_restart(value: &str) -> Result<(), DockerError> {
    let retry_ok = value.strip_prefix("on-failure:").map_or(false, |retries| {
        retries
            .parse::<u32>()
            .map_or(false, |n| n > 0 && n <= 1000)
    });
    let valid = matches!(value, "no" | "always" | "unless-stopped") || value == "on-failure" || retry_ok;
    if !valid {
        return Err(invalid("restart policy", value));
    }
    Ok(())
}

/// `docker` sizes: plain bytes or a binary suffix (`512k`, `1g`, `1024m`).
fn validate_size(value: &str, what: &str) -> Result<(), DockerError> {
    let (number, unit) = match value.chars().last() {
        Some(last) if !last.is_ascii_digit() => value.split_at(value.len() - last.len_utf8()),
        _ => (value, ""),
    };
    let number_ok = !number.is_empty()
        && number.len() <= 16
        && number
            .chars()
            .all(|c| c.is_ascii_digit() || c == '.')
        && number
            .parse::<f64>()
            .ok()
            .is_some_and(|amount| amount.is_finite() && amount > 0.0);
    let unit_ok = unit.is_empty()
        || matches!(unit, "b" | "B" | "k" | "K" | "m" | "M" | "g" | "G");
    if !number_ok || !unit_ok {
        return Err(invalid(what, value));
    }
    Ok(())
}

fn validate_cpus(value: &str) -> Result<(), DockerError> {
    let valid = value.len() <= 16
        && value
            .chars()
            .all(|c| c.is_ascii_digit() || c == '.')
        && value
            .parse::<f64>()
            .ok()
            .is_some_and(|amount| amount.is_finite() && amount > 0.0);
    if !valid {
        return Err(invalid("CPU limit", value));
    }
    Ok(())
}

/// CPU list syntax: `0`, `0-3`, `0,2,4-7`.
fn validate_cpuset(value: &str) -> Result<(), DockerError> {
    let valid = !value.is_empty()
        && value.len() <= 256
        && !value.starts_with('-')
        && value
            .chars()
            .all(|c| c.is_ascii_digit() || c == ',' || c == '-');
    if !valid {
        return Err(invalid("CPU set", value));
    }
    Ok(())
}

/// Words after `--`: the CLI stops parsing its own options there, so a leading
/// `-` is legitimate (e.g. `sh -c`). Control characters are still refused
/// because they cannot be what the user meant to type into a form field.
fn validate_command_word(value: &str) -> Result<(), DockerError> {
    let valid = value.len() <= MAX_TOKEN_LEN
        && !value.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f);
    if !valid {
        return Err(invalid("command argument", value));
    }
    Ok(())
}

fn port_arg(port: &PortSpec) -> Result<String, DockerError> {
    if port.container_port == 0 {
        return Err(invalid("container port", "0"));
    }
    let protocol = match port.protocol.as_deref().map(str::trim) {
        None | Some("") => "tcp",
        Some("tcp") => "tcp",
        Some("udp") => "udp",
        Some("sctp") => "sctp",
        Some(other) => return Err(invalid("protocol", other)),
    };
    let mut out = String::new();
    if let Some(ip) = port.host_ip.as_deref().map(str::trim).filter(|ip| !ip.is_empty()) {
        // An IP literal only: a hostname here would be a DNS lookup the CLI
        // cannot do the way the user expects, and the grammar is easy to get
        // wrong, so `IpAddr` decides.
        if ip.parse::<std::net::IpAddr>().is_err() {
            return Err(invalid("host IP", ip));
        }
        if port.host_port.is_none() {
            return Err(DockerError::new(
                DockerErrorKind::InvalidArgument,
                format!("host IP '{}' needs a host port", ip),
            ));
        }
        out.push_str(ip);
        out.push(':');
    }
    if let Some(host) = port.host_port {
        out.push_str(&host.to_string());
        out.push(':');
    }
    out.push_str(&port.container_port.to_string());
    out.push('/');
    out.push_str(protocol);
    Ok(out)
}

fn mount_arg(mount: &MountSpec) -> Result<String, DockerError> {
    validate_abs_path(&mount.target, "mount target")?;
    let mut parts: Vec<String> = Vec::with_capacity(4);
    match mount.kind {
        MountKind::Bind => {
            let source = mount
                .source
                .as_deref()
                .filter(|source| !source.trim().is_empty())
                .ok_or_else(|| invalid("bind source", ""))?;
            validate_abs_path(source.trim(), "bind source")?;
            parts.push("type=bind".to_string());
            parts.push(format!("source={}", source.trim()));
        }
        MountKind::Volume => {
            let source = mount
                .source
                .as_deref()
                .filter(|source| !source.trim().is_empty())
                .ok_or_else(|| invalid("volume name", ""))?;
            validate_ref(source.trim(), "volume name")
                .map_err(|_| invalid("volume name", source))?;
            parts.push("type=volume".to_string());
            parts.push(format!("source={}", source.trim()));
        }
        MountKind::Tmpfs => {
            if mount.source.as_deref().is_some_and(|s| !s.trim().is_empty()) {
                return Err(DockerError::new(
                    DockerErrorKind::InvalidArgument,
                    "a tmpfs mount has no source".to_string(),
                ));
            }
            parts.push("type=tmpfs".to_string());
        }
    }
    parts.push(format!("target={}", mount.target.trim()));
    if mount.read_only {
        parts.push("readonly".to_string());
    }
    Ok(parts.join(","))
}

/// Build the `docker run` argv. Pure, so the injection rules and the exact
/// argument order are covered by unit tests instead of by a live daemon.
fn build_create_args(spec: &ContainerCreateSpec) -> Result<Vec<String>, DockerError> {
    validate_image_ref(&spec.image)?;
    validate_container_name(&spec.name)?;
    if spec.ports.len() > MAX_PORTS {
        return Err(too_many("port mappings", MAX_PORTS));
    }
    if spec.mounts.len() > MAX_MOUNTS {
        return Err(too_many("mounts", MAX_MOUNTS));
    }
    if spec.env.len() > MAX_ENV {
        return Err(too_many("environment variables", MAX_ENV));
    }
    if spec.labels.len() > MAX_LABELS {
        return Err(too_many("labels", MAX_LABELS));
    }
    if spec.networks.len() > MAX_NETWORKS {
        return Err(too_many("networks", MAX_NETWORKS));
    }
    if spec.network_aliases.len() > MAX_ALIASES {
        return Err(too_many("network aliases", MAX_ALIASES));
    }
    if spec.command.len() > MAX_COMMAND_WORDS {
        return Err(too_many("command arguments", MAX_COMMAND_WORDS));
    }

    let mut args: Vec<String> = vec![
        "run".to_string(),
        "--detach".to_string(),
        "--name".to_string(),
        spec.name.clone(),
    ];

    if let Some(restart) = spec.restart.as_deref().map(str::trim) {
        if !restart.is_empty() {
            validate_restart(restart)?;
            args.push("--restart".to_string());
            args.push(restart.to_string());
        }
    }
    if spec.pull_always {
        args.push("--pull".to_string());
        args.push("always".to_string());
    }
    if spec.publish_all {
        args.push("-P".to_string());
    }

    for (flag, label, value, kind) in [
        ("-w", "working directory", &spec.working_dir, FieldKind::Path),
        ("-u", "user", &spec.user, FieldKind::Token),
        ("--hostname", "hostname", &spec.hostname, FieldKind::Token),
        ("--entrypoint", "entrypoint", &spec.entrypoint, FieldKind::Token),
        ("--memory", "memory limit", &spec.memory, FieldKind::Size),
        (
            "--memory-reservation",
            "memory reservation",
            &spec.memory_reservation,
            FieldKind::Size,
        ),
        ("--cpus", "CPU limit", &spec.cpus, FieldKind::Cpus),
        ("--cpuset-cpus", "CPU set", &spec.cpuset, FieldKind::Cpuset),
    ] {
        let Some(raw) = value else { continue };
        let value = raw.trim();
        if value.is_empty() {
            continue;
        }
        match kind {
            FieldKind::Path => validate_abs_path(value, label)?,
            FieldKind::Size => validate_size(value, label)?,
            FieldKind::Cpus => validate_cpus(value)?,
            FieldKind::Cpuset => validate_cpuset(value)?,
            FieldKind::Token => validate_option_value(value, label, MAX_TOKEN_LEN)?,
        }
        args.push(flag.to_string());
        args.push(value.to_string());
    }

    for port in &spec.ports {
        args.push("-p".to_string());
        args.push(port_arg(port)?);
    }
    for mount in &spec.mounts {
        args.push("--mount".to_string());
        args.push(mount_arg(mount)?);
    }
    for entry in &spec.env {
        validate_env_key(&entry.key)?;
        validate_env_value(&entry.value)?;
        args.push("-e".to_string());
        args.push(format!("{}={}", entry.key, entry.value));
    }
    for label in &spec.labels {
        validate_label_key(&label.key)?;
        validate_env_value(&label.value)?;
        args.push("-l".to_string());
        args.push(format!("{}={}", label.key, label.value));
    }
    for network in &spec.networks {
        let network = network.trim();
        if network.is_empty() {
            continue;
        }
        validate_ref(network, "network").map_err(|_| invalid("network", network))?;
        args.push("--network".to_string());
        args.push(network.to_string());
    }
    for alias in &spec.network_aliases {
        let alias = alias.trim();
        if alias.is_empty() {
            continue;
        }
        validate_ref(alias, "network alias").map_err(|_| invalid("network alias", alias))?;
        args.push("--network-alias".to_string());
        args.push(alias.to_string());
    }
    if spec.privileged {
        args.push("--privileged".to_string());
    }

    args.push(spec.image.clone());

    // `--` keeps the container's own command from being read as more docker
    // flags, which is why command words only need the control-character guard.
    if !spec.command.is_empty() {
        args.push("--".to_string());
        for word in &spec.command {
            validate_command_word(word)?;
            args.push(word.clone());
        }
    }

    if args.len() > MAX_ARGV {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            format!(
                "too many arguments for one docker run ({} > {})",
                args.len(),
                MAX_ARGV
            ),
        ));
    }
    Ok(args)
}

#[derive(Clone, Copy)]
enum FieldKind {
    Path,
    Size,
    Cpus,
    Cpuset,
    Token,
}

/// Keys that usually hold a credential. Their values stay out of the preview so
/// copying the command does not turn into copying a secret to a chat window.
fn looks_secret(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    [
        "PASSWORD",
        "PASSWD",
        "PWD",
        "SECRET",
        "TOKEN",
        "CREDENTIAL",
        "PRIVATE",
        "APIKEY",
        "API_KEY",
        "ACCESS_KEY",
        "AUTH",
    ]
    .iter()
    .any(|needle| upper.contains(needle))
}

fn preview_word(value: &str) -> String {
    let plain = !value.is_empty()
        && value.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-' | '/' | ':' | '=' | '@' | '+' | ',' | '%')
        });
    if plain {
        return value.to_string();
    }
    let mut quoted = String::from("'");
    for ch in value.chars() {
        if ch == '\'' {
            quoted.push_str("'\\''");
        } else {
            quoted.push(ch);
        }
    }
    quoted.push('\'');
    quoted
}

/// Human-readable form of the argv vector. The app never executes this string;
/// it is shown so the user can see what the form actually means.
fn preview_command(args: &[String]) -> String {
    let mut out = String::from("docker");
    let mut masks_next = false;
    for arg in args {
        out.push(' ');
        if masks_next {
            masks_next = false;
            match arg.split_once('=') {
                Some((key, _)) if looks_secret(key) => {
                    out.push_str(&preview_word(&format!("{}=***", key)))
                }
                _ => out.push_str(&preview_word(arg)),
            }
            continue;
        }
        masks_next = arg == "-e";
        out.push_str(&preview_word(arg));
    }
    out
}

fn create_container(distro: &str, spec: &ContainerCreateSpec) -> Result<String, DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    let args = build_create_args(spec)?;
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    // `docker run` answers with the new container id on stdout.
    Ok(run_docker(distro, &refs)?.trim().to_string())
}

/// Keep the newest `MAX_LOG_BYTES` bytes. Docker logs are chronological, so the
/// end holds the most recent (and usually most relevant) messages.
fn truncate_stream(value: String) -> String {
    if value.len() <= MAX_LOG_BYTES {
        return value;
    }
    let mut start = value.len() - MAX_LOG_BYTES;
    while !value.is_char_boundary(start) {
        start += 1;
    }
    let mut result = String::from("… (earlier output truncated) …\n");
    result.push_str(&value[start..]);
    result
}

/// `docker stats` emits terminal control sequences (cursor home / line clear)
/// even when its stdout is a pipe; strip them before parsing JSON lines.
fn strip_ansi_sequences(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '\u{1b}' {
            out.push(ch);
            continue;
        }
        match chars.peek() {
            // CSI sequence: ESC [ ... final byte in 0x40..=0x7E
            Some('[') => {
                chars.next();
                for next in chars.by_ref() {
                    if ('\u{40}'..='\u{7e}').contains(&next) {
                        break;
                    }
                }
            }
            // OSC sequence terminated by BEL or ST (ESC \)
            Some(']') => {
                chars.next();
                while let Some(next) = chars.next() {
                    if next == '\u{07}' {
                        break;
                    }
                    if next == '\u{1b}' && chars.peek() == Some(&'\\') {
                        chars.next();
                        break;
                    }
                }
            }
            // Two-character escape
            Some(_) => {
                chars.next();
            }
            None => {}
        }
    }
    out
}

fn parse_stats_line(line: &str) -> Option<DockerContainerStats> {
    let cleaned = strip_ansi_sequences(line);
    let value: Value = serde_json::from_str(cleaned.trim()).ok()?;
    let id = str_at(&value, "/ID").or_else(|| str_at(&value, "/Container"))?;
    if id.is_empty() {
        return None;
    }
    let (memory_used, memory_limit) = value
        .get("MemUsage")
        .and_then(Value::as_str)
        .map(parse_memory_usage)
        .unwrap_or((0, 0));

    Some(DockerContainerStats {
        id,
        name: str_at(&value, "/Name").unwrap_or_default(),
        cpu_percent: value
            .get("CPUPerc")
            .and_then(Value::as_str)
            .map(parse_percent)
            .unwrap_or(0.0),
        memory_used,
        memory_limit,
        memory_percent: value
            .get("MemPerc")
            .and_then(Value::as_str)
            .map(parse_percent)
            .unwrap_or(0.0),
    })
}

fn parse_percent(text: &str) -> f64 {
    text.trim()
        .trim_end_matches('%')
        .trim()
        .parse()
        .unwrap_or(0.0)
}

fn parse_memory_usage(text: &str) -> (u64, u64) {
    let mut parts = text.split(" / ");
    let used = parts.next().map(parse_docker_size).unwrap_or(0);
    let limit = parts.next().map(parse_docker_size).unwrap_or(0);
    (used, limit)
}

/// Parse Docker CLI size strings such as `47.68MiB`, `471kB`, `15.6GiB`.
/// Docker reports memory in binary units (KiB/MiB/GiB) and I/O in decimal
/// units (kB/MB/GB), so both families are accepted.
fn parse_docker_size(text: &str) -> u64 {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return 0;
    }
    let split_at = trimmed
        .find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-'))
        .unwrap_or(trimmed.len());
    let (number, unit) = trimmed.split_at(split_at);
    let value: f64 = number.parse().unwrap_or(0.0);
    let multiplier = match unit.trim().to_ascii_lowercase().as_str() {
        "" | "b" => 1.0,
        "kb" | "k" => 1_000.0,
        "mb" | "m" => 1_000_000.0,
        "gb" | "g" => 1_000_000_000.0,
        "tb" | "t" => 1_000_000_000_000.0,
        "kib" => 1024.0,
        "mib" => 1024.0 * 1024.0,
        "gib" => 1024.0 * 1024.0 * 1024.0,
        "tib" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        _ => 1.0,
    };
    if value <= 0.0 {
        0
    } else {
        (value * multiplier).round() as u64
    }
}

// ==================== Images ====================

fn parse_image(image: Value) -> DockerImage {
    DockerImage {
        id: str_at(&image, "/Id").unwrap_or_default(),
        repo_tags: string_array(&image, "/RepoTags"),
        repo_digests: string_array(&image, "/RepoDigests"),
        created: str_at(&image, "/Created").unwrap_or_default(),
        size: image.get("Size").and_then(Value::as_u64).unwrap_or(0),
    }
}

/// Same image, from the `GET /images/json` HTTP response: `Created` is epoch
/// seconds there, so it is converted to the RFC 3339 string the UI formats.
fn parse_image_http(image: &Value) -> DockerImage {
    let created = image
        .get("Created")
        .and_then(Value::as_u64)
        .map(epoch_to_iso)
        .unwrap_or_default();
    DockerImage {
        id: str_at(image, "/Id").unwrap_or_default(),
        repo_tags: string_array(image, "/RepoTags"),
        repo_digests: string_array(image, "/RepoDigests"),
        created,
        size: image.get("Size").and_then(Value::as_u64).unwrap_or(0),
    }
}

/// Convert Unix epoch seconds to `YYYY-MM-DDTHH:MM:SSZ` without a date crate
/// (civil-from-days, Howard Hinnant's algorithm).
fn epoch_to_iso(seconds: u64) -> String {
    let secs = seconds as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (hour, minute, second) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year, month, day, hour, minute, second
    )
}

pub fn remove_image(distro: &str, image: &str, force: bool) -> Result<(), DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    validate_image_ref(image)?;
    if force {
        run_docker(distro, &["rmi", "-f", image])?;
    } else {
        run_docker(distro, &["rmi", image])?;
    }
    Ok(())
}

pub fn prune_images(distro: &str) -> Result<String, DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    run_docker(distro, &["image", "prune", "-f"])
}

// ==================== Volumes ====================

fn parse_volume(volume: Value) -> DockerVolume {
    DockerVolume {
        name: str_at(&volume, "/Name").unwrap_or_default(),
        driver: str_at(&volume, "/Driver").unwrap_or_default(),
        mountpoint: str_at(&volume, "/Mountpoint").unwrap_or_default(),
        scope: str_at(&volume, "/Scope").unwrap_or_default(),
        created_at: str_at(&volume, "/CreatedAt"),
    }
}

pub fn remove_volume(distro: &str, name: &str) -> Result<(), DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    validate_ref(name, "volume")?;
    run_docker(distro, &["volume", "rm", name])?;
    Ok(())
}

pub fn prune_volumes(distro: &str) -> Result<String, DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    run_docker(distro, &["volume", "prune", "-f"])
}

// ==================== Networks ====================

fn parse_network(network: Value) -> DockerNetwork {
    let containers = network
        .pointer("/Containers")
        .and_then(Value::as_object)
        .map(|entries| {
            entries
                .iter()
                .map(|(id, info)| DockerNetworkContainer {
                    id: id.clone(),
                    name: str_at(info, "/Name").unwrap_or_default(),
                    ipv4: str_at(info, "/IPv4Address").unwrap_or_default(),
                    ipv6: str_at(info, "/IPv6Address").unwrap_or_default(),
                })
                .collect()
        })
        .unwrap_or_default();

    DockerNetwork {
        id: str_at(&network, "/Id").unwrap_or_default(),
        name: str_at(&network, "/Name").unwrap_or_default(),
        driver: str_at(&network, "/Driver").unwrap_or_default(),
        scope: str_at(&network, "/Scope").unwrap_or_default(),
        internal: network
            .pointer("/Internal")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        containers,
    }
}

pub fn remove_network(distro: &str, network: &str) -> Result<(), DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    validate_ref(network, "network")?;
    run_docker(distro, &["network", "rm", network])?;
    Ok(())
}

// ==================== Snapshot ====================

/// One engine probe plus all four resource lists, fetched through a single
/// `wsl.exe` shell so a refresh pays the WSL startup cost only once.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerSnapshot {
    pub engine: DockerEngine,
    pub containers: Vec<DockerContainer>,
    pub images: Vec<DockerImage>,
    pub volumes: Vec<DockerVolume>,
    pub networks: Vec<DockerNetwork>,
    /// Lists that could not be read. The other sections still describe the
    /// engine as of this one invocation, so a single broken query degrades its
    /// own tab instead of blanking the whole page.
    pub errors: Vec<DockerError>,
}

/// Fixed shell script (no user input): run each Docker query once and emit
/// sections framed by `@@NAME:status` lines. A section is only marked `ok`
/// when the command actually succeeded — failures carry the CLI message so
/// the snapshot reports them instead of pretending the list is empty.
///
/// Fast path: when the daemon is reachable the same way the CLI would reach
/// it (default unix socket, no `DOCKER_HOST` / `currentContext` override) and
/// `curl` is installed, the five reads go through the Docker Engine HTTP API
/// — one tiny curl instead of nine docker CLI startups. Any failure (socket
/// blocked because the user needs sudo, daemon down, curl missing, custom
/// context...) falls through to the CLI pipeline, which owns the canonical
/// error classification, so behaviour never gets worse than before.
/// `@@FORMAT:http` tells the parser which shape the sections carry; its
/// absence means CLI inspect output.
const SNAPSHOT_SCRIPT: &str = r#"
fast=""
if [ -z "$DOCKER_HOST" ] && [ -z "$DOCKER_CONTEXT" ] && [ -z "$DOCKER_CONFIG" ] && command -v curl >/dev/null 2>&1; then
  if [ -f "$HOME/.docker/config.json" ] && grep -q '"currentContext"' "$HOME/.docker/config.json" 2>/dev/null; then
    fast=""
  elif [ -S /var/run/docker.sock ]; then
    fast=1
  fi
fi

if [ -n "$fast" ]; then
  fetch() { curl -fsS --max-time 10 --unix-socket /var/run/docker.sock "http://localhost$1" 2>/dev/null; }
  info=$(fetch /info); rc=$?
  if [ $rc -eq 0 ]; then containers=$(fetch '/containers/json?all=1'); rc=$?; fi
  if [ $rc -eq 0 ]; then images=$(fetch /images/json); rc=$?; fi
  if [ $rc -eq 0 ]; then volumes=$(fetch /volumes); rc=$?; fi
  if [ $rc -eq 0 ]; then networks=$(fetch /networks); rc=$?; fi
  if [ $rc -eq 0 ] && [ -n "$info" ]; then
    printf '@@FORMAT:http\n'
    printf '@@ENGINE:ok\n%s\n' "$info"
    printf '@@CONTAINERS:ok\n%s\n' "$containers"
    printf '@@IMAGES:ok\n%s\n' "$images"
    printf '@@VOLUMES:ok\n%s\n' "$volumes"
    printf '@@NETWORKS:ok\n%s\n' "$networks"
    exit 0
  fi
fi

errfile=$(mktemp 2>/dev/null) || {
  # A predictable fallback under shared /tmp invites symlink attacks from
  # other local users, so the CLI pipeline refuses to run without mktemp.
  printf '@@ENGINE:err\n%s\n' "mktemp is unavailable; cannot run the Docker snapshot safely"
  exit 0
}
trap 'rm -f "$errfile"' 0

info=$(docker info --format '{{json .}}' 2>"$errfile")
if [ $? -ne 0 ]; then
  printf '@@ENGINE:err\n%s\n' "$(cat "$errfile" 2>/dev/null)"
  exit 0
fi
printf '@@ENGINE:ok\n%s\n' "$info"

dump() {
  name=$1; type=$2; shift 2
  ids=$("$@" 2>"$errfile")
  if [ $? -ne 0 ]; then
    # Return, never exit: a failing list is that list's problem, and the
    # sections after it still have to be reported.
    printf '@@%s:err\n%s\n' "$name" "$(cat "$errfile" 2>/dev/null)"
    return 0
  fi
  if [ -z "$ids" ]; then printf '@@%s:ok\n[]\n' "$name"; return 0; fi
  set -- $ids
  if [ $# -gt 100 ]; then
    # Inspect in batches of 100 ids so large hosts stay well below ARG_MAX.
    acc=""; sep=""
    while [ $# -gt 0 ]; do
      batch=""; n=0
      while [ $# -gt 0 ] && [ $n -lt 100 ]; do batch="$batch $1"; shift; n=$((n+1)); done
      chunk=$(docker inspect --type "$type" $batch 2>"$errfile")
      rc=$?
      if [ $rc -ne 0 ] && [ -z "$chunk" ]; then
        err=$(cat "$errfile" 2>/dev/null)
        case "$err" in
          *"No such"*|*"no such"*) continue ;;
          *) printf '@@%s:err\n%s\n' "$name" "$err"; return 0 ;;
        esac
      fi
      inner=$(printf '%s' "$chunk" | tr -d '\n')
      inner=${inner#[}
      inner=${inner%]}
      if [ -n "$inner" ]; then
        acc="$acc$sep$inner"
        sep=","
      fi
    done
    printf '@@%s:ok\n[%s]\n' "$name" "$acc"
    return 0
  fi
  out=$(docker inspect --type "$type" $ids 2>"$errfile")
  if [ -n "$out" ]; then
    printf '@@%s:ok\n%s\n' "$name" "$out"
    return 0
  fi
  err=$(cat "$errfile" 2>/dev/null)
  case "$err" in
    *"No such"*|*"no such"*)
      # Every listed object vanished before inspect ran; an empty list is
      # the truthful answer, not a failure.
      printf '@@%s:ok\n[]\n' "$name" ;;
    *)
      printf '@@%s:err\n%s\n' "$name" "$err" ;;
  esac
}

dump CONTAINERS container docker ps -aq --no-trunc
dump IMAGES image docker images -aq --no-trunc
dump VOLUMES volume docker volume ls -q
dump NETWORKS network docker network ls -q --no-trunc
"#;

fn parse_snapshot_sections(stdout: &str) -> Vec<(String, String, String)> {
    let mut sections: Vec<(String, String, String)> = Vec::new();
    let mut current: Option<(String, String, String)> = None;
    for line in stdout.lines() {
        if let Some(rest) = line.strip_prefix("@@") {
            if let Some(section) = current.take() {
                sections.push(section);
            }
            let (name, status) = rest.split_once(':').unwrap_or((rest, "ok"));
            current = Some((name.to_string(), status.to_string(), String::new()));
        } else if let Some(section) = current.as_mut() {
            section.2.push_str(line);
            section.2.push('\n');
        }
    }
    if let Some(section) = current.take() {
        sections.push(section);
    }
    sections
}

fn snapshot_section<'a>(
    sections: &'a [(String, String, String)],
    name: &str,
) -> Option<&'a (String, String, String)> {
    sections
        .iter()
        .find(|(section_name, _, _)| section_name == name)
}

/// Body of a successful snapshot section; a missing section (truncated
/// output) or an `err` status becomes a classified error.
fn snapshot_body<'a>(
    distro: &str,
    sections: &'a [(String, String, String)],
    name: &str,
) -> Result<&'a str, DockerError> {
    let Some((_, status, body)) = snapshot_section(sections, name) else {
        return Err(DockerError::new(
            DockerErrorKind::CommandFailed,
            format!(
                "no {} section in the Docker snapshot from '{}'",
                name.to_lowercase(),
                distro
            ),
        ));
    };
    if status != "ok" {
        return Err(classify_failure(distro, body, ""));
    }
    Ok(body)
}

fn section_label(name: &str) -> &'static str {
    match name {
        "CONTAINERS" => "containers",
        "IMAGES" => "images",
        "VOLUMES" => "volumes",
        "NETWORKS" => "networks",
        _ => "resources",
    }
}

/// Name the list an error came from: several lists can fail in one snapshot and
/// the UI shows the errors as text, so each message has to say what is missing.
fn section_error(distro: &str, name: &str, error: DockerError) -> DockerError {
    DockerError::new(
        error.kind,
        format!(
            "could not read {} in '{}': {}",
            section_label(name),
            distro,
            error.message
        ),
    )
}

/// Read one resource list out of the snapshot. A section that failed (or never
/// got written) is recorded in `errors` and yields an empty list, so the other
/// lists and the engine state of the same invocation stay usable.
fn section_values(
    distro: &str,
    sections: &[(String, String, String)],
    name: &str,
    read: impl FnOnce(&str) -> Result<Vec<Value>, DockerError>,
    errors: &mut Vec<DockerError>,
) -> Vec<Value> {
    let body = match snapshot_body(distro, sections, name) {
        Ok(body) => body,
        Err(error) => {
            errors.push(section_error(distro, name, error));
            return Vec::new();
        }
    };
    match read(body) {
        Ok(values) => values,
        Err(error) => {
            errors.push(section_error(distro, name, error));
            Vec::new()
        }
    }
}

fn parse_json_array(body: &str, what: &str) -> Result<Vec<Value>, DockerError> {
    let value: Value = serde_json::from_str(body.trim()).map_err(|e| {
        DockerError::new(
            DockerErrorKind::Parse,
            format!("failed to parse docker {} output: {}", what, e),
        )
    })?;
    value.as_array().cloned().ok_or_else(|| {
        DockerError::new(
            DockerErrorKind::Parse,
            format!("docker {} output was not a JSON array", what),
        )
    })
}

/// `GET /volumes` wraps its list: `{"Volumes": [...] | null, "Warnings": ...}`.
fn parse_volume_list(body: &str) -> Result<Vec<Value>, DockerError> {
    let value: Value = serde_json::from_str(body.trim()).map_err(|e| {
        DockerError::new(
            DockerErrorKind::Parse,
            format!("failed to parse docker volumes output: {}", e),
        )
    })?;
    match value.get("Volumes") {
        Some(Value::Array(items)) => Ok(items.clone()),
        Some(Value::Null) => Ok(Vec::new()),
        _ => Err(DockerError::new(
            DockerErrorKind::Parse,
            "docker volumes response has no 'Volumes' field",
        )),
    }
}

/// Build network-attachment lists from `/containers/json`'s
/// `NetworkSettings.Networks`, so the Networks tab never depends on whether
/// the `/networks` list fills in its own `Containers` map (some engines
/// return it empty in the list response).
fn network_attachments(containers: &[Value]) -> HashMap<String, Vec<DockerNetworkContainer>> {
    let mut map: HashMap<String, Vec<DockerNetworkContainer>> = HashMap::new();
    for container in containers {
        // Network endpoints only exist while the container holds them; a
        // stopped container in the `all=1` list would over-report
        // attachments compared to `docker network inspect`.
        let running = matches!(
            str_at(container, "/State").as_deref(),
            Some("running") | Some("paused")
        );
        if !running {
            continue;
        }
        let Some(networks) = container
            .pointer("/NetworkSettings/Networks")
            .and_then(Value::as_object)
        else {
            continue;
        };
        let id = str_at(container, "/Id").unwrap_or_default();
        let name = str_at(container, "/Names/0")
            .unwrap_or_default()
            .trim_start_matches('/')
            .to_string();
        for (net_name, endpoint) in networks {
            let entry = DockerNetworkContainer {
                id: id.clone(),
                name: name.clone(),
                ipv4: str_at(endpoint, "/IPAddress").unwrap_or_default(),
                ipv6: str_at(endpoint, "/GlobalIPv6Address").unwrap_or_default(),
            };
            let keys = [str_at(endpoint, "/NetworkID"), Some(net_name.clone())];
            for key in keys.into_iter().flatten() {
                map.entry(key).or_default().push(entry.clone());
            }
        }
    }
    map
}

fn snapshot_http_resources(
    distro: &str,
    sections: &[(String, String, String)],
    errors: &mut Vec<DockerError>,
) -> (
    Vec<DockerContainer>,
    Vec<DockerImage>,
    Vec<DockerVolume>,
    Vec<DockerNetwork>,
) {
    let containers = section_values(distro, sections, "CONTAINERS", |body| {
        parse_json_array(body, "containers")
    }, errors);
    let images = section_values(distro, sections, "IMAGES", |body| {
        parse_json_array(body, "images")
    }, errors);
    let volumes = section_values(distro, sections, "VOLUMES", parse_volume_list, errors);
    let networks = section_values(distro, sections, "NETWORKS", |body| {
        parse_json_array(body, "networks")
    }, errors);

    let containers = dedupe_values(containers, "/Id");
    let attachments = network_attachments(&containers);
    let networks = dedupe_values(networks, "/Id")
        .into_iter()
        .map(|value| {
            let mut network = parse_network(value);
            if let Some(derived) = attachments
                .get(&network.id)
                .or_else(|| attachments.get(&network.name))
            {
                network.containers = derived.clone();
            }
            network
        })
        .collect();

    (
        containers.iter().map(parse_container_http).collect(),
        dedupe_values(images, "/Id")
            .iter()
            .map(parse_image_http)
            .collect(),
        dedupe_values(volumes, "/Name")
            .into_iter()
            .map(parse_volume)
            .collect(),
        networks,
    )
}

fn snapshot_cli_resources(
    distro: &str,
    sections: &[(String, String, String)],
    errors: &mut Vec<DockerError>,
) -> (
    Vec<DockerContainer>,
    Vec<DockerImage>,
    Vec<DockerVolume>,
    Vec<DockerNetwork>,
) {
    let containers = section_values(distro, sections, "CONTAINERS", |body| {
        parse_inspect_array(body, "container")
    }, errors);
    let images = section_values(distro, sections, "IMAGES", |body| {
        parse_inspect_array(body, "image")
    }, errors);
    let volumes = section_values(distro, sections, "VOLUMES", |body| {
        parse_inspect_array(body, "volume")
    }, errors);
    let networks = section_values(distro, sections, "NETWORKS", |body| {
        parse_inspect_array(body, "network")
    }, errors);

    (
        dedupe_values(containers, "/Id")
            .into_iter()
            .map(parse_container)
            .collect(),
        dedupe_values(images, "/Id")
            .into_iter()
            .map(parse_image)
            .collect(),
        dedupe_values(volumes, "/Name")
            .into_iter()
            .map(parse_volume)
            .collect(),
        dedupe_values(networks, "/Id")
            .into_iter()
            .map(parse_network)
            .collect(),
    )
}

/// `docker images -aq` (and similar list commands) repeat an ID per tag, so
/// the inspect output can contain the same object several times; keep the
/// first copy.
fn dedupe_values(values: Vec<Value>, pointer: &str) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut result = Vec::with_capacity(values.len());
    for value in values {
        match str_at(&value, pointer) {
            Some(key) => {
                if seen.insert(key) {
                    result.push(value);
                }
            }
            None => result.push(value),
        }
    }
    result
}

fn parse_snapshot(distro: &str, stdout: &str) -> Result<DockerSnapshot, DockerError> {
    let sections = parse_snapshot_sections(stdout);
    let engine = match snapshot_section(&sections, "ENGINE") {
        Some((_, status, body)) if status == "ok" => {
            // A successful exit with non-JSON output means the response was
            // corrupted (e.g. a warning line mixed into stdout): report it
            // instead of claiming the engine is available with no version.
            match serde_json::from_str::<Value>(body.trim()) {
                Ok(value) => DockerEngine {
                    distro: distro.to_string(),
                    available: true,
                    server_version: str_at(&value, "/ServerVersion"),
                    error: None,
                },
                Err(error) => DockerEngine {
                    distro: distro.to_string(),
                    available: false,
                    server_version: None,
                    error: Some(DockerError::new(
                        DockerErrorKind::Parse,
                        format!(
                            "failed to parse docker info output from '{}': {}",
                            distro, error
                        ),
                    )),
                },
            }
        }
        Some((_, _, body)) => DockerEngine {
            distro: distro.to_string(),
            available: false,
            server_version: None,
            error: Some(classify_failure(distro, body, "")),
        },
        None => DockerEngine {
            distro: distro.to_string(),
            available: false,
            server_version: None,
            error: Some(DockerError::new(
                DockerErrorKind::CommandFailed,
                format!("no Docker engine response from '{}'", distro),
            )),
        },
    };

    if !engine.available {
        return Ok(DockerSnapshot {
            engine,
            containers: Vec::new(),
            images: Vec::new(),
            volumes: Vec::new(),
            networks: Vec::new(),
            errors: Vec::new(),
        });
    }

    let http = snapshot_section(&sections, "FORMAT")
        .map(|(_, status, _)| status == "http")
        .unwrap_or(false);
    let mut errors = Vec::new();
    let (containers, images, volumes, networks) = if http {
        snapshot_http_resources(distro, &sections, &mut errors)
    } else {
        snapshot_cli_resources(distro, &sections, &mut errors)
    };

    Ok(DockerSnapshot {
        engine,
        containers,
        images,
        volumes,
        networks,
        errors,
    })
}

fn load_snapshot(distro: &str) -> Result<DockerSnapshot, DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    let output = wsl_executor()
        // `--exec` keeps the script as one argv element; `wsl -- sh -c ...`
        // would run it through the distro's default shell first.
        .exec_program(distro, None, "sh", &["-c", SNAPSHOT_SCRIPT])
        .map_err(|error| map_wsl_error(distro, error))?;

    if output.stdout.trim().is_empty() {
        let error = if output.success {
            DockerError::new(
                DockerErrorKind::CommandFailed,
                format!("no Docker output from '{}'", distro),
            )
        } else {
            classify_failure(distro, &output.stderr, &output.stdout)
        };
        return Ok(DockerSnapshot {
            engine: DockerEngine {
                distro: distro.to_string(),
                available: false,
                server_version: None,
                error: Some(error),
            },
            containers: Vec::new(),
            images: Vec::new(),
            volumes: Vec::new(),
            networks: Vec::new(),
            errors: Vec::new(),
        });
    }

    parse_snapshot(distro, &output.stdout)
}

// ==================== Live stats stream ====================

/// One long-lived `docker stats` process per distro: Docker pushes a sample
/// about once per second, so there is no sampling CLI to restart and no
/// second of startup latency per refresh.
struct StatsStream {
    /// Frontend-provided session id of the start request that owns this
    /// process; stop requests name the session they cancel.
    session: u64,
    /// Rust-side unique id per spawn. The reader thread keys its cleanup on
    /// this (not the frontend session), so a session id reused after a
    /// webview reload can never make a stale reader reap a healthy stream.
    generation: u64,
    child: std::process::Child,
}

/// Message pushed through the stats channel: a sample or, when the stream
/// died before producing any, a single classified error.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "type", content = "data")]
pub enum StatsEvent {
    Stats(DockerContainerStats),
    Error(DockerError),
}

#[derive(Default)]
struct StatsHub {
    streams: HashMap<String, StatsStream>,
    /// Sessions with a start that has entered `docker_stats_start` but has not
    /// registered or failed yet. A stop only records a cancellation while its
    /// session is pending here, so stops for dead or already-registered
    /// streams leave nothing behind that could suppress a reused id later.
    pending: HashMap<String, HashSet<u64>>,
    /// Sessions whose stop raced a pending start; the late start consumes its
    /// exact entry at registration and discards itself. Entries are also
    /// removed when their start fails before registering, so this map cannot
    /// accumulate stale ids.
    cancelled: HashMap<String, HashSet<u64>>,
    /// Bumped by `stop_all_stats_streams` (Docker window / app exit); a start
    /// that captured an older value belongs to a closed window and never
    /// registers.
    epoch: u64,
}

static STATS_HUB: LazyLock<Mutex<StatsHub>> = LazyLock::new(|| Mutex::new(StatsHub::default()));
static STATS_GENERATION: AtomicU64 = AtomicU64::new(0);

fn lock_hub() -> std::sync::MutexGuard<'static, StatsHub> {
    STATS_HUB.lock().unwrap_or_else(|e| e.into_inner())
}

/// Removes the pending marker (and any cancellation recorded while this start
/// was in flight) on every exit path of `docker_stats_start`, so a failed or
/// discarded spawn can never leak a cancellation that suppresses a future
/// stream reusing the session id.
struct StartGuard {
    distro: String,
    session: u64,
    /// Cleared once the stream is registered; until then the guard owns the
    /// child and kills it on drop.
    registered: bool,
    child: Option<std::process::Child>,
}

impl StartGuard {
    /// Marks the start as pending *before* any slow work so a stop that races
    /// the spawn can record a cancellation for it.
    fn begin(distro: String, session: u64) -> Self {
        lock_hub()
            .pending
            .entry(distro.clone())
            .or_default()
            .insert(session);
        Self {
            distro,
            session,
            registered: false,
            child: None,
        }
    }

    /// Registration under one lock: reject a cancelled or stale-epoch start,
    /// refuse to supersede a newer session, and take ownership of the child on
    /// success. Returns `Some(replaced)` when this start became the current
    /// stream, `None` when it must discard itself (the guard kills the child).
    fn register(&mut self, generation: u64, epoch: u64) -> Option<Option<StatsStream>> {
        let mut hub = lock_hub();
        let stale_window = hub.epoch != epoch;
        let was_cancelled = hub
            .cancelled
            .get_mut(&self.distro)
            .is_some_and(|sessions| sessions.remove(&self.session));
        if stale_window || was_cancelled {
            return None;
        }
        if let Some(existing) = hub.streams.get(&self.distro) {
            // A newer frontend session already owns the distro: this spawn is
            // the stale racer and must not replace it.
            if existing.session > self.session {
                return None;
            }
        }
        let child = self.child.take()?;
        let replaced = hub.streams.insert(
            self.distro.clone(),
            StatsStream {
                session: self.session,
                generation,
                child,
            },
        );
        self.registered = true;
        Some(replaced)
    }
}

impl Drop for StartGuard {
    fn drop(&mut self) {
        let mut hub = lock_hub();
        if let Some(sessions) = hub.pending.get_mut(&self.distro) {
            sessions.remove(&self.session);
        }
        if !self.registered {
            // The start never became the current stream: also forget any
            // cancellation recorded for it.
            if let Some(sessions) = hub.cancelled.get_mut(&self.distro) {
                sessions.remove(&self.session);
            }
            if let Some(child) = self.child.take() {
                drop(hub);
                kill_child(child);
            }
        }
    }
}

fn kill_child(mut child: std::process::Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// Stop the stream owned by `session`. A stop for an older session leaves the
/// newer stream alone; a stop that arrives while its start is still spawning
/// records the cancellation (only then, so nothing stale accumulates) and the
/// late start discards itself.
fn stop_stats_stream(distro: &str, session: u64) {
    let stream = {
        let mut hub = lock_hub();
        let current = hub.streams.get(distro).map(|stream| stream.session);
        if current == Some(session) {
            hub.streams.remove(distro)
        } else {
            if hub
                .pending
                .get(distro)
                .is_some_and(|sessions| sessions.contains(&session))
            {
                hub.cancelled
                    .entry(distro.to_string())
                    .or_default()
                    .insert(session);
            }
            None
        }
    };
    if let Some(stream) = stream {
        kill_child(stream.child);
    }
}

/// Kill every stream (app exit or Docker window close) and reject starts that
/// were still spawning when the window went away.
pub fn stop_all_stats_streams() {
    let streams = {
        let mut hub = lock_hub();
        hub.epoch = hub.epoch.wrapping_add(1);
        hub.cancelled.clear();
        hub.pending.clear();
        std::mem::take(&mut hub.streams)
    };
    for (_, stream) in streams {
        kill_child(stream.child);
    }
}

// ==================== Tauri commands ====================

#[tauri::command]
pub async fn docker_container_action(
    distro: String,
    id: String,
    action: String,
) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    validate_ref(&id, "container")?;
    let action = ContainerAction::parse(&action).ok_or_else(|| {
        DockerError::new(
            DockerErrorKind::InvalidArgument,
            format!("unknown container action: {}", action),
        )
    })?;
    tokio::task::spawn_blocking(move || container_action(&distro, &id, action))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_container_logs(
    distro: String,
    id: String,
    tail: Option<usize>,
) -> Result<DockerLogs, DockerError> {
    validate_distro(&distro)?;
    validate_ref(&id, "container")?;
    tokio::task::spawn_blocking(move || container_logs(&distro, &id, tail))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

/// Create a container from the form. Answers with the new container id.
#[tauri::command]
pub async fn docker_container_create(
    distro: String,
    spec: ContainerCreateSpec,
) -> Result<String, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || create_container(&distro, &spec))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

/// Validate a form and render the command it stands for, without touching a
/// daemon. The create dialog shows this so the user sees the same argument
/// vector the app will execute.
#[tauri::command]
pub fn docker_container_preview(spec: ContainerCreateSpec) -> Result<String, DockerError> {
    Ok(preview_command(&build_create_args(&spec)?))
}

#[tauri::command]
pub async fn docker_remove_image(
    distro: String,
    id: String,
    force: bool,
) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    validate_image_ref(&id)?;
    tokio::task::spawn_blocking(move || remove_image(&distro, &id, force))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_prune_images(distro: String) -> Result<String, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || prune_images(&distro))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_remove_volume(distro: String, name: String) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    validate_ref(&name, "volume")?;
    tokio::task::spawn_blocking(move || remove_volume(&distro, &name))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_prune_volumes(distro: String) -> Result<String, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || prune_volumes(&distro))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_remove_network(distro: String, id: String) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    validate_ref(&id, "network")?;
    tokio::task::spawn_blocking(move || remove_network(&distro, &id))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

// ==================== Docker window ====================

/// Open the Docker UI in its own window (or focus it and switch the distro).
#[tauri::command]
pub async fn open_docker_window(app: AppHandle, distro: String) -> Result<(), DockerError> {
    validate_distro(&distro)?;

    if let Some(window) = app.get_webview_window("docker") {
        focus_existing_docker_window(&window, &distro);
        return Ok(());
    }

    *DOCKER_WINDOW_TARGET
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(distro.clone());

    match WebviewWindowBuilder::new(&app, "docker", WebviewUrl::App("index.html".into()))
        .title("Docker — WSL UI")
        .inner_size(1280.0, 840.0)
        .min_inner_size(960.0, 600.0)
        .center()
        .build()
    {
        Ok(_) => Ok(()),
        Err(build_error) => {
            // Two clicks can race creating the same label; if the other call
            // won, just treat this one as focusing the existing window.
            if let Some(window) = app.get_webview_window("docker") {
                focus_existing_docker_window(&window, &distro);
                Ok(())
            } else {
                Err(DockerError::new(
                    DockerErrorKind::Wsl,
                    format!("failed to open the Docker window: {}", build_error),
                ))
            }
        }
    }
}

fn focus_existing_docker_window(window: &tauri::WebviewWindow, distro: &str) {
    *DOCKER_WINDOW_TARGET
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(distro.to_string());
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    // Always emit: the window compares the target with the distro it is
    // currently showing, so the same distro only raises the window while a
    // different one (or one changed in-window) switches over.
    let _ = window.emit("docker-select-distro", distro);
}

/// Initial distro for a freshly created Docker window.
#[tauri::command]
pub fn docker_window_target() -> Option<String> {
    DOCKER_WINDOW_TARGET
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
}

/// Forget the requested distro when the Docker window closes, so a later
/// re-open always starts from the card the user actually clicked.
pub fn clear_docker_window_target() {
    *DOCKER_WINDOW_TARGET
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = None;
}

#[tauri::command]
pub async fn docker_snapshot(distro: String) -> Result<DockerSnapshot, DockerError> {
    tokio::task::spawn_blocking(move || load_snapshot(&distro))
        .await
        .map_err(|error| DockerError::new(DockerErrorKind::CommandFailed, error.to_string()))?
}

#[tauri::command]
pub async fn docker_stats_start(
    distro: String,
    session: u64,
    on_event: tauri::ipc::Channel<StatsEvent>,
) -> Result<(), DockerError> {
    tokio::task::spawn_blocking(move || -> Result<(), DockerError> {
        validate_distro(&distro)?;
        if session == 0 {
            return Err(DockerError::new(
                DockerErrorKind::InvalidArgument,
                "stats session id must be positive",
            ));
        }
        ensure_distro_running(&distro)?;

        // Mark the start pending before any slow work; the guard owns the
        // child from spawn on and kills it if registration never happens.
        let mut guard = StartGuard::begin(distro.clone(), session);
        // Capture the window epoch before the slow spawn so a shutdown that
        // happens while we spawn makes the registration below discard itself.
        let epoch = lock_hub().epoch;

        let wsl_path = crate::settings::get_executable_paths().wsl;
        let mut command = crate::utils::wsl_command(&wsl_path);
        command
            .arg("-d")
            .arg(&distro)
            .arg("--exec")
            .arg("docker")
            .args(["stats", "--no-trunc", "--format", "{{json .}}"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command.spawn().map_err(|error| {
            DockerError::new(
                DockerErrorKind::Wsl,
                format!("failed to start docker stats in '{}': {}", distro, error),
            )
        })?;
        let stdout = child.stdout.take();
        // Collect stderr so a stream that dies before its first sample can
        // report why instead of silently yielding no numbers.
        let stderr = child.stderr.take();
        guard.child = Some(child);
        let Some(stdout) = stdout else {
            return Err(DockerError::new(
                DockerErrorKind::Wsl,
                format!("docker stats in '{}' has no output pipe", distro),
            ));
        };
        let stderr_text = Arc::new(Mutex::new(String::new()));
        let stderr_join = stderr.map(|stderr| {
            let sink = Arc::clone(&stderr_text);
            std::thread::spawn(move || {
                let mut text = String::new();
                let _ = std::io::BufReader::new(stderr).read_to_string(&mut text);
                *sink.lock().unwrap_or_else(|e| e.into_inner()) = text;
            })
        });

        let generation = STATS_GENERATION.fetch_add(1, Ordering::Relaxed) + 1;
        // Register only if this start still owns the window, its exact session
        // was not cancelled by a racing stop, and no newer session already
        // holds the distro. Discarded starts kill their child via the guard.
        match guard.register(generation, epoch) {
            Some(replaced) => {
                if let Some(old) = replaced {
                    kill_child(old.child);
                }
            }
            None => return Ok(()),
        }

        let stream_distro = distro.clone();
        std::thread::spawn(move || {
            let mut saw_sample = false;
            let mut send_failed = false;
            for line in std::io::BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let Some(stats) = parse_stats_line(&line) else {
                    continue;
                };
                saw_sample = true;
                if on_event.send(StatsEvent::Stats(stats)).is_err() {
                    send_failed = true;
                    break;
                }
            }
            // Reap *our* stream, identified by the spawn generation so a
            // reused session id cannot make this reader kill a newer stream.
            // The channel may have closed while the process is still alive,
            // so kill it before waiting instead of blocking on an endless
            // stream.
            let leftover = {
                let mut hub = STATS_HUB.lock().unwrap_or_else(|e| e.into_inner());
                if hub
                    .streams
                    .get(&stream_distro)
                    .map(|stream| stream.generation)
                    == Some(generation)
                {
                    hub.streams.remove(&stream_distro)
                } else {
                    None
                }
            };
            let owned_reap = leftover.is_some();
            if let Some(stream) = leftover {
                kill_child(stream.child);
            }
            // Our stream ended on its own before any sample: surface the
            // reason (the UI keeps showing the last known state until the
            // next snapshot disagrees).
            if owned_reap && !saw_sample && !send_failed {
                if let Some(handle) = stderr_join {
                    let _ = handle.join();
                }
                let message = stderr_text
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .trim()
                    .to_string();
                // `docker stats` exits quietly once nothing is running left,
                // which is a healthy idle engine, not a failure: every real
                // problem (daemon down, socket denied, CLI missing) writes to
                // stderr. Staying silent here keeps the last snapshot's truth.
                if !message.is_empty() {
                    let _ = on_event.send(StatsEvent::Error(classify_failure(
                        &stream_distro, &message, "",
                    )));
                }
            }
        });

        Ok(())
    })
    .await
    .map_err(|error| DockerError::new(DockerErrorKind::CommandFailed, error.to_string()))?
}

#[tauri::command]
pub fn docker_stats_stop(distro: String, session: u64) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    stop_stats_stream(&distro, session);
    Ok(())
}

// ==================== Tests ====================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_ref_rejects_option_like_and_whitespace_values() {
        assert!(validate_ref("--rm", "container").is_err());
        assert!(validate_ref("abc def", "container").is_err());
        assert!(validate_ref("", "container").is_err());
        assert!(validate_ref(&"a".repeat(257), "container").is_err());
        assert!(validate_ref("f3a2b1c0d9e8", "container").is_ok());
        assert!(validate_ref("my_volume-1.data", "volume").is_ok());
    }

    #[test]
    fn classify_failure_maps_common_failures() {
        let not_installed = classify_failure("Ubuntu", "docker: No such file or directory", "");
        assert_eq!(not_installed.kind, DockerErrorKind::NotInstalled);

        let daemon = classify_failure(
            "Ubuntu",
            "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
            "",
        );
        assert_eq!(daemon.kind, DockerErrorKind::DaemonUnavailable);

        let permission = classify_failure(
            "Ubuntu",
            "permission denied while trying to connect to the Docker daemon socket",
            "",
        );
        assert_eq!(permission.kind, DockerErrorKind::PermissionDenied);

        let generic = classify_failure("Ubuntu", "some other failure", "");
        assert_eq!(generic.kind, DockerErrorKind::CommandFailed);
        assert_eq!(generic.message, "some other failure");
    }

    #[test]
    fn parses_container_inspect_with_ports_and_compose_labels() {
        let inspect = r#"[
            {
                "Id": "abc123",
                "Name": "/web",
                "Image": "sha256:img",
                "Config": {
                    "Image": "nginx:latest",
                    "Cmd": ["nginx", "-g", "daemon off;"],
                    "Labels": {
                        "com.docker.compose.project": "site",
                        "com.docker.compose.service": "web"
                    }
                },
                "Created": "2026-01-01T00:00:00Z",
                "State": {"Status": "running", "Running": true, "StartedAt": "2026-01-01T00:00:01Z", "FinishedAt": "0001-01-01T00:00:00Z"},
                "HostConfig": {"RestartPolicy": {"Name": "unless-stopped"}},
                "NetworkSettings": {"Ports": {"80/tcp": [{"HostIp": "0.0.0.0", "HostPort": "8080"}], "443/tcp": null}}
            }
        ]"#;
        let values = parse_inspect_array(inspect, "container").unwrap();
        assert_eq!(values.len(), 1);
        let container = parse_container(values[0].clone());

        assert_eq!(container.id, "abc123");
        assert_eq!(container.name, "web");
        assert_eq!(container.image, "nginx:latest");
        assert!(container.running);
        assert_eq!(container.health, None);
        assert_eq!(container.compose_project.as_deref(), Some("site"));
        assert_eq!(container.compose_service.as_deref(), Some("web"));
        assert_eq!(container.ports.len(), 2);
        let published = container
            .ports
            .iter()
            .find(|p| p.container_port == "80/tcp")
            .unwrap();
        assert_eq!(published.host_port.as_deref(), Some("8080"));
        let exposed = container
            .ports
            .iter()
            .find(|p| p.container_port == "443/tcp")
            .unwrap();
        assert_eq!(exposed.host_port, None);
    }

    #[test]
    fn parses_network_inspect_with_attached_containers() {
        let inspect = r#"[
            {
                "Id": "net1",
                "Name": "bridge",
                "Driver": "bridge",
                "Scope": "local",
                "Internal": false,
                "Containers": {
                    "abc123": {"Name": "web", "IPv4Address": "172.17.0.2/16", "IPv6Address": ""}
                }
            }
        ]"#;
        let values = parse_inspect_array(inspect, "network").unwrap();
        let network = parse_network(values[0].clone());
        assert_eq!(network.name, "bridge");
        assert_eq!(network.containers.len(), 1);
        assert_eq!(network.containers[0].id, "abc123");
        assert_eq!(network.containers[0].ipv4, "172.17.0.2/16");
    }

    #[test]
    fn rejects_non_array_inspect_output() {
        let error = parse_inspect_array("{}", "container").unwrap_err();
        assert_eq!(error.kind, DockerErrorKind::Parse);
    }

    #[test]
    fn container_action_parses_known_actions() {
        assert_eq!(
            ContainerAction::parse("start"),
            Some(ContainerAction::Start)
        );
        assert_eq!(
            ContainerAction::parse("remove"),
            Some(ContainerAction::Remove)
        );
        assert_eq!(
            ContainerAction::parse("unpause"),
            Some(ContainerAction::Unpause)
        );
        assert_eq!(ContainerAction::parse("boom"), None);
    }

    #[test]
    fn image_ref_accepts_ids_tags_and_registry_paths() {
        assert!(validate_image_ref("sha256:6f3a1c2b9d8e").is_ok());
        assert!(validate_image_ref("nginx:latest").is_ok());
        assert!(validate_image_ref("ghcr.io/org/app:1.0").is_ok());
        assert!(validate_image_ref("repo@sha256:0123456789abcdef").is_ok());
        assert!(validate_image_ref("--force").is_err());
        assert!(validate_image_ref("image name").is_err());
        assert!(validate_image_ref("").is_err());
        assert!(validate_image_ref("nginx;reboot").is_err());
        assert!(validate_image_ref("$(id)").is_err());
        assert!(validate_image_ref("nginx`id`").is_err());
    }

    #[test]
    fn truncate_stream_caps_output_on_a_char_boundary() {
        let short = String::from("ok");
        assert_eq!(truncate_stream(short), "ok");

        let mut long = String::from("OLDEST\n");
        long.push_str(&"a".repeat(MAX_LOG_BYTES));
        long.push_str("\nNEWEST");
        let truncated = truncate_stream(long);
        assert!(truncated.starts_with("… (earlier output truncated) …\n"));
        assert!(truncated.ends_with("\nNEWEST"));
        assert!(truncated.len() <= MAX_LOG_BYTES + 64);
    }

    #[test]
    fn docker_missing_signal_is_not_confused_with_lookup_failures() {
        let missing = classify_failure("Ubuntu", "docker: No such file or directory", "");
        assert_eq!(missing.kind, DockerErrorKind::NotInstalled);

        let lookup = classify_failure(
            "Ubuntu",
            "Error response from daemon: network foo not found",
            "",
        );
        assert_eq!(lookup.kind, DockerErrorKind::CommandFailed);

        let socket = classify_failure(
            "Ubuntu",
            "dial unix /var/run/docker.sock: connect: no such file or directory",
            "",
        );
        assert_eq!(socket.kind, DockerErrorKind::DaemonUnavailable);

        let socket_denied = classify_failure(
            "Ubuntu",
            "dial unix /var/run/docker.sock: connect: permission denied",
            "",
        );
        assert_eq!(socket_denied.kind, DockerErrorKind::PermissionDenied);
    }

    #[test]
    fn parses_docker_stats_line() {
        let line = r#"{"BlockIO":"110MB / 471kB","CPUPerc":"0.45%","Container":"abc123","ID":"abc123","MemPerc":"0.61%","MemUsage":"47.68MiB / 7.654GiB","Name":"web","NetIO":"84.7kB / 57.4kB","PIDs":"9"}"#;
        let stats = parse_stats_line(line).unwrap();
        assert_eq!(stats.id, "abc123");
        assert_eq!(stats.name, "web");
        assert!((stats.cpu_percent - 0.45).abs() < 1e-9);
        assert!((stats.memory_percent - 0.61).abs() < 1e-9);
        assert_eq!(
            stats.memory_used,
            (47.68_f64 * 1024.0 * 1024.0).round() as u64
        );
        assert_eq!(
            stats.memory_limit,
            (7.654_f64 * 1024.0 * 1024.0 * 1024.0).round() as u64
        );
    }

    #[test]
    fn parses_docker_sizes_in_binary_and_decimal_units() {
        assert_eq!(parse_docker_size("0B"), 0);
        assert_eq!(parse_docker_size("471kB"), 471_000);
        assert_eq!(
            parse_docker_size("47.68MiB"),
            (47.68_f64 * 1024.0 * 1024.0).round() as u64
        );
        assert_eq!(parse_docker_size("1GiB"), 1024 * 1024 * 1024);
    }

    #[test]
    fn memory_usage_splits_used_and_limit() {
        let (used, limit) = parse_memory_usage("224.4MiB / 7.654GiB");
        assert_eq!(used, (224.4_f64 * 1024.0 * 1024.0).round() as u64);
        assert_eq!(limit, (7.654_f64 * 1024.0 * 1024.0 * 1024.0).round() as u64);
    }

    #[test]
    fn stats_parser_ignores_terminal_control_sequences() {
        let line = concat!(
            "\u{1b}[J\u{1b}[H{\"ID\":\"abc123\",\"Name\":\"web\",\"CPUPerc\":\"1.50%\",",
            "\"MemUsage\":\"10MiB / 1GiB\",\"MemPerc\":\"0.98%\"}"
        );

        let stats = parse_stats_line(line).expect("stats line should parse");

        assert_eq!(stats.id, "abc123");
        assert_eq!(stats.name, "web");
        assert!((stats.cpu_percent - 1.5).abs() < f64::EPSILON);
        assert_eq!(stats.memory_used, 10 * 1024 * 1024);
        assert_eq!(stats.memory_limit, 1024 * 1024 * 1024);
    }

    #[test]
    fn parses_snapshot_sections_into_engine_and_lists() {
        let stdout = concat!(
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:ok\n[{\"Id\":\"abc123\",\"Name\":\"/web\",\"Image\":\"sha256:img\",",
            "\"Config\":{\"Image\":\"nginx:latest\",\"Cmd\":[\"nginx\"]},",
            "\"Created\":\"2026-01-01T00:00:00Z\",",
            "\"State\":{\"Status\":\"running\",\"Running\":true},",
            "\"HostConfig\":{\"RestartPolicy\":{\"Name\":\"no\"}}}]\n",
            "@@IMAGES:ok\n[{\"Id\":\"sha256:img\",\"RepoTags\":[\"nginx:latest\"],",
            "\"RepoDigests\":[],\"Created\":\"2026-01-01T00:00:00Z\",\"Size\":123,",
            "\"Architecture\":\"amd64\",\"Os\":\"linux\"}]\n",
            "@@VOLUMES:ok\n[{\"Name\":\"data\",\"Driver\":\"local\",",
            "\"Mountpoint\":\"/var/lib/docker/volumes/data\",\"Scope\":\"local\"}]\n",
            "@@NETWORKS:ok\n[{\"Id\":\"n1\",\"Name\":\"bridge\",\"Driver\":\"bridge\",",
            "\"Scope\":\"local\",\"Internal\":false,\"Containers\":{}}]\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("snapshot should parse");

        assert!(snapshot.engine.available);
        assert_eq!(snapshot.engine.server_version.as_deref(), Some("29.10.2"));
        assert_eq!(snapshot.containers.len(), 1);
        assert_eq!(snapshot.containers[0].name, "web");
        assert_eq!(snapshot.images.len(), 1);
        assert_eq!(snapshot.volumes.len(), 1);
        assert_eq!(snapshot.volumes[0].name, "data");
        assert_eq!(snapshot.networks.len(), 1);
    }

    #[test]
    fn snapshot_engine_failure_reports_unavailable_without_resources() {
        let stdout = concat!(
            "@@ENGINE:err\n",
            "Cannot connect to the Docker daemon at unix:///var/run/docker.sock\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("engine failure is a snapshot");

        assert!(!snapshot.engine.available);
        assert_eq!(
            snapshot.engine.error.as_ref().map(|error| error.kind),
            Some(DockerErrorKind::DaemonUnavailable)
        );
        assert!(snapshot.containers.is_empty());
        assert!(snapshot.images.is_empty());
        assert!(snapshot.volumes.is_empty());
        assert!(snapshot.networks.is_empty());
    }

    #[test]
    fn snapshot_reports_failed_resource_sections_instead_of_empty_lists() {
        let stdout = concat!(
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:err\n",
            "Cannot connect to the Docker daemon at unix:///var/run/docker.sock\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("section failure is still a snapshot");

        assert!(snapshot.engine.available);
        // The failed list is reported, not shown as an empty (truthful-looking)
        // list, and the lists the script never reached are reported too.
        assert!(snapshot.containers.is_empty());
        assert_eq!(snapshot.errors.len(), 4);
        assert_eq!(snapshot.errors[0].kind, DockerErrorKind::DaemonUnavailable);
        assert!(snapshot.errors[0].message.contains("containers"));
    }

    #[test]
    fn one_failing_list_does_not_discard_the_other_three() {
        let stdout = concat!(
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:ok\n[{\"Id\":\"c1\",\"Name\":\"/web\",\"State\":\"running\"}]\n",
            "@@IMAGES:err\nError response from daemon: plugin volume-path failed\n",
            "@@VOLUMES:ok\n[]\n",
            "@@NETWORKS:ok\n[]\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("snapshot should stay usable");

        assert_eq!(snapshot.containers.len(), 1);
        assert_eq!(snapshot.containers[0].name, "web");
        assert!(snapshot.images.is_empty());
        assert_eq!(snapshot.errors.len(), 1);
        assert!(snapshot.errors[0].message.contains("images"));
    }

    #[test]
    fn snapshot_rejects_malformed_inspect_output() {
        let stdout = concat!(
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:ok\nnot json\n",
            "@@IMAGES:ok\n[]\n",
            "@@VOLUMES:ok\n[]\n",
            "@@NETWORKS:ok\n[]\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("bad JSON must not read as empty");

        assert_eq!(snapshot.errors.len(), 1);
        assert_eq!(snapshot.errors[0].kind, DockerErrorKind::Parse);
    }

    #[test]
    fn snapshot_dedupes_repeated_ids_from_multi_tag_images() {
        let image = concat!(
            "[{\"Id\":\"sha256:img\",\"RepoTags\":[\"nginx:latest\",\"nginx:1\"],",
            "\"RepoDigests\":[],\"Created\":\"2026-01-01T00:00:00Z\",\"Size\":123,",
            "\"Architecture\":\"amd64\",\"Os\":\"linux\"},",
            "{\"Id\":\"sha256:img\",\"RepoTags\":[\"nginx:latest\",\"nginx:1\"],",
            "\"RepoDigests\":[],\"Created\":\"2026-01-01T00:00:00Z\",\"Size\":123,",
            "\"Architecture\":\"amd64\",\"Os\":\"linux\"}]"
        );
        let stdout = format!(
            "@@ENGINE:ok\n{{\"ServerVersion\":\"29.10.2\"}}\n\
             @@CONTAINERS:ok\n[]\n\
             @@IMAGES:ok\n{}\n\
             @@VOLUMES:ok\n[]\n\
             @@NETWORKS:ok\n[]\n",
            image
        );

        let snapshot = parse_snapshot("Ubuntu", &stdout).expect("snapshot should parse");

        assert_eq!(snapshot.images.len(), 1);
        assert_eq!(snapshot.images[0].repo_tags.len(), 2);
    }

    #[test]
    fn stats_parser_handles_osc_sequences_terminated_by_st() {
        let line = concat!(
            "\u{1b}]0;title\u{1b}\\{\"ID\":\"abc123\",\"Name\":\"web\",\"CPUPerc\":\"2.00%\",",
            "\"MemUsage\":\"10MiB / 1GiB\",\"MemPerc\":\"0.98%\"}"
        );

        let stats = parse_stats_line(line).expect("stats line should parse");

        assert_eq!(stats.id, "abc123");
        assert!((stats.cpu_percent - 2.0).abs() < f64::EPSILON);
    }

    #[test]
    fn snapshot_reports_malformed_engine_info_as_unavailable() {
        let stdout = concat!(
            "@@ENGINE:ok\n",
            "WARNING: something leaked into stdout\n",
            "{\"ServerVersion\":\"29.10.2\"}\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("engine failure is a snapshot");

        assert!(!snapshot.engine.available);
        assert_eq!(
            snapshot.engine.error.as_ref().map(|error| error.kind),
            Some(DockerErrorKind::Parse)
        );
    }

    #[test]
    fn snapshot_reports_missing_resource_sections() {
        let stdout = concat!(
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:ok\n[]\n",
            // A truncated snapshot has no IMAGES/VOLUMES/NETWORKS sections.
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("truncated snapshot still reports engine");

        // Truncation degrades each missing list on its own; the containers
        // section that did arrive is still shown.
        assert_eq!(snapshot.containers.len(), 0);
        assert_eq!(snapshot.errors.len(), 3);
        assert_eq!(snapshot.errors[0].kind, DockerErrorKind::CommandFailed);
        assert!(snapshot.errors[0].message.contains("images section"));
    }

    #[test]
    fn epoch_converts_to_rfc3339() {
        assert_eq!(epoch_to_iso(0), "1970-01-01T00:00:00Z");
        assert_eq!(epoch_to_iso(1_700_000_000), "2023-11-14T22:13:20Z");
        // Leap day.
        assert_eq!(epoch_to_iso(1_709_164_800), "2024-02-29T00:00:00Z");
    }

    #[test]
    fn parses_http_container_list_items() {
        let item: Value = serde_json::from_str(
            r#"{
                "Id": "abc123",
                "Names": ["/web"],
                "Image": "nginx:latest",
                "State": "running",
                "Status": "Up 3 hours (healthy)",
                "Labels": {
                    "com.docker.compose.project": "site",
                    "com.docker.compose.service": "web"
                },
                "Ports": [
                    {"IP": "0.0.0.0", "PrivatePort": 80, "PublicPort": 8080, "Type": "tcp"},
                    {"PrivatePort": 443, "Type": "tcp"}
                ]
            }"#,
        )
        .unwrap();

        let container = parse_container_http(&item);

        assert_eq!(container.id, "abc123");
        assert_eq!(container.name, "web");
        assert_eq!(container.image, "nginx:latest");
        assert_eq!(container.state, "running");
        assert!(container.running);
        assert_eq!(container.health.as_deref(), Some("healthy"));
        assert_eq!(container.compose_project.as_deref(), Some("site"));
        assert_eq!(container.compose_service.as_deref(), Some("web"));
        let published = container
            .ports
            .iter()
            .find(|p| p.container_port == "80/tcp")
            .unwrap();
        assert_eq!(published.host_ip.as_deref(), Some("0.0.0.0"));
        assert_eq!(published.host_port.as_deref(), Some("8080"));
        let exposed = container
            .ports
            .iter()
            .find(|p| p.container_port == "443/tcp")
            .unwrap();
        assert_eq!(exposed.host_port, None);
    }

    #[test]
    fn health_from_status_matches_docker_wording() {
        assert_eq!(
            health_from_status("Up 3 hours (healthy)").as_deref(),
            Some("healthy")
        );
        assert_eq!(
            health_from_status("Up 1 minute (unhealthy)").as_deref(),
            Some("unhealthy")
        );
        assert_eq!(
            health_from_status("Up 5 seconds (health: starting)").as_deref(),
            Some("starting")
        );
        assert_eq!(health_from_status("Up 3 hours"), None);
        assert_eq!(health_from_status("Exited (0) 2 minutes ago"), None);
    }

    #[test]
    fn parses_http_image_list_items() {
        let item: Value = serde_json::from_str(
            r#"{
                "Id": "sha256:img",
                "RepoTags": ["nginx:latest", "nginx:1"],
                "RepoDigests": ["nginx@sha256:abc"],
                "Created": 1700000000,
                "Size": 142000000
            }"#,
        )
        .unwrap();
        let image = parse_image_http(&item);
        assert_eq!(image.id, "sha256:img");
        assert_eq!(image.repo_tags.len(), 2);
        assert_eq!(image.created, "2023-11-14T22:13:20Z");
        assert_eq!(image.size, 142_000_000);

        let dangling: Value = serde_json::from_str(
            r#"{"Id":"sha256:d","RepoTags":null,"RepoDigests":[],"Created":0,"Size":1}"#,
        )
        .unwrap();
        assert!(parse_image_http(&dangling).repo_tags.is_empty());
    }

    #[test]
    fn parses_http_format_snapshot_sections() {
        let stdout = concat!(
            "@@FORMAT:http\n",
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:ok\n[{\"Id\":\"abc123\",\"Names\":[\"/web\"],\"Image\":\"nginx\",",
            "\"State\":\"running\",\"Status\":\"Up 1 hour (healthy)\",\"Labels\":{},\"Ports\":[]}]\n",
            "@@IMAGES:ok\n[{\"Id\":\"sha256:img\",\"RepoTags\":[\"nginx:latest\"],",
            "\"RepoDigests\":[],\"Created\":1700000000,\"Size\":123}]\n",
            "@@VOLUMES:ok\n{\"Volumes\":null,\"Warnings\":null}\n",
            "@@NETWORKS:ok\n[{\"Id\":\"n1\",\"Name\":\"bridge\",\"Driver\":\"bridge\",",
            "\"Scope\":\"local\",\"Internal\":false,\"Containers\":{}}]\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("http snapshot should parse");

        assert!(snapshot.engine.available);
        assert!(snapshot.errors.is_empty());
        assert_eq!(snapshot.containers.len(), 1);
        assert_eq!(snapshot.containers[0].name, "web");
        assert_eq!(snapshot.containers[0].health.as_deref(), Some("healthy"));
        assert_eq!(snapshot.images.len(), 1);
        assert_eq!(snapshot.images[0].created, "2023-11-14T22:13:20Z");
        assert!(snapshot.volumes.is_empty());
        assert_eq!(snapshot.networks.len(), 1);
    }

    #[test]
    fn http_snapshot_rejects_malformed_volume_response() {
        let stdout = concat!(
            "@@FORMAT:http\n",
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:ok\n[]\n",
            "@@IMAGES:ok\n[]\n",
            "@@VOLUMES:ok\n{\"Warnings\":null}\n",
            "@@NETWORKS:ok\n[]\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("malformed Volumes must not read as empty");

        assert_eq!(snapshot.errors.len(), 1);
        assert_eq!(snapshot.errors[0].kind, DockerErrorKind::Parse);
        assert!(snapshot.errors[0].message.contains("volumes"));
        // The lists that answered normally are untouched.
        assert_eq!(snapshot.networks.len(), 0);
    }

    #[test]
    fn http_snapshot_derives_network_attachments_from_containers() {
        let stdout = concat!(
            "@@FORMAT:http\n",
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:ok\n[{\"Id\":\"abc123\",\"Names\":[\"/web\"],\"Image\":\"nginx\",",
            "\"State\":\"running\",\"Status\":\"Up 1 hour\",\"Labels\":{},\"Ports\":[],",
            "\"NetworkSettings\":{\"Networks\":{\"bridge\":{\"NetworkID\":\"n1\",",
            "\"IPAddress\":\"172.17.0.2\",\"GlobalIPv6Address\":\"\"}}}},",
            "{\"Id\":\"gone456\",\"Names\":[\"/old\"],\"Image\":\"nginx\",",
            "\"State\":\"exited\",\"Status\":\"Exited (0) 2 hours ago\",\"Labels\":{},\"Ports\":[],",
            "\"NetworkSettings\":{\"Networks\":{\"bridge\":{\"NetworkID\":\"n1\",",
            "\"IPAddress\":\"\",\"GlobalIPv6Address\":\"\"}}}}]\n",
            "@@IMAGES:ok\n[]\n",
            "@@VOLUMES:ok\n{\"Volumes\":[]}\n",
            "@@NETWORKS:ok\n[{\"Id\":\"n1\",\"Name\":\"bridge\",\"Driver\":\"bridge\",",
            "\"Scope\":\"local\",\"Internal\":false,\"Containers\":{}}]\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("http snapshot should parse");

        let network = &snapshot.networks[0];
        // Only the running container counts; the exited one no longer holds
        // an endpoint (matching `docker network inspect`).
        assert_eq!(network.containers.len(), 1);
        assert_eq!(network.containers[0].name, "web");
        assert_eq!(network.containers[0].ipv4, "172.17.0.2");
    }

    #[test]
    fn paused_containers_report_running_on_both_paths() {
        let inspect: Value = serde_json::from_str(
            r#"{"Id":"p1","Name":"/frozen","Config":{"Image":"nginx"},
               "State":{"Status":"paused","Running":false,"Paused":true},
               "NetworkSettings":{"Ports":{}}}"#,
        )
        .unwrap();
        let list: Value = serde_json::from_str(
            r#"{"Id":"p1","Names":["/frozen"],"Image":"nginx","State":"paused",
               "Status":"Up (Paused)","Labels":{},"Ports":[]}"#,
        )
        .unwrap();

        let cli = parse_container(inspect);
        let http = parse_container_http(&list);

        // The two snapshot paths must agree; the raw inspect `Running` flag is
        // intentionally ignored in favour of the status string.
        assert_eq!(cli.state, "paused");
        assert_eq!(http.state, "paused");
        assert_eq!(cli.running, http.running);
        assert!(cli.running);
    }

    #[test]
    fn cancelled_session_never_outlives_its_start() {
        let distro = "guard-lifecycle-distro";
        // A stop for a session that is neither the live stream nor a pending
        // start records nothing, so a reused id cannot be permanently
        // suppressed by a stale cancellation.
        stop_stats_stream(distro, 12345);
        assert!(lock_hub()
            .cancelled
            .get(distro)
            .map_or(true, |s| s.is_empty()));

        // A stop that races a pending start records the cancellation, and the
        // unregistered start's guard then clears it on drop.
        let guard = StartGuard::begin(distro.to_string(), 60);
        assert!(lock_hub()
            .pending
            .get(distro)
            .is_some_and(|s| s.contains(&60)));
        stop_stats_stream(distro, 60);
        assert!(lock_hub()
            .cancelled
            .get(distro)
            .is_some_and(|s| s.contains(&60)));
        drop(guard);
        let hub = lock_hub();
        assert!(hub
            .pending
            .get(distro)
            .map_or(true, |s| s.is_empty()));
        assert!(hub
            .cancelled
            .get(distro)
            .map_or(true, |s| s.is_empty()));
    }

    #[test]
    fn stats_events_serialize_with_type_and_data() {
        let sample = StatsEvent::Stats(DockerContainerStats {
            id: "abc".to_string(),
            name: "web".to_string(),
            cpu_percent: 1.5,
            memory_used: 2,
            memory_limit: 3,
            memory_percent: 4.5,
        });
        let value = serde_json::to_value(&sample).unwrap();
        assert_eq!(value["type"], "stats");
        assert_eq!(value["data"]["cpuPercent"], 1.5);

        let failure = StatsEvent::Error(DockerError::new(
            DockerErrorKind::DaemonUnavailable,
            "daemon gone",
        ));
        let value = serde_json::to_value(&failure).unwrap();
        assert_eq!(value["type"], "error");
        assert_eq!(value["data"]["kind"], "daemonUnavailable");
        assert_eq!(value["data"]["message"], "daemon gone");
    }

    fn test_spec() -> ContainerCreateSpec {
        ContainerCreateSpec {
            image: "nginx:1.27".to_string(),
            name: "web".to_string(),
            restart: None,
            ports: Vec::new(),
            mounts: Vec::new(),
            env: Vec::new(),
            labels: Vec::new(),
            networks: Vec::new(),
            network_aliases: Vec::new(),
            command: Vec::new(),
            entrypoint: None,
            working_dir: None,
            user: None,
            hostname: None,
            memory: None,
            memory_reservation: None,
            cpus: None,
            cpuset: None,
            privileged: false,
            publish_all: false,
            pull_always: false,
        }
    }

    fn bind(source: &str, target: &str, kind: MountKind) -> MountSpec {
        MountSpec {
            source: Some(source.to_string()),
            target: target.to_string(),
            read_only: false,
            kind,
        }
    }

    fn port(container: u16, host: Option<u16>, ip: Option<&str>, proto: Option<&str>) -> PortSpec {
        PortSpec {
            container_port: container,
            host_port: host,
            host_ip: ip.map(str::to_string),
            protocol: proto.map(str::to_string),
        }
    }

    #[test]
    fn build_create_args_lays_out_the_documented_argv() {
        let mut spec = test_spec();
        spec.restart = Some("unless-stopped".to_string());
        spec.pull_always = true;
        spec.working_dir = Some("/srv/app".to_string());
        spec.user = Some("1000:1000".to_string());
        spec.hostname = Some("web01".to_string());
        spec.entrypoint = Some("/docker-entrypoint.sh".to_string());
        spec.memory = Some("512m".to_string());
        spec.memory_reservation = Some("128m".to_string());
        spec.cpus = Some("1.5".to_string());
        spec.cpuset = Some("0-3".to_string());
        spec.ports = vec![
            port(80, Some(8080), Some("127.0.0.1"), None),
            port(53, Some(5353), None, Some("udp")),
        ];
        spec.mounts = vec![
            MountSpec {
                source: Some("/data/html".to_string()),
                target: "/usr/share/nginx/html".to_string(),
                read_only: true,
                kind: MountKind::Bind,
            },
            bind("db_data", "/var/lib/mysql", MountKind::Volume),
            MountSpec {
                source: None,
                target: "/dev/shm".to_string(),
                read_only: false,
                kind: MountKind::Tmpfs,
            },
        ];
        spec.env = vec![EnvSpec {
            key: "MODE".to_string(),
            value: "production".to_string(),
        }];
        spec.labels = vec![EnvSpec {
            key: "app.tier".to_string(),
            value: "web".to_string(),
        }];
        spec.networks = vec!["backend".to_string()];
        spec.network_aliases = vec!["api".to_string()];
        spec.command = vec!["nginx".to_string(), "-g".to_string(), "daemon off;".to_string()];

        let args = build_create_args(&spec).expect("spec should be valid");
        let expected = [
            "run",
            "--detach",
            "--name",
            "web",
            "--restart",
            "unless-stopped",
            "--pull",
            "always",
            "-w",
            "/srv/app",
            "-u",
            "1000:1000",
            "--hostname",
            "web01",
            "--entrypoint",
            "/docker-entrypoint.sh",
            "--memory",
            "512m",
            "--memory-reservation",
            "128m",
            "--cpus",
            "1.5",
            "--cpuset-cpus",
            "0-3",
            "-p",
            "127.0.0.1:8080:80/tcp",
            "-p",
            "5353:53/udp",
            "--mount",
            "type=bind,source=/data/html,target=/usr/share/nginx/html,readonly",
            "--mount",
            "type=volume,source=db_data,target=/var/lib/mysql",
            "--mount",
            "type=tmpfs,target=/dev/shm",
            "-e",
            "MODE=production",
            "-l",
            "app.tier=web",
            "--network",
            "backend",
            "--network-alias",
            "api",
            "nginx:1.27",
            "--",
            "nginx",
            "-g",
            "daemon off;",
        ];

        let expected: Vec<String> = expected.iter().map(|a| a.to_string()).collect();
        assert_eq!(args, expected);
    }

    #[test]
    fn create_spec_refutes_option_injection_in_every_free_form_field() {
        // A value that starts with `-` would be read as another docker option:
        // the argv goes straight to the CLI, so the guard has to be in Rust.
        let cases: Vec<(&str, Box<dyn Fn(&mut ContainerCreateSpec)>)> = vec![
            ("name", Box::new(|s| s.name = "--privileged".to_string())),
            ("working dir", Box::new(|s| s.working_dir = Some("-v".to_string()))),
            ("user", Box::new(|s| s.user = Some("-u".to_string()))),
            ("entrypoint", Box::new(|s| s.entrypoint = Some("--rm".to_string()))),
            ("hostname", Box::new(|s| s.hostname = Some("-h".to_string()))),
            (
                "relative bind path",
                Box::new(|s| s.mounts = vec![bind("etc", "/x", MountKind::Bind)]),
            ),
            (
                "dot dot bind path",
                Box::new(|s| s.mounts = vec![bind("/data/../../etc", "/x", MountKind::Bind)]),
            ),
            (
                "volume name",
                Box::new(|s| s.mounts = vec![bind("-x", "/x", MountKind::Volume)]),
            ),
            (
                "tmpfs source",
                Box::new(|s| s.mounts = vec![bind("/dev/sda", "/x", MountKind::Tmpfs)]),
            ),
            (
                "mount target",
                Box::new(|s| s.mounts = vec![bind("v", "relative/target", MountKind::Volume)]),
            ),
            (
                "env key",
                Box::new(|s| {
                    s.env = vec![EnvSpec {
                        key: "1BAD".to_string(),
                        value: "x".to_string(),
                    }]
                }),
            ),
            (
                "label key",
                Box::new(|s| {
                    s.labels = vec![EnvSpec {
                        key: "has=equals".to_string(),
                        value: "x".to_string(),
                    }]
                }),
            ),
            ("network", Box::new(|s| s.networks = vec!["-e".to_string()])),
            ("alias", Box::new(|s| s.network_aliases = vec!["-x".to_string()])),
            ("restart", Box::new(|s| s.restart = Some("on-failure:0".to_string()))),
            (
                "protocol",
                Box::new(|s| s.ports = vec![port(80, None, None, Some("icmp"))]),
            ),
            (
                "host ip hostname",
                Box::new(|s| s.ports = vec![port(80, Some(8080), Some("evil.example"), None)]),
            ),
            (
                "ip without host port",
                Box::new(|s| s.ports = vec![port(80, None, Some("127.0.0.1"), None)]),
            ),
            ("memory", Box::new(|s| s.memory = Some("0".to_string()))),
            ("cpus", Box::new(|s| s.cpus = Some("0".to_string()))),
            ("cpuset", Box::new(|s| s.cpuset = Some("0;rm".to_string()))),
            (
                "control character",
                Box::new(|s| s.command = vec!["sh\u{7}".to_string()]),
            ),
        ];

        for (what, mutate) in cases {
            let mut spec = test_spec();
            mutate(&mut spec);
            let error = build_create_args(&spec)
                .err()
                .unwrap_or_else(|| panic!("{} must be rejected", what));
            assert_eq!(error.kind, DockerErrorKind::InvalidArgument, "{}", what);
        }
    }

    #[test]
    fn command_words_after_the_separator_are_not_docker_options() {
        let mut spec = test_spec();
        // `-g` belongs to nginx, not to docker, and is safe because everything
        // after `--` stops being parsed as a docker option.
        spec.command = vec!["-g".to_string(), "daemon off;".to_string()];

        let args = build_create_args(&spec).expect("command should be accepted");
        let image_at = args.iter().position(|a| a == "nginx:1.27").unwrap();

        assert_eq!(args[image_at + 1], "--");
        assert_eq!(args[image_at + 2], "-g");
        assert_eq!(args[image_at + 3], "daemon off;");
    }

    #[test]
    fn create_spec_enforces_collection_bounds() {
        let oversized = PortSpec {
            container_port: 8080,
            host_port: None,
            host_ip: None,
            protocol: None,
        };
        let mut spec = test_spec();
        spec.ports = vec![oversized.clone(); MAX_PORTS + 1];
        assert!(build_create_args(&spec).is_err());

        let mut spec = test_spec();
        spec.env = vec![
            EnvSpec {
                key: "K".to_string(),
                value: "v".to_string(),
            };
            MAX_ENV + 1
        ];
        assert!(build_create_args(&spec).is_err());

        // The same shape just inside the limit is accepted.
        let mut spec = test_spec();
        spec.ports = vec![oversized; MAX_PORTS];
        assert!(build_create_args(&spec).is_ok());
    }

    #[test]
    fn preview_quotes_for_reading_and_masks_credentials_but_never_changes_argv() {
        let mut spec = test_spec();
        spec.command = vec!["sh".to_string(), "-c".to_string(), "echo a b".to_string()];
        spec.env = vec![
            EnvSpec {
                key: "DB_PASSWORD".to_string(),
                value: "hunter2".to_string(),
            },
            EnvSpec {
                key: "APP_MODE".to_string(),
                value: "prod".to_string(),
            },
        ];

        let args = build_create_args(&spec).expect("spec should be valid");
        let preview = preview_command(&args);

        assert!(preview.starts_with("docker run --detach --name web"));
        assert!(preview.contains("APP_MODE=prod"));
        assert!(preview.contains("DB_PASSWORD=***"));
        assert!(!preview.contains("hunter2"));
        // A value with a space is quoted for display; argv keeps it as one word.
        assert!(preview.contains("'echo a b'"));
        assert!(args.iter().any(|a| a == "echo a b"));
    }
}
