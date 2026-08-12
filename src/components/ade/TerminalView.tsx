import { useEffect, useRef } from "react";
import "@xterm/xterm/css/xterm.css";
import {
  getJobForPane,
  isDesktopHost,
  ptyResize,
  ptyWrite,
  subscribeHostEvents,
} from "../../lib/agent-bridge";
// Type-only imports: erased at compile time. The runtime imports MUST stay
// dynamic inside useEffect below — see the SSR note on the component.
import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";

/**
 * Real terminal surface for a pane: renders base64 `pty_output` bytes from the
 * Rust host and forwards keystrokes/resizes back. Web preview shows banner +
 * an honest note (no PTY).
 *
 * SSR-SAFETY (do not regress): `@xterm/xterm` and `@xterm/addon-fit` ship
 * CommonJS entry points, and xterm requires a real DOM. A static named import
 * (`import { Terminal } from "@xterm/xterm"`) crashes TanStack Start's SSR
 * module-runner with "Named export 'Terminal' not found" and takes down the
 * whole fleet route — that was the "demo not loading" outage of 2026-08-06.
 * Both packages are therefore loaded with dynamic `import()` inside useEffect
 * so they never enter the server module graph. Keep it that way.
 */
export function TerminalView({
  paneId,
  banner,
  fontSize = 11,
  wrapCode = true,
}: {
  paneId: string;
  banner: string[];
  fontSize?: number;
  wrapCode?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const bannerRef = useRef(banner);
  bannerRef.current = banner;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let disposed = false;
    let cleanup: (() => void) | null = null;

    void (async () => {
      // Dynamic import keeps CJS xterm out of the SSR module graph entirely.
      const [{ Terminal: XTerm }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
      ]);
      if (disposed) return;

      const term: Terminal = new XTerm({
        fontSize,
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        cursorBlink: true,
        cursorInactiveStyle: "outline",
        convertEol: wrapCode,
        scrollback: wrapCode ? 2000 : 8000,
        // allowTransparency removed — @xterm/xterm v6 dropped the option and the
        // previous rgba background rendered as solid black in the light skin.
        theme: {
          background: "#0b0e14",
          foreground: "#d5dce4",
          cursor: "#22d3ee",
        },
      });
      const fit: FitAddon = new FitAddon();
      term.loadAddon(fit);
      try {
        term.open(el);
      } catch (err) {
        // xterm can throw when the container is 0×0 or renderers fail. Show the
        // attach banner as plain text instead of taking the whole pane grid down.
        el.textContent = bannerRef.current.join("\n");
        console.error("[TerminalView] xterm failed to open", err);
        return;
      }
      try {
        fit.fit();
      } catch {
        /* hidden pane */
      }
      for (const line of bannerRef.current) {
        term.writeln(line || " ");
      }
      if (!isDesktopHost()) {
        // Plain theme-fg text — escapes like \x1b[90m wash out against #0b0e14 in
        // the light skin, so we let the line inherit the configured foreground.
        term.writeln("[web preview — no PTY; lifecycle mocked]");
      }

      const decoder = new TextDecoder("utf-8");
      const unsub = subscribeHostEvents((ev) => {
        if (ev.paneId !== paneId) return;
        if (ev.kind === "spawn_running") {
          // First real size push once the PTY job exists.
          void ptyResize(paneId, term.cols, term.rows);
          return;
        }
        if (ev.kind !== "pty_output" || !ev.data) return;
        let bin: string;
        try {
          bin = atob(ev.data);
        } catch {
          return; // malformed base64 from host must not kill the listener loop
        }
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        term.write(decoder.decode(bytes, { stream: true }));
      });

      const dataDisp = term.onData((d) => {
        void ptyWrite(paneId, d, false);
      });

      const ro = new ResizeObserver(() => {
        try {
          fit.fit();
        } catch {
          return;
        }
        // Skip resize invokes until the backend job exists.
        if (!getJobForPane(paneId)) return;
        void ptyResize(paneId, term.cols, term.rows);
      });
      ro.observe(el);

      cleanup = () => {
        ro.disconnect();
        dataDisp.dispose();
        unsub();
        term.dispose();
      };
    })();

    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [paneId, fontSize, wrapCode]);

  return (
    <div
      ref={ref}
      className="h-full min-h-0 w-full overflow-hidden px-1.5 py-1"
      onClick={(e) => e.stopPropagation()}
    />
  );
}
