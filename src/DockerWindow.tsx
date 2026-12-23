/**
 * Root component of the standalone Docker window (label `docker`).
 * The window opens with the distro picked on a card; while it is open, clicking
 * another card's Docker button emits `docker-select-distro`.
 */

import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { DockerPage } from "./components/DockerPage";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { useLocaleSync } from "./hooks/useLocaleSync";
import { dockerService } from "./services/dockerService";
import { useDockerStore } from "./store/dockerStore";

export function DockerWindow() {
  useLocaleSync({ ensureSettings: true });

  useEffect(() => {
    let disposed = false;

    const apply = (distro: string | null | undefined) => {
      if (!disposed && distro) {
        useDockerStore.getState().selectDistro(distro);
      }
    };

    void dockerService
      .windowTarget()
      .then(apply)
      .catch(() => undefined);
    const unlisten = listen<string>("docker-select-distro", (event) => apply(event.payload));

    return () => {
      disposed = true;
      void unlisten.then((fn) => fn());
    };
  }, []);

  const closeWindow = () => {
    void getCurrentWindow()
      .close()
      .catch(() => undefined);
  };

  return (
    <ErrorBoundary>
      <div className="flex h-screen flex-col bg-theme-bg-primary text-theme-text-primary">
        <DockerPage standalone onBack={closeWindow} />
      </div>
    </ErrorBoundary>
  );
}