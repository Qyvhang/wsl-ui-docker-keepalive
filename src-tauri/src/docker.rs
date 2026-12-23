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

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::validation::validate_distro_name;
use crate::wsl::executor::wsl_command::CommandOutput;
use crate::wsl::executor::wsl_executor;
use crate::wsl::WslError;

const DEFAULT_LOG_TAIL: usize = 200;
const MAX_LOG_TAIL: usize = 10_000;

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
    pub image_id: String,
    pub command: String,
    pub created: String,
    pub state: String,
    pub running: bool,
    pub health: Option<String>,
    pub restart_policy: String,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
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
    pub created: String,
    pub size: u64,
    pub architecture: String,
    pub os: String,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContainerAction {
    Start,
    Stop,
    Restart,
    Kill,
    Remove,
}

impl ContainerAction {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "start" => Some(Self::Start),
            "stop" => Some(Self::Stop),
            "restart" => Some(Self::Restart),
            "kill" => Some(Self::Kill),
            "remove" => Some(Self::Remove),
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

fn classify_failure(distro: &str, stderr: &str, stdout: &str) -> DockerError {
    let combined = format!("{}\n{}", stderr, stdout).to_lowercase();
    let message = if stderr.trim().is_empty() {
        stdout.trim().to_string()
    } else {
        stderr.trim().to_string()
    };

    if combined.contains("no such file or directory")
        || combined.contains("command not found")
        || combined.contains("not found")
    {
        return DockerError::new(
            DockerErrorKind::NotInstalled,
            format!("docker is not installed in '{}'", distro),
        );
    }
    if combined.contains("cannot connect to the docker daemon")
        || combined.contains("is the docker daemon running")
        || combined.contains("failed to connect to the docker daemon")
    {
        return DockerError::new(
            DockerErrorKind::DaemonUnavailable,
            format!("Docker daemon is not running in '{}'", distro),
        );
    }
    if combined.contains("permission denied") || combined.contains("got permission denied") {
        return DockerError::new(
            DockerErrorKind::PermissionDenied,
            format!(
                "permission denied for the Docker socket in '{}' (is the user in the docker group?)",
                distro
            ),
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

fn list_ids(distro: &str, args: &[&str]) -> Result<Vec<String>, DockerError> {
    let stdout = run_docker(distro, args)?;
    let mut ids = Vec::new();
    for line in stdout.lines() {
        let id = line.trim();
        if !id.is_empty() && !ids.iter().any(|existing| existing == id) {
            ids.push(id.to_string());
        }
    }
    Ok(ids)
}

fn inspect(distro: &str, kind: &str, ids: &[String]) -> Result<Vec<Value>, DockerError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut args: Vec<&str> = vec!["inspect", "--type", kind];
    args.extend(ids.iter().map(String::as_str));
    let stdout = run_docker(distro, &args)?;
    parse_inspect_array(&stdout, kind)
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

// ==================== Probe ====================

/// Check whether a distribution has a reachable Docker daemon.
///
/// Never fails: an unreachable engine is reported as `available: false` with
/// the classified error, so a UI can list every distro in one pass.
pub fn probe(distro: &str) -> DockerEngine {
    if let Err(error) = validate_distro(distro) {
        return DockerEngine {
            distro: distro.to_string(),
            available: false,
            server_version: None,
            error: Some(error),
        };
    }

    match run_docker(distro, &["info", "--format", "{{json .}}"]) {
        Ok(stdout) => {
            let value: Value = serde_json::from_str(stdout.trim()).unwrap_or(Value::Null);
            let server_version = str_at(&value, "/ServerVersion");
            DockerEngine {
                distro: distro.to_string(),
                available: true,
                server_version,
                error: None,
            }
        }
        Err(error) => DockerEngine {
            distro: distro.to_string(),
            available: false,
            server_version: None,
            error: Some(error),
        },
    }
}

// ==================== Containers ====================

pub fn list_containers(distro: &str, all: bool) -> Result<Vec<DockerContainer>, DockerError> {
    validate_distro(distro)?;
    let args: &[&str] = if all {
        &["ps", "-aq", "--no-trunc"]
    } else {
        &["ps", "-q", "--no-trunc"]
    };
    let ids = list_ids(distro, args)?;
    let values = inspect(distro, "container", &ids)?;
    Ok(values.into_iter().map(parse_container).collect())
}

fn parse_container(container: Value) -> DockerContainer {
    let command = container
        .pointer("/Config/Cmd")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(" ")
        })
        .unwrap_or_default();

    DockerContainer {
        id: str_at(&container, "/Id").unwrap_or_default(),
        name: str_at(&container, "/Name")
            .unwrap_or_default()
            .trim_start_matches('/')
            .to_string(),
        image: str_at(&container, "/Config/Image")
            .or_else(|| str_at(&container, "/Image"))
            .unwrap_or_default(),
        image_id: str_at(&container, "/Image").unwrap_or_default(),
        command,
        created: str_at(&container, "/Created").unwrap_or_default(),
        state: str_at(&container, "/State/Status").unwrap_or_else(|| "unknown".to_string()),
        running: container
            .pointer("/State/Running")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        health: str_at(&container, "/State/Health/Status"),
        restart_policy: str_at(&container, "/HostConfig/RestartPolicy/Name")
            .unwrap_or_else(|| "no".to_string()),
        started_at: str_at(&container, "/State/StartedAt"),
        finished_at: str_at(&container, "/State/FinishedAt"),
        compose_project: str_at(&container, "/Config/Labels/com.docker.compose.project"),
        compose_service: str_at(&container, "/Config/Labels/com.docker.compose.service"),
        ports: parse_ports(container.pointer("/NetworkSettings/Ports")),
    }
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
        ContainerAction::Kill => {
            run_docker(distro, &["kill", container])?;
        }
        ContainerAction::Remove => {
            run_docker(distro, &["rm", "-f", container])?;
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
        stdout: output.stdout,
        stderr: output.stderr,
    })
}

// ==================== Images ====================

pub fn list_images(distro: &str) -> Result<Vec<DockerImage>, DockerError> {
    validate_distro(distro)?;
    let ids = list_ids(distro, &["images", "-aq", "--no-trunc"])?;
    let values = inspect(distro, "image", &ids)?;
    Ok(values.into_iter().map(parse_image).collect())
}

fn parse_image(image: Value) -> DockerImage {
    DockerImage {
        id: str_at(&image, "/Id").unwrap_or_default(),
        repo_tags: string_array(&image, "/RepoTags"),
        repo_digests: string_array(&image, "/RepoDigests"),
        created: str_at(&image, "/Created").unwrap_or_default(),
        size: image.get("Size").and_then(Value::as_u64).unwrap_or(0),
        architecture: str_at(&image, "/Architecture").unwrap_or_default(),
        os: str_at(&image, "/Os").unwrap_or_default(),
    }
}

pub fn remove_image(distro: &str, image: &str) -> Result<(), DockerError> {
    validate_distro(distro)?;
    validate_ref(image, "image")?;
    run_docker(distro, &["rmi", image])?;
    Ok(())
}

pub fn prune_images(distro: &str) -> Result<String, DockerError> {
    validate_distro(distro)?;
    run_docker(distro, &["image", "prune", "-f"])
}

// ==================== Volumes ====================

pub fn list_volumes(distro: &str) -> Result<Vec<DockerVolume>, DockerError> {
    validate_distro(distro)?;
    let names = list_ids(distro, &["volume", "ls", "-q"])?;
    let values = inspect(distro, "volume", &names)?;
    Ok(values.into_iter().map(parse_volume).collect())
}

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
    validate_ref(name, "volume")?;
    run_docker(distro, &["volume", "rm", name])?;
    Ok(())
}

