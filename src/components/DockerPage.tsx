/**
 * Docker page — manage Docker engines running inside WSL distributions.
 *
 * Visual language follows the rest of WSL UI: Mission Control cards, mono
 * labels, status dots and the same button/modal primitives.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useDistroStore } from "../store/distroStore";
import { useDockerStore, type DockerTab } from "../store/dockerStore";
import type {
  ContainerActionName,
  DockerContainer,
  DockerContainerStats,
  DockerError,
  DockerImage,
  DockerLogs,
  DockerNetwork,
  DockerPortBinding,
  DockerVolume,
  StatsEvent,
} from "../types/docker";
import { dockerService, normalizeDockerError } from "../services/dockerService";
import { wslService } from "../services/wslService";
import { setupCommandsFor } from "./dockerSetup";
import { useNotificationStore } from "../store/notificationStore";
import { Button, IconButton } from "./ui/Button";
import { Modal } from "./ui/Modal";
import { LoadingSpinner } from "./ui/States";
import { ConfirmDialog } from "./ConfirmDialog";
import { NotificationBanner } from "./NotificationBanner";
import {
  CheckIcon,
  CloseIcon,
  ContainerIcon,
  CopyIcon,
  ErrorCircleIcon,
  ExternalLinkIcon,
  FolderIcon,
  GridIcon,
  NetworkIcon,
  PlayIcon,
  RefreshIcon,
  ResetIcon,
  StopIcon,
  TerminalIcon,
  TrashIcon,
  WarningIcon,
} from "./icons";

/** Docker's own install docs — the same place the help dialog points to. */
const DOCKER_DOCS_URL = "https://docs.docker.com/engine/install/";

interface ConfirmState {
  /** The distro this dialog was opened for. */
  distro: string;
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: (distro: string) => void;
}

const TAB_IDS: DockerTab[] = ["containers", "images", "volumes", "networks"];

/**
 * Session id for stats streams (compared in Rust). Time-based so a window
 * reload, which resets module state, still outranks earlier sessions.
 */
let lastStatsSession = 0;
function nextStatsSession(): number {
  lastStatsSession = Math.max(Date.now(), lastStatsSession + 1);
  return lastStatsSession;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function shortId(id: string): string {
  const bare = id.startsWith("sha256:") ? id.slice(7) : id;
  return bare.slice(0, 12);
}

function formatDate(value: string | null, locale?: string): string {
  if (!value) return "—";
  const normalized = value.replace(/(\.\d{3})\d+/, "$1");
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(locale);
}

function portLabel(port: DockerPortBinding): string {
  const containerPort = port.containerPort;
  if (!port.hostPort) return containerPort;
  return `${port.hostPort} → ${containerPort}`;
}

function coreStateKind(state: string): "running" | "paused" | "restarting" | "stopped" {
  if (state === "running") return "running";
  if (state === "paused") return "paused";
  if (state === "restarting") return "restarting";
  return "stopped";
}

/** Docker health values (`healthy`, `unhealthy`, `starting`) in the UI language. */
function translateHealth(t: TFunction, health: string): string {
  const key = `health.${health}`;
  const translated = t(key as string);
  return translated === key ? health : translated;
}

/** Own-property lookup so names like `constructor` never hit Object.prototype. */
function statsFor(
  map: Record<string, DockerContainerStats>,
  container: DockerContainer,
): DockerContainerStats | undefined {
  if (Object.prototype.hasOwnProperty.call(map, container.id)) return map[container.id];
  if (Object.prototype.hasOwnProperty.call(map, container.name)) return map[container.name];
  return undefined;
}

/** Built-in Docker networks cannot be removed. */
const BUILTIN_NETWORKS = new Set(["bridge", "host", "none"]);

/**
 * What to run inside the distribution so the engine becomes reachable. The
 * remote-desktop flow does the same thing for xrdp: explain, hand over the
 * commands and a terminal, and never run anything privileged from the app.
 */
function SetupCommands({
  distro,
  distroId,
  kind,
}: {
  distro: string;
  distroId?: string;
  kind: string;
}) {
  const { t } = useTranslation("docker");
  const [copied, setCopied] = useState(false);
  const [terminalFailed, setTerminalFailed] = useState(false);
  const commands = setupCommandsFor(kind);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(commands);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // No clipboard permission in this webview: the block can still be
      // selected by hand.
      setCopied(false);
    }
  }, [commands]);

  const openTerminal = useCallback(async () => {
    try {
      setTerminalFailed(false);
      await wslService.openTerminal(distro, distroId);
    } catch {
      setTerminalFailed(true);
    }
  }, [distro, distroId]);

  return (
    <div className="mt-4" data-testid="docker-setup">
      <p className="text-[11px] font-mono uppercase tracking-wider text-theme-text-muted">
        {t("setup.commands")}
      </p>
      <pre className="mt-1 overflow-x-auto whitespace-pre rounded-md border border-theme-border-primary bg-theme-bg-primary px-3 py-2 font-mono text-[11px] text-theme-text-secondary">
        {commands}
      </pre>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void copy()}
          icon={copied ? <CheckIcon size="sm" /> : <CopyIcon size="sm" />}
          data-testid="docker-setup-copy"
        >
          {copied ? t("setup.copied") : t("setup.copy")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => void openTerminal()}
          icon={<TerminalIcon size="sm" />}
          data-testid="docker-setup-terminal"
        >
          {t("setup.openTerminal", { distro })}
        </Button>
        <a
          href={DOCKER_DOCS_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-1 text-xs text-theme-accent-primary hover:underline"
          data-testid="docker-setup-docs"
        >
          {t("setup.docs")}
          <ExternalLinkIcon size="sm" />
        </a>
      </div>
      {terminalFailed && (
        <p className="mt-2 text-xs text-theme-status-warning break-words">
          {t("setup.terminalFailed")}
        </p>
      )}
    </div>
  );
}

