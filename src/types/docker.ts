/**
 * Types mirroring the Rust Docker backend (src-tauri/src/docker.rs).
 */

export type DockerErrorKind =
  | "notInstalled"
  | "daemonUnavailable"
  | "permissionDenied"
  | "timeout"
  | "invalidArgument"
  | "commandFailed"
  | "parse"
  | "wsl"
  | "distroNotRunning";

export interface DockerError {
  kind: DockerErrorKind;
  message: string;
}

export interface DockerEngine {
  distro: string;
  available: boolean;
  serverVersion: string | null;
  error: DockerError | null;
}

export interface DockerPortBinding {
  containerPort: string;
  hostIp: string | null;
  hostPort: string | null;
}

export interface DockerContainer {
  id: string;
  name: string;
  image: string;
  state: string;
  running: boolean;
  health: string | null;
  composeProject: string | null;
  composeService: string | null;
  ports: DockerPortBinding[];
}

export interface DockerImage {
  id: string;
  repoTags: string[];
  repoDigests: string[];
  created: string;
  size: number;
}

export interface DockerVolume {
  name: string;
  driver: string;
  mountpoint: string;
  scope: string;
  createdAt: string | null;
}

export interface DockerNetworkContainer {
  id: string;
  name: string;
  ipv4: string;
  ipv6: string;
}

export interface DockerNetwork {
  id: string;
  name: string;
  driver: string;
  scope: string;
  internal: boolean;
  containers: DockerNetworkContainer[];
}

export interface DockerSnapshot {
  engine: DockerEngine;
  containers: DockerContainer[];
  images: DockerImage[];
  volumes: DockerVolume[];
  networks: DockerNetwork[];
  /**
   * Resource lists this snapshot could not read. The lists that did answer
   * still describe the same engine, so a partial snapshot keeps them.
   */
  errors: DockerError[];
}

export interface DockerLogs {
  stdout: string;
  stderr: string;
}

export interface DockerContainerStats {
  id: string;
  name: string;
  cpuPercent: number;
  memoryUsed: number;
  memoryLimit: number;
  memoryPercent: number;
}

export type ContainerActionName = "start" | "stop" | "restart" | "remove" | "unpause";

/** One message on the stats channel: a sample, or the stream's final error. */
export type StatsEvent =
  | { type: "stats"; data: DockerContainerStats }
  | { type: "error"; data: DockerError };
