import { useEffect, useRef } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { applyLanguage, type SupportedLanguage } from "../i18n";
import { useSettingsStore } from "../store/settingsStore";
import { debug } from "../utils/logger";

function broadcastLanguage(language: SupportedLanguage): void {
  try {
    const pending = emit("language-changed", language);
    if (pending && typeof pending.catch === "function") {
      pending.catch(() => undefined);
    }
  } catch {
    // The event API is unavailable (e.g. unit tests); the local window still
    // applies the language.
  }
}

interface LocaleSyncOptions {
  /** Load the settings here when this window never rendered App (Docker window). */
  ensureSettings?: boolean;
}

/**
 * Keeps i18next in sync with the persisted locale setting in this window and
 * follows language changes made in any other WSL UI window.
 */
export function useLocaleSync(options?: LocaleSyncOptions): void {
  const hasLoaded = useSettingsStore((s) => s.hasLoaded);
  const locale = useSettingsStore((s) => s.settings.locale);
  const applied = useRef<string | null>(null);
  const ensureSettings = options?.ensureSettings ?? false;

  useEffect(() => {
    if (!ensureSettings) return;
    const store = useSettingsStore.getState();
    if (!store.hasLoaded) {
      void store.loadSettings();
    }
  }, [ensureSettings]);

  // Apply the language cached by another window immediately, so the first
  // frame does not flash the browser default language.
  useEffect(() => {
    const cached = localStorage.getItem("wsl-ui-language");
    if (!cached) return;
    let cancelled = false;
    void applyLanguage(cached).then((target) => {
      if (!cancelled) applied.current = target;
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Apply the persisted locale setting and broadcast it to other windows.
  useEffect(() => {
    if (!hasLoaded) return;
    let cancelled = false;
    void applyLanguage(locale).then((target) => {
      if (cancelled) return;
      applied.current = target;
      debug(`[locale] applied ${target} (setting=${locale ?? "auto"})`);
      broadcastLanguage(target);
    });
    return () => {
      cancelled = true;
    };
  }, [hasLoaded, locale]);

  // Follow language changes made in another window.
  useEffect(() => {
    const unlisten = listen<string>("language-changed", (event) => {
      const target = event.payload;
      if (!target || target === applied.current) return;
      void applyLanguage(target).then((appliedTarget) => {
        applied.current = appliedTarget;
      });
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);
}