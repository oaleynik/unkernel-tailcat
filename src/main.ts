import "./style.css";
import { FitAddon, init as initGhostty, Terminal, type ITheme } from "ghostty-web";
import {
  ConsoleRouter,
  DEFAULT_WISP_SERVERS,
  MemoryFs,
  checkSupport,
  createKernel,
  resetDataDisk,
  webCpuBlocker,
  wispBackend,
  type BootProgress,
  type CreateKernelOptions,
  type KernelHandle,
  type NetBackend,
} from "unkernel/web";
import { createTailcatBackend } from "./tailcat-net.ts";

// Official Tokyo Night palette (matching Ghostty's built-in TokyoNight theme)
const TOKYO_NIGHT_THEME: ITheme = {
  background: "#1a1b26",
  foreground: "#c0caf5",
  cursor: "#c0caf5",
  cursorAccent: "#1a1b26",
  selectionBackground: "#33467c",
  selectionForeground: "#c0caf5",
  black: "#15161e",
  red: "#f7768e",
  green: "#9ece6a",
  yellow: "#e0af68",
  blue: "#7aa2f7",
  magenta: "#bb9af7",
  cyan: "#7dcfff",
  white: "#a9b1d6",
  brightBlack: "#414868",
  brightRed: "#f7768e",
  brightGreen: "#9ece6a",
  brightYellow: "#e0af68",
  brightBlue: "#7aa2f7",
  brightMagenta: "#bb9af7",
  brightCyan: "#7dcfff",
  brightWhite: "#c0caf5",
};

function requireElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required element #${id}`);
  return el as T;
}

const container = requireElement<HTMLDivElement>("terminal-container");
const statusPill = requireElement<HTMLSpanElement>("status-pill");
const metaEnv = requireElement<HTMLSpanElement>("meta-env");
const metaStats = requireElement<HTMLSpanElement>("meta-stats");
const metaSize = requireElement<HTMLSpanElement>("meta-size");

const TAILCAT_ADDR_STORAGE_KEY = "unkernel:tailcat-addr";

type NetMode = "tailcat" | "wisp" | "off";

const optNetMode = requireElement<HTMLSelectElement>("opt-net-mode");
const optTailcatAddr = requireElement<HTMLInputElement>("opt-tailcat-addr");
const optWorker = requireElement<HTMLInputElement>("opt-worker");
const optPersist = requireElement<HTMLInputElement>("opt-persist");
const optKlogs = requireElement<HTMLInputElement>("opt-klogs");
const optDistro = requireElement<HTMLInputElement>("opt-distro");
const optWisp = requireElement<HTMLInputElement>("opt-wisp");
const optStartup = requireElement<HTMLInputElement>("opt-startup");

const btnClear = requireElement<HTMLButtonElement>("btn-clear");
const btnReboot = requireElement<HTMLButtonElement>("btn-reboot");
const btnResetDisk = requireElement<HTMLButtonElement>("btn-reset-disk");
const btnApplyReboot = requireElement<HTMLButtonElement>("btn-apply-reboot");
const settingsPopover = document.querySelector<HTMLDetailsElement>(".settings-popover");

const onboarding = requireElement<HTMLElement>("onboarding");
const onboardingForm = requireElement<HTMLFormElement>("onboarding-form");
const onboardingAddr = requireElement<HTMLInputElement>("onboarding-addr");
const onboardingUnsupported = requireElement<HTMLDivElement>("onboarding-unsupported");
const btnStartTailcat = requireElement<HTMLButtonElement>("btn-start-tailcat");
const btnBootOffline = requireElement<HTMLButtonElement>("btn-boot-offline");

type PillKind = "idle" | "running" | "error";

function setStatus(text: string, kind: PillKind): void {
  statusPill.textContent = text;
  statusPill.className = `pill pill-${kind}`;
}

function formatProgress(p: BootProgress): string {
  switch (p.stage) {
    case "worker":
      return `Starting worker (JSPI ${p.jspi ? "ok" : "unavailable"})…`;
    case "download": {
      if (p.total && p.total > 0) {
        const pct = Math.round((p.loaded / p.total) * 100);
        return `Downloading kernel (${pct}%)…`;
      }
      const mb = (p.loaded / (1024 * 1024)).toFixed(1);
      return `Downloading kernel (${mb} MB)…`;
    }
    case "compile":
      return "Compiling WebAssembly kernel…";
    case "compiled":
      return `Compiled in ${Math.round(p.ms)} ms…`;
    case "memory":
      return `Allocating ${p.mib} MiB guest RAM…`;
    case "instantiate":
      return "Instantiating kernel…";
    case "start":
      return "Booting Linux…";
  }
}

