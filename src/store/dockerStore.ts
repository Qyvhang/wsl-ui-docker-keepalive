/**
 * Docker page state: one distro is active at a time; every refresh reloads the
 * engine status and the four resource lists together so the tabs never show
 * data from different points in time.
 *
 * Mutating actions take the target distro explicitly. This guarantees a
 * confirmation dialog that was opened against distro A can never delete or
 * prune resources in distro B after the selection changed.
 */

import { create } from "zustand";
import { dockerService, normalizeDockerError } from "../services/dockerService";
import i18n from "../i18n";
import { useNotificationStore } from "./notificationStore";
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
  /** Where the current error came from; silent refreshes only clear refresh errors. */
  errorOrigin: "refresh" | "action" | null;
  /** Key of the action currently running (e.g. `container:stop:<id>`). */
  pendingAction: string | null;
  loadedAt: number | null;

  setTab: (tab: DockerTab) => void;
  selectDistro: (distro: string | null) => void;
  /**
   * Reload the snapshot. `silent` skips the `loading` flag so a periodic
   * background refresh never disables the page's buttons or shows a spinner.
   */
  refresh: (options?: { silent?: boolean }) => Promise<void>;
  clearError: () => void;

  containerAction: (distro: string, id: string, action: ContainerActionName) => Promise<boolean>;
  removeImage: (distro: string, id: string, force?: boolean) => Promise<boolean>;
  pruneImages: (distro: string) => Promise<boolean>;
  removeVolume: (distro: string, name: string) => Promise<boolean>;
  pruneVolumes: (distro: string) => Promise<boolean>;
  removeNetwork: (distro: string, id: string) => Promise<boolean>;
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
  /** Clear `pendingAction` only when it still belongs to `key`. */
  const settleAction = (key: string) =>
    set((state) => (state.pendingAction === key ? { pendingAction: null } : {}));

  const perform = async (
    key: string,
    targetDistro: string,
    run: (distro: string) => Promise<void>,
  ): Promise<boolean> => {
    // Refuse when the active distro changed since the action was prepared.
    if (!targetDistro || get().distro !== targetDistro || get().pendingAction) {
      return false;
    }

    set({ pendingAction: key, error: null, errorOrigin: null });
    try {
      await run(targetDistro);
    } catch (raw) {
      if (get().distro === targetDistro) {
        set({ error: normalizeDockerError(raw), errorOrigin: "action" });
      }
      settleAction(key);
      return false;
    }

    if (get().distro === targetDistro) {
      await get().refresh();
    }
    settleAction(key);
    return true;
  };

  return {
    distro: null,
    engine: null,
    tab: "containers",
    ...emptyResources(),
    loading: false,
    error: null,
    errorOrigin: null,
    pendingAction: null,
    loadedAt: null,

    setTab: (tab) => set({ tab }),
    clearError: () => set({ error: null, errorOrigin: null }),

    selectDistro: (distro) => {
      // Selecting the distro that is already active must not wipe its state:
      // the Docker window re-applies its initial target and a same-distro
      // reset would cancel the in-flight refresh without starting a new one.
      if (get().distro === distro) return;
      loadToken += 1;
      set({
        distro,
        engine: null,
        ...emptyResources(),
        error: null,
        errorOrigin: null,
        loadedAt: null,
        loading: false,
        // An action bound to the previous distro can no longer apply to this
        // selection, so it must not block actions on the new one.
        pendingAction: null,
      });
    },

    refresh: async (options) => {
      const distro = get().distro;
      if (!distro) return;
      const silent = options?.silent === true;
      const token = ++loadToken;
      if (!silent) {
        set({ loading: true, error: null, errorOrigin: null });
      }

      try {
        const snapshot = await dockerService.snapshot(distro);
        if (token !== loadToken) return;

        if (!snapshot.engine.available) {
          set((state) => ({
            engine: snapshot.engine,
            ...emptyResources(),
            loading: false,
            loadedAt: Date.now(),
            // A silent success clears only stale refresh errors, never an
            // action error the user has not seen yet.
            ...(silent && state.errorOrigin === "refresh"
              ? { error: null, errorOrigin: null }
              : {}),
          }));
          return;
        }

        set((state) => ({
          engine: snapshot.engine,
          containers: snapshot.containers,
          images: snapshot.images,
          volumes: snapshot.volumes,
          networks: snapshot.networks,
          loading: false,
          loadedAt: Date.now(),
          ...(silent && state.errorOrigin === "refresh"
            ? { error: null, errorOrigin: null }
            : {}),
        }));
      } catch (raw) {
        if (token !== loadToken) return;
        const error = normalizeDockerError(raw);
        set((state) => ({
          loading: false,
          error,
          errorOrigin: "refresh",
          // Keep the unavailable panel meaningful even when the snapshot call
          // itself fails instead of returning `available: false`.
          engine: state.engine ?? { distro, available: false, serverVersion: null, error },
        }));
      }
    },

    containerAction: (distro, id, action) =>
      perform(`container:${action}:${id}`, distro, (target) =>
        dockerService.containerAction(target, id, action),
      ),

    removeImage: (distro, id, force = false) =>
      perform(`image:remove:${id}`, distro, (target) => dockerService.removeImage(target, id, force)),

    pruneImages: (distro) =>
      perform("image:prune", distro, async (target) => {
        const output = await dockerService.pruneImages(target);
        useNotificationStore.getState().addNotification({
          type: "success",
          title: i18n.t("docker:prune.imagesDone"),
          message: output.trim() || i18n.t("docker:prune.nothing"),
        });
      }),

    removeVolume: (distro, name) =>
      perform(`volume:remove:${name}`, distro, (target) =>
        dockerService.removeVolume(target, name),
      ),

    pruneVolumes: (distro) =>
      perform("volume:prune", distro, async (target) => {
        const output = await dockerService.pruneVolumes(target);
        useNotificationStore.getState().addNotification({
          type: "success",
          title: i18n.t("docker:prune.volumesDone"),
          message: output.trim() || i18n.t("docker:prune.nothing"),
        });
      }),

    removeNetwork: (distro, id) =>
      perform(`network:remove:${id}`, distro, (target) =>
        dockerService.removeNetwork(target, id),
      ),
  };
});