/**
 * Tauri wrappers for the Docker backend (src-tauri/src/docker.rs).
 */

import { invoke } from "@tauri-apps/api/core";
import type {
  ContainerActionName,
  DockerContainer,
  DockerContainerStats,
  DockerEngine,
  DockerError,
  DockerErrorKind,
  DockerImage,
  DockerLogs,
  DockerNetwork,
  DockerVolume,
} from "../types/docker";

const ERROR_KINDS: DockerErrorKind[] = [
  "notInstalled",
  "daemonUnavailable",
  "permissionDenied",
  "timeout",
  "invalidArgument",
  "commandFailed",
  "parse",
  "wsl",
  "distroNotRunning",
];

function toKind(value: unknown): DockerErrorKind {
  return typeof value === "string" && (ERROR_KINDS as string[]).includes(value)
    ? (value as DockerErrorKind)
    : "commandFailed";
}

/**
 * Normalise whatever Tauri rejected with into a DockerError. Commands return
 * a serialised `DockerError` (may arrive as an object or a JSON string).
 */
export function normalizeDockerError(error: unknown): DockerError {
  const fallbackMessage = "Docker operation failed";

  if (error && typeof error === "object") {
    const candidate = error as { message?: unknown; kind?: unknown };
    const message =
      typeof candidate.message === "string" && candidate.message.trim().length > 0
        ? candidate.message
        : typeof candidate.kind === "string"
          ? candidate.kind
          : fallbackMessage;
    return { kind: toKind(candidate.kind), message };
  }
  if (typeof error === "string") {
    try {
      const parsed = JSON.parse(error) as { message?: unknown; kind?: unknown };
      if (parsed && typeof parsed === "object") {
        const message =
          typeof parsed.message === "string" && parsed.message.trim().length > 0
            ? parsed.message
            : typeof parsed.kind === "string"
              ? parsed.kind
              : null;
        if (message !== null) {
          return { kind: toKind(parsed.kind), message };
        }
      }
    } catch {
      // plain string error
    }
    return { kind: "commandFailed", message: error };
  }
  return { kind: "commandFailed", message: fallbackMessage };
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw normalizeDockerError(error);
  }
}

export const dockerService = {
  engineStatus: (distro: string) =>
    call<DockerEngine>("docker_engine_status", { distro }),

  listContainers: (distro: string, all = true) =>
    call<DockerContainer[]>("docker_list_containers", { distro, all }),

  containerAction: (distro: string, id: string, action: ContainerActionName) =>
    call<void>("docker_container_action", { distro, id, action }),

  containerLogs: (distro: string, id: string, tail?: number) =>
    call<DockerLogs>("docker_container_logs", { distro, id, tail }),

  containerStats: (distro: string) =>
    call<DockerContainerStats[]>("docker_container_stats", { distro }),

  listImages: (distro: string) => call<DockerImage[]>("docker_list_images", { distro }),

  removeImage: (distro: string, id: string, force = false) =>
    call<void>("docker_remove_image", { distro, id, force }),

  pruneImages: (distro: string) => call<string>("docker_prune_images", { distro }),

  listVolumes: (distro: string) => call<DockerVolume[]>("docker_list_volumes", { distro }),

  removeVolume: (distro: string, name: string) =>
    call<void>("docker_remove_volume", { distro, name }),

  pruneVolumes: (distro: string) => call<string>("docker_prune_volumes", { distro }),

  listNetworks: (distro: string) => call<DockerNetwork[]>("docker_list_networks", { distro }),

  removeNetwork: (distro: string, id: string) =>
    call<void>("docker_remove_network", { distro, id }),

  openWindow: (distro: string) => call<void>("open_docker_window", { distro }),

  windowTarget: () => call<string | null>("docker_window_target"),
};
