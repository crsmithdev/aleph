/**
 * Real Chrome against a one-off UI server on the review fixture, for the tests of the shell and of mount code that
 * only a DOM can run. The sandbox of Chrome is off: it loads only this fixture, and CI runners refuse it.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { root } from "./dock.ts";
import { hash } from "./pair.ts";

/** aleph-tools' Chrome driver (its `browser.ts`), or null when its checkout is missing. */
const driver = await import(join(root, "browser.ts")).catch(() => null);

/** A headless Chrome: one CDP command, the events, and the call that kills it. */
export interface Chrome {
  send(method: string, params?: object, session?: string, limit?: number): Promise<any>;
  on(fn: (m: any) => void): () => void;
  close(): void;
}

/** Starts Chrome, which resolves no host but this machine. A Chrome that does not answer is started once more. */
export const launchChrome = (): Promise<Chrome> => driver.launch(["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1"]);

/**
 * The tests that start Chrome run only with ALEPH_BROWSER_TESTS=1: `bun run test:all`, CI and the factory's checks
 * set it, and a plain `bun run test` skips them. With it set, a missing or broken Chrome fails, and does not skip.
 * They skip without the aleph-tools checkout, which holds the driver.
 */
export const chromeUsable = process.env.ALEPH_BROWSER_TESTS === "1" && driver !== null;

export interface Page {
  errors: string[];
  /** Evaluates `expression` in the page; `limit` is the ms Chrome has to answer, 10 s when not given. */
  ev<T = any>(expression: string, limit?: number): Promise<T>;
  /** Waits until the expression is true: the page checks it on each frame, and again after a reload. */
  when(expression: string): Promise<void>;
  /** Goes to a hash in the page already open, the way a link does. */
  go(hash: string): Promise<void>;
  reload(): Promise<void>;
  /** Presses and releases one key ("Tab" or "Enter") on the keyboard of the page. */
  key(name: "Tab" | "Enter"): Promise<void>;
  /** Moves the mouse to the centre of the first element that matches `selector`, scrolled into view. */
  hover(selector: string): Promise<void>;
  /** Sets the viewport width, in CSS pixels. */
  width(px: number): Promise<void>;
  /** Saves a PNG of the viewport at its current width to `path` (folders made). */
  shot(path: string): Promise<void>;
}

export interface Rig {
  url: string;
  open(hash?: string): Promise<Page>;
  /** Closes the page `open` made last and opens a clean one at the same address. When Chrome cannot do that, it restarts Chrome first; a server that has exited restarts too. */
  reset(): Promise<Page>;
  /** Kills the Chrome and the server of the rig, as Bun does to the child processes of a test that times out. */
  kill(): Promise<void>;
  stop(): void;
}