function formatUptime(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m > 0 ? `${m}m ${rem}s` : `${rem}s`;
}

async function main(): Promise<void> {
  setStatus("Loading Ghostty WASM…", "idle");
  await initGhostty();

  const term = new Terminal({
    cursorBlink: true,
    cursorStyle: "block",
    fontSize: 14,
    fontFamily:
      '"JetBrains Mono", "Fira Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    scrollback: 5000,
    theme: TOKYO_NIGHT_THEME,
  });

  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.open(container);
  fitAddon.fit();
  fitAddon.observeResize();

  const updateSizeBadge = () => {
    metaSize.textContent = `${term.cols}×${term.rows}`;
  };
  updateSizeBadge();

  // Focus terminal on click inside container.
  container.addEventListener("pointerdown", () => term.focus());

  const support = await checkSupport();
  const cpuBlocker = webCpuBlocker({ worker: true });
  const isolated = window.crossOriginIsolated;
  metaEnv.textContent = [
    `JSPI: ${support.jspi ? "ok" : "missing"}`,
    `COI: ${isolated ? "isolated" : "off"}`,
    cpuBlocker ? `SMP: 1 CPU` : `SMP: ready`,
  ].join(" · ");

  if (!support.ok) {
    setStatus("Browser unsupported", "error");
    onboardingUnsupported.hidden = false;
    onboardingUnsupported.textContent =
      `unkernel cannot boot in this browser (${support.problems.join("; ")}). ` +
      "Requires WebAssembly JSPI: Chrome/Edge 137+, Firefox 153+, or Safari 27+.";
    btnStartTailcat.disabled = true;
    btnBootOffline.disabled = true;
    btnReboot.disabled = true;
    return;
  }

  const isValidTailcatToken = (value: string): boolean => /^tc[A-Za-z0-9_-]{10,}$/.test(value);

  // Restore saved Tailcat exit-node token only if a valid one is stored in localStorage;
  // otherwise explicitly clear both inputs so browser form restoration/autofill never prefills them.
  let savedAddr = "";
  try {
    const raw = window.localStorage.getItem(TAILCAT_ADDR_STORAGE_KEY)?.trim() ?? "";
    if (isValidTailcatToken(raw)) {
      savedAddr = raw;
    } else if (raw) {
      window.localStorage.removeItem(TAILCAT_ADDR_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors.
  }
  optTailcatAddr.value = savedAddr;
  onboardingAddr.value = savedAddr;

  const persistTailcatAddr = (value: string) => {
    const trimmed = value.trim();
    try {
      if (isValidTailcatToken(trimmed)) {
        window.localStorage.setItem(TAILCAT_ADDR_STORAGE_KEY, trimmed);
      } else {
        window.localStorage.removeItem(TAILCAT_ADDR_STORAGE_KEY);
      }
    } catch {
      // Ignore storage errors.
    }
  };

  const syncNetUi = () => {
    const mode = optNetMode.value as NetMode;
    const isTailcat = mode === "tailcat";
    optTailcatAddr.hidden = !isTailcat;
    const forceInline = isTailcat && optTailcatAddr.value.trim().length > 0;
    optWorker.disabled = forceInline;
    optWorker.closest(".toggle")?.classList.toggle("is-disabled", forceInline);
  };
  syncNetUi();
  optNetMode.addEventListener("change", syncNetUi);
  optTailcatAddr.addEventListener("input", () => {
    onboardingAddr.value = optTailcatAddr.value;
    syncNetUi();
  });
  onboardingAddr.addEventListener("input", () => {
    optTailcatAddr.value = onboardingAddr.value;
    syncNetUi();
  });

  let vm: KernelHandle | null = null;
  let bootAbort: AbortController | null = null;
  let statsTimer: number | null = null;
  let router: ConsoleRouter | null = null;

  term.onData((data) => {
    vm?.write(data);
  });

  term.onResize(({ cols, rows }) => {
    updateSizeBadge();
    vm?.resize(cols, rows);
  });

  const createRouter = () =>
    new ConsoleRouter({
      onUserOutput: (text) => term.write(text),
      onKernelLine: (line, { important }) => {
        if (important) {
          term.writeln(`\x1b[33m${line}\x1b[0m`);
        }
      },
    });

  const handleOutput = (bytes: Uint8Array) => {
    if (optKlogs.checked) {
      term.write(bytes);
    } else {
      router ??= createRouter();
      router.write(bytes);
    }
  };

  const stopCurrentVm = async () => {
    if (statsTimer !== null) {
      window.clearInterval(statsTimer);
      statsTimer = null;
    }
    router = null;
    if (bootAbort) {
      bootAbort.abort();
      bootAbort = null;
    }
    if (vm) {
      const active = vm;
      vm = null;
      try {
        await active.stop({ reason: "reboot" });
      } catch {
        // Ignore stop errors if already exited.
      }
    }
  };

  const boot = async () => {
    await stopCurrentVm();

    const controller = new AbortController();
    bootAbort = controller;

    onboarding.hidden = true;
    fitAddon.fit();
    term.reset();
    metaStats.textContent = "";
    setStatus("Booting…", "idle");

    const netMode = optNetMode.value as NetMode;
    const tailcatAddr = optTailcatAddr.value.trim();
    const useTailcat = netMode === "tailcat" && tailcatAddr.length > 0;
    const useWisp = netMode === "wisp";
    const hasNetwork = useTailcat || useWisp;

    // Custom NetBackend objects (Tailcat) run in inline mode; Wisp/Off can use Worker + SMP.
    const useWorker = useTailcat ? false : optWorker.checked;
    const persistData = optPersist.checked;
    const distroUrl = optDistro.value.trim();
    const customWisp = optWisp.value.trim();
    const wispServers = customWisp ? [customWisp] : [...DEFAULT_WISP_SERVERS];

    const canSmp = useWorker && !webCpuBlocker({ worker: true });
    const hw = navigator.hardwareConcurrency || 2;
    const cpus = canSmp ? Math.max(1, Math.min(4, Math.floor(hw / 2))) : 1;

    let tailcatBackend: NetBackend | undefined;
    if (useTailcat) {
      try {
        tailcatBackend = await createTailcatBackend(tailcatAddr, {
          signal: controller.signal,
          onStatus: (msg) => {
            if (!controller.signal.aborted) setStatus(msg, "idle");
          },
        });
      } catch (err) {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : String(err);
        setStatus("Tailcat connect failed", "error");
        term.writeln(`\r\n\x1b[1;31mTailcat error:\x1b[0m ${message}`);
        term.writeln(
          `\x1b[2mMake sure "npm run exit-node" is running and the tc… address is current.\x1b[0m`,
        );
        return;
      }
    }

    // Sample in-memory host filesystem mounted at /mnt/playground via 9p over vsock.
    const playgroundFs = new MemoryFs({
      "README.txt":
        "Welcome to your Debian unkernel × Ghostty playground!\n\n" +
        "This directory is mounted live from browser memory via 9p over AF_VSOCK.\n" +
        "Try: cat /mnt/playground/host-time.txt\n" +
        "Or install Debian packages: sudo apt-get update && sudo apt-get install -y neofetch\n",
      "host-time.txt": () => `Host browser time: ${new Date().toISOString()}\n`,
    });

    const baseOpts: CreateKernelOptions = {
      consoleSize: { cols: term.cols, rows: term.rows },
      cpus,
      distro: distroUrl || undefined,
      disks: persistData ? [{ kind: "data", template: "bundled" }] : undefined,
      mounts: {
        "/mnt/playground": playgroundFs,
      },
      net: tailcatBackend
        ? tailcatBackend
        : useWisp
          ? useWorker
            ? { kind: "net", backend: { kind: "wisp", servers: wispServers } }
            : wispBackend(wispServers)
          : undefined,
      signal: controller.signal,
      onOutput: (bytes) => {
        if (controller.signal.aborted) return;
        handleOutput(bytes);
      },
      onProgress: (progress) => {
        if (controller.signal.aborted) return;
        setStatus(formatProgress(progress), "idle");
      },
      log: (msg) => {
        console.debug("[unkernel]", msg);
      },
    };

    try {
      const booted = useWorker
        ? await createKernel({ ...baseOpts, worker: true })
        : await createKernel({ ...baseOpts, worker: false });

      if (controller.signal.aborted) {
        await booted.stop();
        return;
      }

      vm = booted;

      const initialStats = booted.stats();
      const netTag = useTailcat ? "Tailcat" : useWisp ? "Wisp" : "Offline";
      setStatus(`Running (${initialStats.cpus} CPU · ${booted.memoryMiB} MiB · ${netTag})`, "running");
      term.focus();

      const startupCmd = optStartup.value.trim();
      void (async () => {
        try {
          // Wait for guest init + kwtty + mounts to finish booting.
          await booted.exec("true");
          if (controller.signal.aborted || vm !== booted) return;

          if (netMode === "tailcat" && !tailcatAddr) {
            term.writeln(
              '\r\n\x1b[36m[tailcat]\x1b[0m No exit-node address set yet. Install \x1b[1mbrew install tailcat\x1b[0m, run \x1b[1mtailcat serve --full-address --log exit-node\x1b[0m on your machine, paste the \x1b[1mtc…\x1b[0m address in the toolbar, and press Enter (or click \x1b[1m?\x1b[0m for instructions).',
            );
            return;
          }

          if (!startupCmd) return;

          // Wait for DHCP/DNS before running a startup command when networking is enabled.
          if (hasNetwork) {
            await booted.exec("sh", [
              "-c",
              "for i in $(seq 1 50); do [ -s /etc/resolv.conf ] && grep -q nameserver /etc/resolv.conf && break; sleep 0.2; done",
            ]);
            if (controller.signal.aborted || vm !== booted) return;
          }

          // Let the login prompt finish printing before sending the command.
          await new Promise((resolve) => window.setTimeout(resolve, 300));
          if (controller.signal.aborted || vm !== booted) return;

          booted.write(`${startupCmd}\n`);
        } catch (err) {
          console.debug("[startup]", err);
        }
      })();

      statsTimer = window.setInterval(() => {
        if (!vm || vm !== booted) return;
        const s = booted.stats();
        const netLabel = s.net
          ? `${useTailcat ? "tailcat" : "wisp"} ↑${s.net.tx} ↓${s.net.rx}`
          : "net off";
        metaStats.textContent = [
          `up ${formatUptime(s.uptimeMs)}`,
          `${s.cpus} CPU`,
          `${booted.memoryMiB} MiB`,
          netLabel,
          `JIT ${s.jit.compiled}`,
          booted.transport,
        ].join(" · ");
      }, 1000);

      void booted.exited.then((res) => {
        if (vm !== booted) return;
        if (statsTimer !== null) {
          window.clearInterval(statsTimer);
          statsTimer = null;
        }
        setStatus(`Exited (${res.kind}, code ${res.code})`, res.code === 0 ? "idle" : "error");
        term.writeln(`\r\n\x1b[2m[vm exited: ${res.kind}, code ${res.code}${res.reason ? ` — ${res.reason}` : ""}]\x1b[0m`);
      });
    } catch (err) {
      tailcatBackend?.close?.();
      if (controller.signal.aborted) return;
      const message = err instanceof Error ? err.message : String(err);
      setStatus("Boot failed", "error");
      term.writeln(`\r\n\x1b[1;31mBoot error:\x1b[0m ${message}`);
    }
  };

  optKlogs.addEventListener("change", () => {
    if (optKlogs.checked && router) {
      router.flush();
      router = null;
    }
  });

  btnClear.addEventListener("click", () => {
    term.clear();
    term.focus();
  });

  optTailcatAddr.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      persistTailcatAddr(optTailcatAddr.value);
      void boot();
    }
  });

  btnReboot.addEventListener("click", () => {
    persistTailcatAddr(optTailcatAddr.value);
    void boot();
  });

  btnApplyReboot.addEventListener("click", () => {
    if (settingsPopover) settingsPopover.open = false;
    void boot();
  });

  btnResetDisk.addEventListener("click", async () => {
    setStatus("Resetting /data disk…", "idle");
    await stopCurrentVm();
    await resetDataDisk();
    if (settingsPopover) settingsPopover.open = false;
    await boot();
  });

  for (const btn of document.querySelectorAll<HTMLButtonElement>(".btn-copy[data-copy]")) {
    btn.addEventListener("click", async () => {
      const text = btn.dataset.copy;
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        const orig = btn.textContent;
        btn.textContent = "Copied!";
        window.setTimeout(() => {
          btn.textContent = orig;
        }, 1200);
      } catch {
        // Clipboard unavailable.
      }
    });
  }

  for (const chip of document.querySelectorAll<HTMLButtonElement>(".chip[data-cmd]")) {
    chip.addEventListener("click", () => {
      const cmd = chip.dataset.cmd;
      if (!cmd || !vm) return;
      vm.write(`${cmd}\n`);
      term.focus();
    });
  }

  onboardingForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const addr = onboardingAddr.value.trim();
    if (!addr) {
      onboardingAddr.focus();
      return;
    }
    optNetMode.value = "tailcat";
    optTailcatAddr.value = addr;
    syncNetUi();
    persistTailcatAddr(addr);
    void boot();
  });

  btnBootOffline.addEventListener("click", () => {
    optNetMode.value = "off";
    syncNetUi();
    void boot();
  });

  // Wait for the user to enter a Tailcat node address (or choose offline boot) before booting.
  setStatus("Waiting for Tailcat address…", "idle");
  onboardingAddr.focus();
}

void main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  setStatus("Fatal error", "error");
  console.error(err);
  metaStats.textContent = message;
});