export function DockerPage() {
  const { t, i18n } = useTranslation("docker");
  const distributions = useDistroStore((s) => s.distributions);
  const distroListLoading = useDistroStore((s) => s.isLoading);
  const notifications = useNotificationStore((s) => s.notifications);
  const removeNotification = useNotificationStore((s) => s.removeNotification);

  const distro = useDockerStore((s) => s.distro);
  const engine = useDockerStore((s) => s.engine);
  const tab = useDockerStore((s) => s.tab);
  const containers = useDockerStore((s) => s.containers);
  const images = useDockerStore((s) => s.images);
  const volumes = useDockerStore((s) => s.volumes);
  const networks = useDockerStore((s) => s.networks);
  const loading = useDockerStore((s) => s.loading);
  const error = useDockerStore((s) => s.error);
  const snapshotErrors = useDockerStore((s) => s.snapshotErrors);
  const pendingAction = useDockerStore((s) => s.pendingAction);
  const setTab = useDockerStore((s) => s.setTab);
  const selectDistro = useDockerStore((s) => s.selectDistro);
  const refresh = useDockerStore((s) => s.refresh);
  const clearError = useDockerStore((s) => s.clearError);
  const containerAction = useDockerStore((s) => s.containerAction);
  const removeImage = useDockerStore((s) => s.removeImage);
  const pruneImages = useDockerStore((s) => s.pruneImages);
  const removeVolume = useDockerStore((s) => s.removeVolume);
  const pruneVolumes = useDockerStore((s) => s.pruneVolumes);
  const removeNetwork = useDockerStore((s) => s.removeNetwork);

  const runningDistros = useMemo(
    () => distributions.filter((d) => d.state === "Running").map((d) => d.name),
    [distributions],
  );

  // Registry id when the app knows it, so opening a terminal targets this
  // distribution even if another one shares its name.
  const distroId = useMemo(
    () => distributions.find((d) => d.name === distro)?.id,
    [distributions, distro],
  );

  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [logsTarget, setLogsTarget] = useState<{ distro: string; container: DockerContainer } | null>(
    null,
  );
  const [logsTail, setLogsTail] = useState(200);
  const [logsData, setLogsData] = useState<DockerLogs | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<DockerError | null>(null);
  const [statsByContainer, setStatsByContainer] = useState<Record<string, DockerContainerStats>>({});
  const [statsError, setStatsError] = useState<DockerError | null>(null);
  const [windowVisible, setWindowVisible] = useState(
    () => document.visibilityState === "visible",
  );
  /** Last time a background refresh was requested; collapses focus/visibility bursts. */
  const lastSilentRefreshAt = useRef(0);

  const distroRunning = distro !== null && runningDistros.includes(distro);

  // Without an explicit request (a window opened without a target) fall back to
  // the first running distribution. An explicit choice is never replaced.
  useEffect(() => {
    if (distro) return;
    if (distroListLoading || runningDistros.length === 0) return;
    selectDistro(runningDistros[0]);
  }, [distro, distroListLoading, runningDistros, selectDistro]);

  // Load the engine and lists only while the selected distribution is running;
  // `wsl -d` would otherwise start a stopped distribution.
  useEffect(() => {
    if (!distro || !distroRunning) return;
    void refresh();
  }, [distro, distroRunning, refresh]);

  // Pause background work while the window is hidden (minimised / closed to
  // tray): stats and periodic refreshes stop and resume when it is shown.
  // Showing the window refreshes the distro list first, so a distro that was
  // stopped while hidden is not poked with a (failing) snapshot request.
  useEffect(() => {
    const onVisibilityChange = () => {
      const visible = document.visibilityState === "visible";
      setWindowVisible(visible);
      if (!visible) return;
      if (!useDockerStore.getState().distro) return;
      void useDistroStore
        .getState()
        .fetchDistros(true)
        .then(() => {
          const latest = useDockerStore.getState();
          const running = latest.distro
            ? useDistroStore
                .getState()
                .distributions.some((d) => d.state === "Running" && d.name === latest.distro)
            : false;
          if (running && Date.now() - lastSilentRefreshAt.current >= 3000) {
            lastSilentRefreshAt.current = Date.now();
            void latest.refresh({ silent: true });
          }
        })
        .catch(() => undefined);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  // A silent periodic refresh keeps container state and counts accurate when
  // containers change outside the app. It skips the `loading` flag, so buttons
  // stay enabled and no spinner flickers. Regaining focus refreshes at once;
  // becoming visible is handled by the visibility effect above, which refreshes
  // the distro list first. Ticks are faster while containers are running
  // (their state is what users watch) and slower when the engine is idle.
  // Only scheduled while the selected distro is running — a refresh against a
  // stopped distro would either start it or surface a pointless "not running"
  // error.
  const hasRunningContainers = containers.some((container) => container.running);
  // With no engine to read there is nothing to watch: polling a distribution
  // where Docker is missing or stopped would start a WSL shell every few
  // seconds for the same answer. Coming back to the window refreshes at once
  // (the focus handler below), so a slow poll only affects an idle window.
  const engineUnavailable = engine !== null && !engine.available;
  const refreshIntervalMs = engineUnavailable ? 120_000 : hasRunningContainers ? 10_000 : 30_000;
  useEffect(() => {
    if (!distro || !distroRunning || !windowVisible) return;
    const refreshSilently = () => {
      if (document.visibilityState !== "visible") return;
      // `focus` and `visibilitychange` can fire together; collapse the burst.
      const now = Date.now();
      if (now - lastSilentRefreshAt.current < 3000) return;
      lastSilentRefreshAt.current = now;
      void useDockerStore.getState().refresh({ silent: true });
    };
    const timer = window.setInterval(refreshSilently, refreshIntervalMs);
    window.addEventListener("focus", refreshSilently);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshSilently);
    };
  }, [distro, distroRunning, windowVisible, refreshIntervalMs]);

  // A dialog opened against the previous distro must not stay open after the
  // selection changes; the resources it names belong to another engine.
  useEffect(() => {
    setConfirm(null);
    setLogsTarget(null);
    setLogsData(null);
    setLogsError(null);
    setLogsLoading(false);
    setStatsByContainer({});
    setStatsError(null);
  }, [distro]);

  // Live CPU / memory samples come from one long-lived `docker stats` stream
  // per distro: Docker pushes about one sample per second, so nothing is
  // polled. The stream stops when the tab changes, the window is hidden,
  // nothing is running, the distro changes, or the Docker window closes
  // (Rust kills the process).
  const statsDistro =
    distro &&
    distroRunning &&
    windowVisible &&
    engine?.available &&
    tab === "containers" &&
    hasRunningContainers
      ? distro
      : null;

  useEffect(() => {
    if (!statsDistro) return;
    let disposed = false;
    // Session ids tie a stop to exactly the start it cancels: if the spawn of
    // an earlier start finishes after its stop arrived, the Rust side discards
    // it instead of letting it replace the current stream.
    const session = nextStatsSession();
    // `docker stats` emits one line per container in a burst each second;
    // coalesce a burst into a single state update (and therefore a single
    // render) instead of one render per container per second.
    const pending = new Map<string, DockerContainerStats>();
    let flushTimer: number | null = null;
    const flush = () => {
      flushTimer = null;
      if (disposed || pending.size === 0) return;
      const batch = Array.from(pending.values());
      pending.clear();
      setStatsByContainer((previous) => {
        const next = Object.create(null) as Record<string, DockerContainerStats>;
        Object.assign(next, previous);
        for (const sample of batch) {
          next[sample.id] = sample;
          // Older Docker versions can report the name instead of the ID.
          if (sample.name) next[sample.name] = sample;
        }
        return next;
      });
    };
    const onEvent = (event: StatsEvent) => {
      if (disposed) return;
      if (event.type === "error") {
        // The stream died before its first sample; show why instead of
        // silently keeping stale numbers.
        setStatsError(event.data);
        return;
      }
      setStatsError(null);
      pending.set(event.data.id, event.data);
      if (flushTimer === null) {
        flushTimer = window.setTimeout(flush, 150);
      }
    };

    setStatsError(null);
    dockerService.startStats(statsDistro, session, onEvent).catch((error) => {
      // Stats are supplementary; keep showing the last successful sample.
      if (!disposed) console.error("[docker] stats stream failed", error);
    });
    return () => {
      disposed = true;
      if (flushTimer !== null) window.clearTimeout(flushTimer);
      void dockerService.stopStats(statsDistro, session).catch(() => undefined);
    };
  }, [statsDistro]);

  // Drop cached samples of containers that are no longer running, so a
  // restarted container never flashes its pre-stop CPU/memory numbers and the
  // map cannot grow unbounded.
  useEffect(() => {
    setStatsByContainer((previous) => {
      const live = new Set<string>();
      for (const container of containers) {
        if (container.running) {
          live.add(container.id);
          live.add(container.name);
        }
      }
      const keys = Object.keys(previous);
      if (keys.every((key) => live.has(key))) return previous;
      const next = Object.create(null) as Record<string, DockerContainerStats>;
      for (const key of keys) {
        if (live.has(key)) next[key] = previous[key];
      }
      return next;
    });
  }, [containers]);

  const busy = loading || Boolean(pendingAction);
  const distroUnavailable = distroRunning && engine !== null && !engine.available;
  const distroNotRunning = distro !== null && !distroRunning && !distroListLoading;

  const engineBadge = useMemo(() => {
    if (!distro) {
      return { dot: "status-dot status-dot-stopped", label: t("engine.noDistro") };
    }
    if (!distroRunning) {
      return { dot: "status-dot status-dot-stopped", label: t("errorKind.distroNotRunning") };
    }
    if (!engine) {
      return { dot: "status-dot status-dot-warning animate-pulse", label: t("engine.checking") };
    }
    if (engine.available) {
      return {
        dot: "status-dot status-dot-running",
        label: t("engine.connected", { version: engine.serverVersion ?? "?" }),
      };
    }
    return {
      dot: "status-dot status-dot-error",
      label: t(`errorKind.${engine.error?.kind ?? "commandFailed"}`),
    };
  }, [distro, distroRunning, engine, t]);

  // Load logs when the modal opens, the tail size changes, or the distro changes.
  useEffect(() => {
    if (!logsTarget || logsTarget.distro !== distro) {
      setLogsLoading(false);
      return;
    }
    let cancelled = false;
    setLogsLoading(true);
    setLogsError(null);
    dockerService
      .containerLogs(logsTarget.distro, logsTarget.container.id, logsTail)
      .then((data) => {
        if (!cancelled) setLogsData(data);
      })
      .catch((raw) => {
        if (!cancelled) setLogsError(normalizeDockerError(raw));
      })
      .finally(() => {
        if (!cancelled) setLogsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [distro, logsTarget, logsTail]);

  const openLogs = useCallback((container: DockerContainer) => {
    const current = useDockerStore.getState().distro;
    if (!current) return;
    setLogsData(null);
    setLogsError(null);
    setLogsLoading(true);
    setLogsTarget({ distro: current, container });
  }, []);

  const closeLogs = useCallback(() => {
    setLogsLoading(false);
    setLogsTarget(null);
  }, []);

  const askConfirm = useCallback((targetDistro: string, state: Omit<ConfirmState, "distro">) => {
    if (!targetDistro || useDockerStore.getState().distro !== targetDistro) return;
    setConfirm({ ...state, distro: targetDistro });
  }, []);

  const doContainerAction = useCallback(
    async (targetDistro: string, container: DockerContainer, action: ContainerActionName) => {
      await containerAction(targetDistro, container.id, action);
    },
    [containerAction],
  );

  const confirmContainerAction = useCallback(
    (targetDistro: string, container: DockerContainer, action: ContainerActionName) => {
      if (action === "remove") {
        askConfirm(targetDistro, {
          title: t("containers.deleteTitle"),
          message: t("containers.deleteMessage", { name: container.name }),
          confirmLabel: t("action.delete"),
          danger: true,
          onConfirm: (dialogDistro) => {
            setConfirm(null);
            void doContainerAction(dialogDistro, container, "remove");
          },
        });
        return;
      }
      void doContainerAction(targetDistro, container, action);
    },
    [askConfirm, doContainerAction, t],
  );

  const tabCounts: Record<DockerTab, number> = {
    containers: containers.length,
    images: images.length,
    volumes: volumes.length,
    networks: networks.length,
  };

  const tabIcon: Record<DockerTab, ReactNode> = {
    containers: <ContainerIcon size="sm" />,
    images: <GridIcon size="sm" />,
    volumes: <FolderIcon size="sm" />,
    networks: <NetworkIcon size="sm" />,
  };

  const renderTabBar = () => (
    <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
      <div
        className="flex items-center gap-1 p-1 bg-theme-bg-tertiary/50 rounded-lg border border-theme-border-primary"
        data-testid="docker-tabs"
        role="tablist"
      >
        {TAB_IDS.map((id) => {
          const selected = tab === id;
          return (
            <button
              key={id}
              role="tab"
              aria-selected={selected}
              onClick={() => setTab(id)}
              data-testid={`docker-tab-${id}`}
              className={`flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-md transition-all border ${
                selected
                  ? "bg-theme-accent-primary/20 text-theme-accent-primary border-theme-accent-primary/30"
                  : "border-transparent text-theme-text-muted hover:text-theme-text-secondary hover:bg-theme-bg-hover"
              }`}
            >
              {tabIcon[id]}
              {t(`tab.${id}`)}
              <span className="text-[10px] font-mono opacity-70">{tabCounts[id]}</span>
            </button>
          );
        })}
      </div>

      <div className="flex items-center gap-2">
        {tab === "images" && (
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() =>
              askConfirm(distro ?? "", {
                title: t("images.pruneTitle"),
                message: t("images.pruneMessage"),
                confirmLabel: t("images.prune"),
                onConfirm: (dialogDistro) => {
                  setConfirm(null);
                  void pruneImages(dialogDistro);
                },
              })
            }
          >
            {t("images.prune")}
          </Button>
        )}
        {tab === "volumes" && (
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() =>
              askConfirm(distro ?? "", {
                title: t("volumes.pruneTitle"),
                message: t("volumes.pruneMessage"),
                confirmLabel: t("volumes.prune"),
                onConfirm: (dialogDistro) => {
                  setConfirm(null);
                  void pruneVolumes(dialogDistro);
                },
              })
            }
          >
            {t("volumes.prune")}
          </Button>
        )}
      </div>
    </div>
  );

  const renderContainers = () => {
    if (!distro) return null;
    if (containers.length === 0) {
      return (
        <div className="module-card p-8 text-center text-sm text-theme-text-muted">
          {loading ? <LoadingSpinner size="md" label={t("loading")} /> : t("containers.empty")}
        </div>
      );
    }
    return (
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {containers.map((container) => (
          <ContainerCard
            key={container.id}
            container={container}
            busy={busy}
            stats={statsFor(statsByContainer, container)}
            onAction={(action) => confirmContainerAction(distro, container, action)}
            onLogs={() => openLogs(container)}
            t={t}
            locale={i18n.language}
          />
        ))}
      </div>
    );
  };

  const renderImages = () => {
    if (!distro) return null;
    if (images.length === 0) {
      return (
        <div className="module-card p-8 text-center text-sm text-theme-text-muted">
          {loading ? <LoadingSpinner size="md" label={t("loading")} /> : t("images.empty")}
        </div>
      );
    }
    return (
      <div className="module-card overflow-hidden">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left data-label border-b border-theme-border-primary">
              <th className="px-4 py-3 font-normal">{t("column.name")}</th>
              <th className="px-4 py-3 font-normal">{t("column.id")}</th>
              <th className="px-4 py-3 font-normal">{t("column.size")}</th>
              <th className="px-4 py-3 font-normal">{t("column.created")}</th>
              <th className="px-4 py-3 font-normal text-right">{t("column.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {images.map((image) => (
              <ImageRow
                key={`${image.id}-${image.repoTags[0] ?? "none"}`}
                image={image}
                busy={busy}
                t={t}
                locale={i18n.language}
                onDelete={() =>
                  askConfirm(distro ?? "", {
                    title: t("images.deleteTitle"),
                    message:
                      t("images.deleteMessage", {
                        name:
                          image.repoTags.length > 0
                            ? image.repoTags.join(", ")
                            : shortId(image.id),
                      }) +
                      (image.repoTags.length > 1 ? `\n${t("images.deleteAllTags")}` : ""),
                    confirmLabel: t("action.delete"),
                    danger: true,
                    onConfirm: (dialogDistro) => {
                      setConfirm(null);
                      // Force only when the image has several tags; the
                      // confirmation lists them all.
                      void removeImage(dialogDistro, image.id, image.repoTags.length > 1);
                    },
                  })
                }
              />
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  const renderVolumes = () => {
    if (!distro) return null;
    if (volumes.length === 0) {
      return (
        <div className="module-card p-8 text-center text-sm text-theme-text-muted">
          {loading ? <LoadingSpinner size="md" label={t("loading")} /> : t("volumes.empty")}
        </div>
      );
    }
    return (
      <div className="grid gap-3">
        {volumes.map((volume) => (
          <VolumeRow
            key={volume.name}
            volume={volume}
            busy={busy}
            t={t}
            locale={i18n.language}
            onDelete={() =>
              askConfirm(distro ?? "", {
                title: t("volumes.deleteTitle"),
                message: t("volumes.deleteMessage", { name: volume.name }),
                confirmLabel: t("action.delete"),
                danger: true,
                onConfirm: (dialogDistro) => {
                  setConfirm(null);
                  void removeVolume(dialogDistro, volume.name);
                },
              })
            }
          />
        ))}
      </div>
    );
  };

  const renderNetworks = () => {
    if (!distro) return null;
    if (networks.length === 0) {
      return (
        <div className="module-card p-8 text-center text-sm text-theme-text-muted">
          {loading ? <LoadingSpinner size="md" label={t("loading")} /> : t("networks.empty")}
        </div>
      );
    }
    return (
      <div className="grid gap-3">
        {networks.map((network) => (
          <NetworkRow
            key={network.id}
            network={network}
            busy={busy}
            t={t}
            locale={i18n.language}
            onDelete={() =>
              askConfirm(distro ?? "", {
                title: t("networks.deleteTitle"),
                message: t("networks.deleteMessage", { name: network.name }),
                confirmLabel: t("action.delete"),
                danger: true,
                onConfirm: (dialogDistro) => {
                  setConfirm(null);
                  void removeNetwork(dialogDistro, network.id);
                },
              })
            }
          />
        ))}
      </div>
    );
  };

  const logsText = logsData
    ? [
        logsData.stdout.trim() ? logsData.stdout.trimEnd() : "",
        logsData.stderr.trim() ? `[stderr]\n${logsData.stderr.trimEnd()}` : "",
      ]
        .filter(Boolean)
        .join("\n")
    : "";

  return (
    <div className="flex flex-1 min-h-0 flex-col bg-theme-bg-primary text-theme-text-primary">
      {/* Page header */}
      <header className="flex items-center justify-between gap-4 px-6 py-4 border-b border-theme-border-primary bg-theme-bg-secondary/80 backdrop-blur relative">
        <div className="flex items-center gap-3 min-w-0">
          <div className="p-2 rounded-lg bg-theme-accent-primary/15 text-theme-accent-primary">
            <ContainerIcon size="md" />
          </div>
          <div className="min-w-0">
            <h1 className="text-lg font-semibold leading-tight">{t("title")}</h1>
            <p className="text-xs text-theme-text-muted truncate">{t("subtitle")}</p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <label htmlFor="docker-distro" className="data-label hidden sm:inline">
              {t("distro")}
            </label>
            <select
              id="docker-distro"
              data-testid="docker-distro-select"
              value={distro ?? ""}
              onChange={(event) => selectDistro(event.target.value || null)}
              className="bg-theme-bg-tertiary border border-theme-border-secondary rounded-md px-2.5 py-1.5 text-sm text-theme-text-primary focus:outline-none focus:border-theme-border-accent"
            >
              {runningDistros.length === 0 && !distro && (
                <option value="">{t("noRunningDistro")}</option>
              )}
              {runningDistros.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
              {distro && !runningDistros.includes(distro) && (
                <option key={distro} value={distro}>
                  {distro}
                </option>
              )}
            </select>
          </div>

          <span
            className="hidden md:inline-flex items-center gap-2 px-2.5 py-1.5 rounded-md bg-theme-bg-tertiary border border-theme-border-primary text-[11px] font-mono text-theme-text-secondary"
            title={engineBadge.label}
            data-testid="docker-engine-badge"
          >
            <span className={engineBadge.dot} />
            <span className="max-w-[180px] truncate">{engineBadge.label}</span>
          </span>

          <Button
            variant="secondary"
            size="sm"
            data-testid="docker-refresh-button"
            disabled={busy || !distro}
            onClick={() => void refresh()}
            icon={<RefreshIcon size="sm" className={loading ? "animate-spin" : ""} />}
          >
            {t("refresh")}
          </Button>
        </div>

        <div className="absolute bottom-0 left-0 right-0 h-px bg-gradient-to-r from-transparent via-[#f97316]/30 to-transparent" />
      </header>

      <main className="flex-1 overflow-auto px-6 py-5">
        {/* Notifications raised while on this page (e.g. prune results) */}
        {notifications.map((notification) => (
          <NotificationBanner
            key={notification.id}
            type={notification.type}
            title={notification.title}
            message={notification.message}
            autoDismiss={notification.autoDismiss}
            onDismiss={() => removeNotification(notification.id)}
          />
        ))}

        {/* Action / refresh error */}
        {error && (
          <div
            className="mb-4 flex items-start gap-3 rounded-lg border border-theme-status-error/40 bg-theme-status-error/10 px-4 py-3"
            role="alert"
            data-testid="docker-error"
          >
            <ErrorCircleIcon size="md" className="text-theme-status-error mt-0.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-mono uppercase tracking-wider text-theme-status-error">
                {t(`errorKind.${error.kind}`)}
              </p>
              <p className="mt-1 text-sm text-theme-text-secondary break-words">{error.message}</p>
            </div>
            <IconButton
              icon={<CloseIcon size="sm" />}
              label={t("dismiss")}
              variant="ghost"
              size="sm"
              onClick={clearError}
            />
          </div>
        )}

        {/* Distro list is still loading */}
        {distributions.length === 0 && distroListLoading && (
          <div className="flex items-center justify-center py-16">
            <LoadingSpinner size="md" label={t("loading")} />
          </div>
        )}

        {/* Selected distro is not running */}
        {distroNotRunning && (
          <div className="module-card p-8 max-w-2xl mx-auto mt-8" data-testid="docker-distro-stopped">
            <div className="flex items-start gap-3">
              <WarningIcon size="lg" className="text-theme-status-warning shrink-0 mt-0.5" />
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-theme-text-primary">
                  {t("errorKind.distroNotRunning")}
                </h2>
                <p className="mt-1 text-xs text-theme-text-secondary break-words">
                  {t("hint.distroNotRunning", { distro: distro ?? "" })}
                </p>
              </div>
            </div>
          </div>
        )}

        {/* No running distro */}
        {!distro && !distroListLoading && (
          <div className="module-card p-10 text-center max-w-xl mx-auto mt-10" data-testid="docker-empty-distro">
            <ContainerIcon size="xl" className="mx-auto text-theme-text-muted mb-3" />
            <h2 className="text-sm font-semibold text-theme-text-primary mb-1">
              {t("empty.noDistroTitle")}
            </h2>
            <p className="text-xs text-theme-text-muted">{t("empty.noDistroHint")}</p>
          </div>
        )}

        {/* Engine not available */}
        {distroRunning && distroUnavailable && (
          <div className="module-card p-8 max-w-2xl mx-auto mt-8" data-testid="docker-unavailable">
            <div className="flex items-start gap-3">
              <WarningIcon size="lg" className="text-theme-status-warning shrink-0 mt-0.5" />
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-theme-text-primary">
                  {t(`errorKind.${engine?.error?.kind ?? "commandFailed"}`)}
                </h2>
                <p className="mt-1 text-xs text-theme-text-secondary break-words">
                  {engine?.error?.message ?? t("engine.unavailable")}
                </p>
                <div className="mt-3 rounded-md bg-theme-bg-primary border border-theme-border-primary px-3 py-2 font-mono text-[11px] text-theme-text-muted">
                  {t(`hint.${engine?.error?.kind ?? "commandFailed"}`)}
                </div>
                {distro && (
                  <SetupCommands
                    distro={distro}
                    distroId={distroId}
                    kind={engine?.error?.kind ?? "commandFailed"}
                  />
                )}
              </div>
            </div>
          </div>
        )}

        {/* Loading the first snapshot for the running distro */}
        {distroRunning && !engine && (
          <div className="flex items-center justify-center py-16">
            <LoadingSpinner size="md" label={t("loading")} />
          </div>
        )}

        {/* Ready */}
        {distroRunning && engine?.available && (
          <div data-testid="docker-content">
            {/* One list failed while the others answered: show what is missing
                instead of pretending the tab is empty. */}
            {snapshotErrors.length > 0 && (
              <div
                className="mb-3 flex items-start gap-2 rounded-md border border-theme-status-warning/40 bg-theme-status-warning/10 px-3 py-2 text-xs"
                role="status"
                data-testid="docker-partial-warning"
              >
                <WarningIcon size="sm" className="text-theme-status-warning shrink-0 mt-0.5" />
                <ul className="min-w-0 space-y-1">
                  {snapshotErrors.map((listError) => (
                    <li key={`${listError.kind}:${listError.message}`} className="break-words">
                      <span className="font-mono uppercase tracking-wider text-theme-status-warning">
                        {t(`errorKind.${listError.kind}`)}
                      </span>
                      <span className="ml-2 text-theme-text-secondary">{listError.message}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {renderTabBar()}
            {tab === "containers" && statsError && (
              <div
                className="mb-3 flex items-start gap-2 rounded-md border border-theme-status-warning/40 bg-theme-status-warning/10 px-3 py-2 text-xs"
                role="status"
                data-testid="docker-stats-error"
              >
                <WarningIcon size="sm" className="text-theme-status-warning shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <span className="font-mono uppercase tracking-wider text-theme-status-warning">
                    {t(`errorKind.${statsError.kind}`)}
                  </span>
                  <span className="ml-2 text-theme-text-secondary break-words">
                    {statsError.message}
                  </span>
                </div>
              </div>
            )}
            {tab === "containers" && renderContainers()}
            {tab === "images" && renderImages()}
            {tab === "volumes" && renderVolumes()}
            {tab === "networks" && renderNetworks()}
          </div>
        )}
      </main>

      <Modal
        isOpen={Boolean(logsTarget)}
        onClose={closeLogs}
        size="lg"
        labelledBy="docker-logs-title"
      >
        <div className="p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2
              id="docker-logs-title"
              className="flex items-center gap-2 text-sm font-semibold text-theme-text-primary"
            >
              <TerminalIcon size="sm" />
              {logsTarget ? t("logs.title", { name: logsTarget.container.name }) : ""}
            </h2>
            <IconButton
              icon={<CloseIcon size="sm" />}
              label={t("close")}
              variant="ghost"
              size="sm"
              onClick={closeLogs}
            />
          </div>

          <div className="flex items-center gap-3">
            <label htmlFor="docker-log-tail" className="data-label">
              {t("logs.tail")}
            </label>
            <select
              id="docker-log-tail"
              value={logsTail}
              onChange={(event) => {
                setLogsLoading(true);
                setLogsTail(Number(event.target.value));
              }}
              className="bg-theme-bg-tertiary border border-theme-border-secondary rounded-md px-2 py-1 text-xs text-theme-text-primary focus:outline-none focus:border-theme-border-accent"
            >
              {[100, 200, 500, 1000, 2000].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </div>

          {logsError ? (
            <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs text-theme-text-secondary">
              <span className="font-mono uppercase text-theme-status-error mr-2">
                {t(`errorKind.${logsError.kind}`)}
              </span>
              {logsError.message}
            </div>
          ) : logsLoading ? (
            <div className="flex items-center justify-center py-12">
              <LoadingSpinner size="md" label={t("loading")} />
            </div>
          ) : logsText ? (
            <pre
              className="font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all bg-theme-bg-primary border border-theme-border-primary rounded-lg p-3 max-h-[55vh] overflow-auto text-theme-text-secondary"
              data-testid="docker-logs-output"
            >
              {logsText}
            </pre>
          ) : (
            <p className="py-10 text-center text-xs text-theme-text-muted">{t("logs.empty")}</p>
          )}
        </div>
      </Modal>

      <ConfirmDialog
        isOpen={Boolean(confirm)}
        title={confirm?.title ?? ""}
        message={confirm?.message ?? ""}
        confirmLabel={confirm?.confirmLabel ?? ""}
        danger={confirm?.danger}
        onConfirm={() => {
          if (!confirm) return;
          const target = confirm.distro;
          setConfirm(null);
          // The selection changed since the dialog opened: never apply the
          // action to the newly active distro.
          if (!target || useDockerStore.getState().distro !== target) return;
          confirm.onConfirm(target);
        }}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}

interface RowCommon {
  busy: boolean;
  t: TFunction;
  locale: string;
}

function ContainerCard({
  container,
  busy,
  stats,
  onAction,
  onLogs,
  t,
}: RowCommon & {
  container: DockerContainer;
  stats?: DockerContainerStats;
  onAction: (action: ContainerActionName) => void;
  onLogs: () => void;
}) {
  const kind = coreStateKind(container.state);
  const dotClass =
    kind === "running"
      ? "status-dot status-dot-running"
      : kind === "paused" || kind === "restarting"
        ? "status-dot status-dot-warning"
        : "status-dot status-dot-stopped";
  const stateLabel = ["running", "paused", "exited", "created", "restarting", "dead"].includes(
    container.state,
  )
    ? t(`state.${container.state}` as string)
    : container.state;
  const healthText =
    container.health && container.health !== "none"
      ? translateHealth(t, container.health)
      : null;

  const compose = container.composeProject
    ? `${container.composeProject}${container.composeService ? ` / ${container.composeService}` : ""}`
    : null;

  return (
    <div className="module-card p-4 flex flex-col gap-3" data-testid={`docker-container-${container.name}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <span className={dotClass} />
          <h3 className="text-sm font-semibold text-theme-text-primary truncate" title={container.name}>
            {container.name || shortId(container.id)}
          </h3>
        </div>
        <span
          className={`${
            kind === "running"
              ? "badge-online"
              : kind === "paused" || kind === "restarting"
                ? "badge-accent"
                : "badge-offline"
          } shrink-0`}
        >
          {healthText ? `${stateLabel} · ${healthText}` : stateLabel}
        </span>
      </div>

      <div className="min-w-0 space-y-1">
        <p className="text-xs font-mono text-theme-text-secondary truncate" title={container.image}>
          {container.image}
        </p>
        <p className="text-[10px] font-mono text-theme-text-muted">
          {shortId(container.id)}
          {compose && <span className="ml-2 badge-accent">{compose}</span>}
        </p>
      </div>

      <div className="flex flex-wrap gap-1.5 min-h-[1.5rem]">
        {container.ports.length === 0 ? (
          <span className="text-[10px] text-theme-text-muted">{t("containers.noPorts")}</span>
        ) : (
          container.ports.map((port) => (
            <span
              key={`${container.id}-${port.containerPort}-${port.hostIp ?? ""}-${port.hostPort ?? ""}`}
              className="px-1.5 py-0.5 rounded border border-theme-border-secondary bg-theme-bg-tertiary text-[10px] font-mono text-theme-text-secondary"
            >
              {portLabel(port)}
            </span>
          ))
        )}
      </div>

      {container.running && (
        <div className="grid grid-cols-2 gap-3">
          <StatBar
            label={t("stats.cpu")}
            valueText={stats ? `${stats.cpuPercent.toFixed(1)}%` : "—"}
            percent={stats ? stats.cpuPercent : null}
            barClassName="bg-theme-status-warning"
          />
          <StatBar
            label={t("stats.memory")}
            valueText={
              stats
                ? `${formatBytes(stats.memoryUsed)} / ${formatBytes(stats.memoryLimit)} · ${stats.memoryPercent.toFixed(1)}%`
                : "—"
            }
            percent={stats ? stats.memoryPercent : null}
            barClassName="bg-theme-accent-primary"
          />
        </div>
      )}

      <div className="mt-auto flex items-center gap-1.5 border-t border-theme-border-primary pt-3">
        {kind === "running" || kind === "restarting" ? (
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => onAction("stop")}
            icon={<StopIcon size="sm" />}
            data-testid={`container-stop-${container.name}`}
          >
            {t("action.stop")}
          </Button>
        ) : kind === "paused" ? (
          <Button
            variant="success"
            size="sm"
            disabled={busy}
            onClick={() => onAction("unpause")}
            icon={<PlayIcon size="sm" />}
            data-testid={`container-unpause-${container.name}`}
          >
            {t("action.unpause")}
          </Button>
        ) : (
          <Button
            variant="success"
            size="sm"
            disabled={busy}
            onClick={() => onAction("start")}
            icon={<PlayIcon size="sm" />}
            data-testid={`container-start-${container.name}`}
          >
            {t("action.start")}
          </Button>
        )}
        {kind !== "paused" && (
          <IconButton
            icon={<ResetIcon size="sm" />}
            label={t("action.restart")}
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => onAction("restart")}
            data-testid={`container-restart-${container.name}`}
          />
        )}
        <IconButton
          icon={<TerminalIcon size="sm" />}
          label={t("action.logs")}
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={onLogs}
          data-testid={`container-logs-${container.name}`}
        />
        <IconButton
          icon={<TrashIcon size="sm" />}
          label={t("action.delete")}
          variant="ghost"
          colorScheme="red"
          size="sm"
          disabled={busy}
          onClick={() => onAction("remove")}
          data-testid={`container-delete-${container.name}`}
        />
      </div>
    </div>
  );
}

function ImageRow({
  image,
  busy,
  t,
  locale,
  onDelete,
}: RowCommon & { image: DockerImage; onDelete: () => void }) {
  return (
    <tr className="border-b border-theme-border-primary/60 last:border-b-0 hover:bg-theme-bg-hover/40">
      <td className="px-4 py-3">
        {image.repoTags.length > 0 ? (
          <span className="flex flex-wrap gap-x-2 gap-y-1">
            {image.repoTags.map((tag) => (
              <span key={tag} className="font-mono text-theme-text-primary">
                {tag}
              </span>
            ))}
          </span>
        ) : (
          <span className="badge-offline">{t("images.dangling")}</span>
        )}
      </td>
      <td className="px-4 py-3 font-mono text-theme-text-muted">{shortId(image.id)}</td>
      <td className="px-4 py-3 font-mono text-theme-text-secondary">{formatBytes(image.size)}</td>
      <td className="px-4 py-3 text-theme-text-muted">{formatDate(image.created, locale)}</td>
      <td className="px-4 py-3 text-right">
        <IconButton
          icon={<TrashIcon size="sm" />}
          label={t("action.delete")}
          variant="ghost"
          colorScheme="red"
          size="sm"
          disabled={busy}
          onClick={onDelete}
          data-testid={`image-delete-${shortId(image.id)}`}
        />
      </td>
    </tr>
  );
}

function VolumeRow({
  volume,
  busy,
  t,
  locale,
  onDelete,
}: RowCommon & { volume: DockerVolume; onDelete: () => void }) {
  return (
    <div className="module-card px-4 py-3 flex items-center justify-between gap-4">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <FolderIcon size="sm" className="text-theme-text-muted shrink-0" />
          <span className="font-mono text-sm text-theme-text-primary truncate" title={volume.name}>
            {volume.name}
          </span>
          <span className="badge-accent">{volume.driver}</span>
          <span className="badge-offline">{volume.scope}</span>
        </div>
        <p
          className="mt-1 text-[11px] font-mono text-theme-text-muted truncate"
          title={volume.mountpoint}
        >
          {volume.mountpoint}
        </p>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <span className="text-[10px] text-theme-text-muted hidden lg:inline">
          {formatDate(volume.createdAt, locale)}
        </span>
        <IconButton
          icon={<TrashIcon size="sm" />}
          label={t("action.delete")}
          variant="ghost"
          colorScheme="red"
          size="sm"
          disabled={busy}
          onClick={onDelete}
          data-testid={`volume-delete-${volume.name}`}
        />
      </div>
    </div>
  );
}

function NetworkRow({
  network,
  busy,
  t,
  onDelete,
}: RowCommon & { network: DockerNetwork; onDelete: () => void }) {
  const builtin = BUILTIN_NETWORKS.has(network.name);
  const attached = network.containers.map((c) => c.name || shortId(c.id)).join(", ");
  return (
    <div className="module-card px-4 py-3 flex items-center justify-between gap-4">
      <div className="min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <NetworkIcon size="sm" className="text-theme-text-muted shrink-0" />
          <span className="font-mono text-sm text-theme-text-primary truncate" title={network.name}>
            {network.name}
          </span>
          <span className="badge-accent">{network.driver}</span>
          <span className="badge-offline">{network.scope}</span>
          {network.internal && <span className="badge-offline">{t("networks.internal")}</span>}
        </div>
        <p className="mt-1 text-[11px] text-theme-text-muted truncate" title={attached}>
          {attached || t("networks.noContainers")}
        </p>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <IconButton
          icon={<TrashIcon size="sm" />}
          label={builtin ? t("networks.builtin") : t("action.delete")}
          variant="ghost"
          colorScheme="red"
          size="sm"
          disabled={busy || builtin}
          onClick={onDelete}
          data-testid={`network-delete-${network.name}`}
        />
      </div>
    </div>
  );
}
function StatBar({
  label,
  valueText,
  percent,
  barClassName,
}: {
  label: string;
  valueText: string;
  percent: number | null;
  barClassName: string;
}) {
  const width = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2">
        <span className="data-label">{label}</span>
        <span
          className="truncate font-mono text-[10px] text-theme-text-secondary"
          title={valueText}
        >
          {valueText}
        </span>
      </div>
      <div className="mt-1 h-1 overflow-hidden rounded-full bg-theme-bg-tertiary">
        <div
          className={`h-full rounded-full transition-all duration-500 ${barClassName}`}
          style={{ width: `${width}%` }}
        />
      </div>
    </div>
  );
}
