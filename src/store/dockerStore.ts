/**
 * Docker page state: one distro is active at a time; every refresh reloads the
 * engine status and the four resource lists together so the tabs never show
 * data from different points in time.
 */

import { create } from "zustand";
import { dockerService, normalizeDockerError } from "../services/dockerService";
import type {
  ContainerActionName,
  DockerContainer,
  DockerEngine,
  DockerError,
  DockerImage,
  DockerNetwork,
  DockerVolume,
} from "../types/docker";

export type DockerTab = "containers" | "images" | "volumes" | "networks";

export interface DockerStore {
  distro: string | null;
  engine: DockerEngine | null;
  tab: DockerTab;
  containers: DockerContainer[];
  images: DockerImage[];
  volumes: DockerVolume[];
  networks: DockerNetwork[];
  loading: boolean;
  error: DockerError | null;
  /** Key of the action currently running (e.g. `container:stop:<id>`). */
  pendingAction: string | null;
  loadedAt: number | null;

  setTab: (tab: DockerTab) => void;
  selectDistro: (distro: string | null) => void;
  refresh: () => Promise<void>;
  clearError: () => void;

  containerAction: (id: string, action: ContainerActionName) => Promise<boolean>;
  removeImage: (id: string) => Promise<boolean>;
  pruneImages: () => Promise<boolean>;
  removeVolume: (name: string) => Promise<boolean>;
  pruneVolumes: () => Promise<boolean>;
  removeNetwork: (id: string) => Promise<boolean>;
}

/** Guards against out-of-order responses when the distro changes mid-load. */
let loadToken = 0;

function emptyResources() {
  return {
    containers: [] as DockerContainer[],
    images: [] as DockerImage[],
    volumes: [] as DockerVolume[],
    networks: [] as DockerNetwork[],
  };
}

export const useDockerStore = create<DockerStore>((set, get) => {
  const perform = async (
    key: string,
    run: (distro: string) => Promise<void>,
  ): Promise<boolean> => {
    const distro = get().distro;
    if (!distro || get().pendingAction) return false;

    set({ pendingAction: key, error: null });
    try {
      await run(distro);
    } catch (raw) {
      if (get().distro === distro) {
        set({ error: normalizeDockerError(raw), pendingAction: null });
      } else {
        set({ pendingAction: null });
      }
      return false;
    }

    if (get().distro === distro) {
      await get().refresh();
    }
    set({ pendingAction: null });
    return true;
  };

  return {
    distro: null,
    engine: null,
    tab: "containers",
    ...emptyResources(),
    loading: false,
    error: null,
    pendingAction: null,
    loadedAt: null,

    setTab: (tab) => set({ tab }),
    clearError: () => set({ error: null }),

    selectDistro: (distro) => {
      loadToken += 1;
      set({
        distro,
        engine: null,
        ...emptyResources(),
        error: null,
        loadedAt: null,
        loading: Boolean(distro),
      });
      if (distro) {
        void get().refresh();
      }
    },

    refresh: async () => {
      const distro = get().distro;
      if (!distro) return;
      const token = ++loadToken;
      set({ loading: true, error: null });

      try {
        const engine = await dockerService.engineStatus(distro);
        if (token !== loadToken) return;

        if (!engine.available) {
          set({
            engine,
            ...emptyResources(),
            loading: false,
            loadedAt: Date.now(),
          });
          return;
        }

        const [containers, images, volumes, networks] = await Promise.all([
          dockerService.listContainers(distro, true),
          dockerService.listImages(distro),
          dockerService.listVolumes(distro),
          dockerService.listNetworks(distro),
        ]);
        if (token !== loadToken) return;

        set({
          engine,
          containers,
          images,
          volumes,
          networks,
          loading: false,
          loadedAt: Date.now(),
        });
      } catch (raw) {
        if (token !== loadToken) return;
        set({ loading: false, error: normalizeDockerError(raw) });
      }
    },

    containerAction: (id, action) =>
      perform(`container:${action}:${id}`, (distro) =>
        dockerService.containerAction(distro, id, action),
      ),

    removeImage: (id) =>
      perform(`image:remove:${id}`, (distro) => dockerService.removeImage(distro, id)),

    pruneImages: () => perform("image:prune", (distro) => dockerService.pruneImages(distro).then(() => undefined)),

    removeVolume: (name) =>
      perform(`volume:remove:${name}`, (distro) => dockerService.removeVolume(distro, name)),

    pruneVolumes: () =>
      perform("volume:prune", (distro) => dockerService.pruneVolumes(distro).then(() => undefined)),

    removeNetwork: (id) =>
      perform(`network:remove:${id}`, (distro) => dockerService.removeNetwork(distro, id)),
  };
});