pub fn prune_volumes(distro: &str) -> Result<String, DockerError> {
    validate_distro(distro)?;
    run_docker(distro, &["volume", "prune", "-f"])
}

// ==================== Networks ====================

pub fn list_networks(distro: &str) -> Result<Vec<DockerNetwork>, DockerError> {
    validate_distro(distro)?;
    let ids = list_ids(distro, &["network", "ls", "-q", "--no-trunc"])?;
    let values = inspect(distro, "network", &ids)?;
    Ok(values.into_iter().map(parse_network).collect())
}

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
    validate_ref(network, "network")?;
    run_docker(distro, &["network", "rm", network])?;
    Ok(())
}

// ==================== Tauri commands ====================

#[tauri::command]
pub async fn docker_engine_status(distro: String) -> Result<DockerEngine, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || probe(&distro))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))
}

#[tauri::command]
pub async fn docker_list_containers(
    distro: String,
    all: bool,
) -> Result<Vec<DockerContainer>, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || list_containers(&distro, all))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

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

#[tauri::command]
pub async fn docker_list_images(distro: String) -> Result<Vec<DockerImage>, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || list_images(&distro))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_remove_image(distro: String, id: String) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    validate_ref(&id, "image")?;
    tokio::task::spawn_blocking(move || remove_image(&distro, &id))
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
pub async fn docker_list_volumes(distro: String) -> Result<Vec<DockerVolume>, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || list_volumes(&distro))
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
pub async fn docker_list_networks(distro: String) -> Result<Vec<DockerNetwork>, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || list_networks(&distro))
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
        assert_eq!(container.command, "nginx -g daemon off;");
        assert!(container.running);
        assert_eq!(container.health, None);
        assert_eq!(container.restart_policy, "unless-stopped");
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
        assert_eq!(ContainerAction::parse("boom"), None);
    }
}