/** `prepare` runs after the fixture is built and before the server starts, with the fixture's ALEPH_* variables: a test adds its own state to the store there. */
export async function startRig(prepare?: (env: Record<string, string>) => void | Promise<void>): Promise<Rig> {
  const base = mkdtempSync(join(tmpdir(), "aleph-ui-browser-"));
  const build = Bun.spawnSync([process.execPath, join(import.meta.dir, "fixtures", "review", "build.ts"), join(base, "home")], { stdout: "pipe", stderr: "pipe" });
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
  const env: Record<string, string> = { ...process.env as Record<string, string>, LANGFUSE_PUBLIC_KEY: "", LANGFUSE_SECRET_KEY: "", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", HOME: join(base, "empty"),
    // The empty HOME would move the seam's default checkout, so name it.
    ALEPH_TOOLS: root,
    // A test that files or answers an issue must not start a real intake or dispatch.
    ALEPH_DISPATCH: "off",
    // The page is a paired device: its cookie (set in open) matches this file.
    ALEPH_UI_TOKENS: join(base, "ui-tokens") };
  writeFileSync(env.ALEPH_UI_TOKENS, `${hash("rig-device")} rig 2026-01-01T00:00:00.000Z\n`);
  for (const l of build.stdout.toString().trim().split("\n")) env[l.slice(0, l.indexOf("="))] = l.slice(l.indexOf("=") + 1);
  if (prepare) await prepare(env);
  const serve = async (port: string) => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "server.ts"), "--port", port], { env, stdout: "pipe", stderr: "ignore" });
    const line = new TextDecoder().decode((await (proc.stdout as ReadableStream<Uint8Array>).getReader().read()).value);
    return { proc, url: line.trim() };
  };
  let server = await serve("0");
  const url = server.url;

  let chrome: Chrome;
  try { chrome = await launchChrome(); } catch (e) { server.proc.kill(); rmSync(base, { recursive: true, force: true }); throw e; }
  let cdp = chrome, current = "", start = "#/";

  const open = async (hash = "#/"): Promise<Page> => {
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    current = targetId;
    start = hash;
    const errors: string[] = [];
    cdp.on((m) => { if (m.sessionId === sessionId && m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails?.exception?.description?.split("\n")[0] ?? m.params.exceptionDetails?.text); });
    await cdp.send("Network.setCookie", { name: "aleph_device", value: "rig-device", url }, sessionId);
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    /** `limit` 0 waits without end: the wait of `when` outlives the limit of a call a test makes. */
    const evaluate = (expression: string, limit?: number) => cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId, limit);
    const ev = <T>(expression: string, limit?: number): Promise<T> => {
      const p = evaluate(expression, limit).then((r) => {
        if (r.exceptionDetails) throw new Error(`${expression}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
        return r.result.value;
      });
      // A test that leaves this call waiting on a hung page adds no unhandled rejection to a later test.
      p.catch(() => {});
      return p;
    };
    /** A promise for the next load event of the page, and the call that stops the wait. */
    const load = (): [Promise<void>, () => void] => {
      let off!: () => void;
      return [new Promise((ok) => { off = cdp.on((m) => { if (m.sessionId === sessionId && m.method === "Page.loadEventFired") ok(); }); }), () => off()];
    };
    const when = async (expression: string) => {
      for (;;) {
        const [again, off] = load();
        // A reload destroys the context under an evaluate: wait for the load and ask again.
        try { await evaluate(`new Promise((ok) => { const f = () => { let t = false; try { t = !!(${expression}); } catch {} t ? ok() : requestAnimationFrame(f); }; f(); })`, 0); return; } catch { await again; } finally { off(); }
      }
    };
    const loaded = `document.querySelector("#nav li") && !/^\\s*Loading/.test(document.querySelector("#view").textContent) && document.querySelector("#view").textContent.trim()`;
    await cdp.send("Page.navigate", { url: url + hash }, sessionId);
    await when(loaded);
    return {
      errors, ev, when,
      go: async (h) => { await ev(`new Promise((ok) => { if (location.hash === ${JSON.stringify(h)}) return ok(); addEventListener("hashchange", () => ok(), { once: true }); location.hash = ${JSON.stringify(h)}; })`); await when(loaded); },
      width: async (px) => { await cdp.send("Emulation.setDeviceMetricsOverride", { width: px, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId); },
      shot: async (path) => {
        const { data } = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, Buffer.from(data, "base64"));
      },
      key: async (name) => {
        const k = name === "Tab" ? { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 } : { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" };
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...k }, sessionId);
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...k }, sessionId);
      },
      hover: async (selector) => {
        const [x, y] = await ev<number[]>(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: "center" }); const b = e.getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()`);
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);
      },
      reload: async () => { const [done, off] = load(); await cdp.send("Page.reload", {}, sessionId); await done; off(); await when(loaded); },
    };
  };
  const reset = async (): Promise<Page> => {
    // Bun kills the child processes of a test that times out: the server comes back on the same port, so `url` holds.
    await fetch(url).then(() => {}, async () => { server = await serve(new URL(url).port); });
    try { await cdp.send("Target.closeTarget", { targetId: current }); return await open(start); } catch {
      chrome.close();
      chrome = await launchChrome();
      cdp = chrome;
      return open(start);
    }
  };
  return { url, open, reset, kill: async () => { chrome.close(); server.proc.kill(); await server.proc.exited; }, stop: () => { chrome.close(); server.proc.kill(); rmSync(base, { recursive: true, force: true }); } };
}
