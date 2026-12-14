import { useEffect, useState } from "react";

const storageKey = "agent-console-appearance-v3";
const previousStorageKey = "agent-console-appearance-v2";
export function useAppearance() {
  const [theme, setTheme] = useState("dark");
  const [accent, setAccent] = useState("neutral");
  const [ready, setReady] = useState(false);
  useEffect(() => {
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved) {
        const value = JSON.parse(saved) as { theme?: string; accent?: string };
        if (value.theme === "light" || value.theme === "dark") setTheme(value.theme);
        if (value.accent === "neutral" || value.accent === "violet" || value.accent === "blue")
          setAccent(value.accent);
      } else {
        const legacy = localStorage.getItem(previousStorageKey);
        if (legacy) {
          const value = JSON.parse(legacy) as { theme?: string };
          if (value.theme === "light" || value.theme === "dark") setTheme(value.theme);
        }
      }
    } catch {
      /* Preferences are optional; defaults remain usable. */
    }
    setReady(true);
  }, []);
  useEffect(() => {
    if (!ready) return;
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.accent = accent;
    try {
      localStorage.setItem(storageKey, JSON.stringify({ theme, accent }));
    } catch {
      /* Continue without storage. */
    }
  }, [theme, accent, ready]);
  return { theme, accent, setTheme, setAccent };
}
