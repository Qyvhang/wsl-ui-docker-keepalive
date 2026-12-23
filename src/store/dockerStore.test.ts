import { describe, it, expect, beforeEach, vi } from "vitest";
import type { DockerEngine } from "../types/docker";

const { service } = vi.hoisted(() => ({
  service: {
    engineStatus: vi.fn(),
    listContainers: vi.fn(),
    listImages: vi.fn(),
    listVolumes: vi.fn(),
    listNetworks: vi.fn(),
    containerAction: vi.fn(),
    containerLogs: vi.fn(),
    removeImage: vi.fn(),
    pruneImages: vi.fn(),
    removeVolume: vi.fn(),
    pruneVolumes: vi.fn(),
    removeNetwork: vi.fn(),
  },
}));

vi.mock("../services/dockerService", () => ({
  dockerService: service,
  normalizeDockerError: (error: unknown) =>
    typeof error === "string"
      ? { kind: "commandFailed", message: error }
      : (error as { kind: string; message: string }),
}));

import { useDockerStore } from "./dockerStore";

const ubuntuEngine: DockerEngine = {
  distro: "Ubuntu",
  available: true,
  serverVersion: "29.10.2",
  error: null,
};

function resetStore() {
  useDockerStore.setState({
    distro: null,
    engine: null,
    tab: "containers",
    containers: [],
    images: [],
    volumes: [],
    networks: [],
    loading: false,
    error: null,
    pendingAction: null,
    loadedAt: null,
  });
}

describe("dockerStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStore();
    service.engineStatus.mockResolvedValue(ubuntuEngine);
    service.listContainers.mockResolvedValue([]);
    service.listImages.mockResolvedValue([]);
    service.listVolumes.mockResolvedValue([]);
    service.listNetworks.mockResolvedValue([]);
  });

  it("loads the engine status and every resource list for the active distro", async () => {
    useDockerStore.setState({ distro: "Ubuntu" });
    await useDockerStore.getState().refresh();

    expect(service.engineStatus).toHaveBeenCalledWith("Ubuntu");
    expect(service.listContainers).toHaveBeenCalledWith("Ubuntu", true);
    expect(service.listImages).toHaveBeenCalledWith("Ubuntu");
    expect(service.listVolumes).toHaveBeenCalledWith("Ubuntu");
    expect(service.listNetworks).toHaveBeenCalledWith("Ubuntu");

    const state = useDockerStore.getState();
    expect(state.engine?.available).toBe(true);
    expect(state.loading).toBe(false);
    expect(state.error).toBeNull();
  });

  it("records an unavailable engine when the status probe rejects", async () => {
    const failure = { kind: "timeout" as const, message: "slow" };
    service.engineStatus.mockRejectedValue(failure);
    useDockerStore.setState({ distro: "Ubuntu" });

    await useDockerStore.getState().refresh();

    const state = useDockerStore.getState();
    expect(state.error).toEqual(failure);
    expect(state.engine).toEqual({
      distro: "Ubuntu",
      available: false,
      serverVersion: null,
      error: failure,
    });
  });

  it("selectDistro only changes the selection; refresh loads it", async () => {
    useDockerStore.setState({ distro: "Other", engine: ubuntuEngine });

    useDockerStore.getState().selectDistro("Ubuntu");
    expect(useDockerStore.getState().distro).toBe("Ubuntu");
    expect(useDockerStore.getState().engine).toBeNull();
    expect(service.engineStatus).not.toHaveBeenCalled();

    await useDockerStore.getState().refresh();
    expect(service.engineStatus).toHaveBeenCalledWith("Ubuntu");
    expect(useDockerStore.getState().engine?.available).toBe(true);
  });

  it("clears resources when the engine is unavailable", async () => {
    service.engineStatus.mockResolvedValue({
      distro: "Ubuntu",
      available: false,
      serverVersion: null,
      error: { kind: "daemonUnavailable", message: "not running" },
    });
    useDockerStore.setState({
      distro: "Ubuntu",
      containers: [
        {
          id: "abc",
          name: "web",
          image: "nginx",
          imageId: "sha256:abc",
          command: "nginx",
          created: "",
          state: "running",
          running: true,
          health: null,
          restartPolicy: "no",
          startedAt: null,
          finishedAt: null,
          composeProject: null,
          composeService: null,
          ports: [],
        },
      ],
    });

    await useDockerStore.getState().refresh();

    const state = useDockerStore.getState();
    expect(state.engine?.available).toBe(false);
    expect(state.containers).toEqual([]);
    expect(service.listContainers).not.toHaveBeenCalled();
  });

  it("rejects an action bound to a distro that is no longer active", async () => {
    useDockerStore.setState({ distro: "Ubuntu", engine: ubuntuEngine });

    const ok = await useDockerStore.getState().removeVolume("Debian", "data");

    expect(ok).toBe(false);
    expect(service.removeVolume).not.toHaveBeenCalled();
    expect(useDockerStore.getState().pendingAction).toBeNull();
  });

  it("runs the action against the bound distro and refreshes it", async () => {
    service.removeVolume.mockResolvedValue(undefined);
    useDockerStore.setState({ distro: "Ubuntu", engine: ubuntuEngine });

    const ok = await useDockerStore.getState().removeVolume("Ubuntu", "data");

    expect(ok).toBe(true);
    expect(service.removeVolume).toHaveBeenCalledWith("Ubuntu", "data");
    expect(service.engineStatus).toHaveBeenCalledWith("Ubuntu");
  });

  it("keeps an action failure as a classified error", async () => {
    service.pruneImages.mockRejectedValue({
      kind: "permissionDenied",
      message: "socket denied",
    });
    useDockerStore.setState({ distro: "Ubuntu", engine: ubuntuEngine });

    const ok = await useDockerStore.getState().pruneImages("Ubuntu");

    expect(ok).toBe(false);
    expect(useDockerStore.getState().error).toEqual({
      kind: "permissionDenied",
      message: "socket denied",
    });
    expect(useDockerStore.getState().pendingAction).toBeNull();
  });

  it("ignores a stale refresh response after switching distro", async () => {
    let resolveFirst!: (engine: DockerEngine) => void;
    service.engineStatus
      .mockImplementationOnce(
        () =>
          new Promise<DockerEngine>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({ ...ubuntuEngine, distro: "Debian" });

    const store = useDockerStore.getState();
    store.selectDistro("Ubuntu");
    const first = store.refresh();
    store.selectDistro("Debian");
    const second = store.refresh();

    resolveFirst(ubuntuEngine);
    await Promise.all([first, second]);

    const state = useDockerStore.getState();
    expect(state.engine?.distro).toBe("Debian");
    expect(state.engine?.serverVersion).toBe("29.10.2");
  });
});