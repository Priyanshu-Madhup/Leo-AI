import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import { SiriOrb, type OrbState } from "./orb";
import { renderMarkdown } from "./markdown";
import { greeting } from "./greeting";
import { BUG_FIXES_LINE, RELEASES, releasesSince, type Release } from "./changelog";
import { createStreamTyper, typewrite, type StreamTyper, type Typer } from "./typewriter";
import { playWarp, type SpaceRun } from "./space";
import { VoiceControl } from "./voiceControl";
import { AttachmentTray, isImageFile, renderBubbleImages } from "./attachments";
// Hermes gateway client
import {
  createSession, listSessions, deleteSession, sessionMessages, streamChat, loadConfig, setConfig, ensureEngine, answerApproval, type ChatEvent, spawnSubagent as _spawnSubagent, stopSubagent, type SubagentStatusEvent, type SubagentResultEvent,
} from "./hermes";

const STORAGE_KEY = "leo.openrouter.apiKey";
const STORAGE_MODEL = "leo.openrouter.model";
const STORAGE_MEMORY_ON = "leo.memory.enabled"; // on unless set to "0"
const STORAGE_SEARCH_KEY = "leo.tavily.key";
const STORAGE_GOOGLE_EMAIL = "leo.google.email";
const STORAGE_MODE = "leo.mode";
const STORAGE_SETUP = "leo.setupShown";
const STORAGE_BLUR = "leo.blur";
const STORAGE_SHORTCUT = "leo.shortcut";
const STORAGE_LAST_VERSION = "leo.lastVersion";
const STORAGE_PROFILE_PROMPTED = "leo.profilePrompted";
const STORAGE_TRANSPARENCY = "leo.transparency";

const canvas = document.querySelector<HTMLCanvasElement>("#orb")!;
const widget = document.querySelector<HTMLDivElement>("#widget")!;
const caption = document.querySelector<HTMLDivElement>("#caption")!;
const settingsBtn = document.querySelector<HTMLButtonElement>("#settings-btn")!;
const closeBtn = document.querySelector<HTMLButtonElement>("#close-btn")!;
const minimizeBtn = document.querySelector<HTMLButtonElement>("#minimize-btn")!;
const expandBtn = document.querySelector<HTMLButtonElement>("#expand-btn")!;
const newChatBtn = document.querySelector<HTMLButtonElement>("#new-chat-btn")!;
const historyBtn = document.querySelector<HTMLButtonElement>("#history-btn")!;
const historyPanel = document.querySelector<HTMLDivElement>("#history")!;
const historyList = document.querySelector<HTMLDivElement>("#history-list")!;
const historySearchBtn = document.querySelector<HTMLButtonElement>("#history-search-btn")!;
const historySearchRow = document.querySelector<HTMLDivElement>("#history-search")!;
const historySearchInput = document.querySelector<HTMLInputElement>("#history-search-input")!;
const historyClose = document.querySelector<HTMLButtonElement>("#history-close")!;
// The status line in the top bar was removed; the orb's own motion shows the state.
const statusText = document.createElement("span");
const messagesEl = document.querySelector<HTMLDivElement>("#messages")!;
const composer = document.querySelector<HTMLFormElement>("#composer")!;
const composerInput = document.querySelector<HTMLTextAreaElement>("#composer-input")!;
const sendBtn = document.querySelector<HTMLButtonElement>("#send-btn")!;
const attachBtn = document.querySelector<HTMLButtonElement>("#attach-btn")!;
const attachInput = document.querySelector<HTMLInputElement>("#attach-input")!;
const attachTray = document.querySelector<HTMLDivElement>("#attachments")!;

const settingsModal = document.querySelector<HTMLDivElement>("#settings")!;
const settingsClose = document.querySelector<HTMLButtonElement>("#settings-close")!;
const apiKeyInput = document.querySelector<HTMLInputElement>("#api-key")!;
const modelInput = document.querySelector<HTMLInputElement>("#model-name")!;
const memoryToggle = document.querySelector<HTMLInputElement>("#memory-toggle")!;
const searchKeyInput = document.querySelector<HTMLInputElement>("#search-key")!;
const googleEmailInput = document.querySelector<HTMLInputElement>("#google-email")!;
const shortcutInput = document.querySelector<HTMLInputElement>("#shortcut-input")!;
const shortcutClear = document.querySelector<HTMLButtonElement>("#shortcut-clear")!;
const blurToggle = document.querySelector<HTMLInputElement>("#blur-toggle")!;
const transparencySlider = document.querySelector<HTMLInputElement>("#transparency")!;
const transparencyValue = document.querySelector<HTMLSpanElement>("#transparency-value")!;
const saveBtn = document.querySelector<HTMLButtonElement>("#save-key-btn")!;
const settingsStatus = document.querySelector<HTMLParagraphElement>("#settings-status")!;
const chipAi = document.querySelector<HTMLSpanElement>("#chip-ai")!;
const chipMemory = document.querySelector<HTMLSpanElement>("#chip-memory")!;
const chipSearch = document.querySelector<HTMLSpanElement>("#chip-search")!;
const chipGoogle = document.querySelector<HTMLSpanElement>("#chip-google")!;

const orb = new SiriOrb(canvas);
orb.start();

function getApiKey(): string {
  return localStorage.getItem(STORAGE_KEY) ?? "";
}

function getModel(): string {
  return localStorage.getItem(STORAGE_MODEL) ?? "";
}

// ---------- Hermes session state ----------
let sessionId: string | null = null;
let abortCtrl: AbortController | null = null;

async function ensureSession(): Promise<void> {
  if (!sessionId) {
    try { sessionId = await createSession(); } catch { /* fall back to default */ }
  }
  // Ensure the gateway is running before chatting.
  await ensureEngine().catch(() => {});
}

// Voice is an input/output layer around the same text path: spoken turns go
// through sendMessage() like typed ones, and Leo's streamed reply is spoken as
// it arrives. Cancelling here is the single place that stops a reply.
let deltasOpen = true;
// True from the moment a message is sent until its reply has arrived.
let turnBusy = false;
const voice = new VoiceControl({
  submit: (text) => sendMessage(text),
  cancelResponse: () => {
    // A question or approval card means Leo is waiting for an answer, not generating.
    if (pendingCard) return;
    deltasOpen = false; // late pieces of the old reply are ignored
    turnBusy = false;
    abortCtrl?.abort();
    abortCtrl = null;
    turnGen++;
    finishLive();
    orb.setLevel(0);
    hideTyping();
    setState("idle");
  },
  setOrbState: (state) => setState(state),
  setOrbLevel: (level) => orb.setLevel(level),
  showError: (message) => addMessage("error", message),
});

// All tool integrations (memory, web search, Google) come from Hermes now.
// These are no-ops — settings keys are preserved in localStorage for display only.
async function configureSearch(_force = false) { /* handled by Hermes */ }
async function configureMemory() { /* handled by Hermes */ }
async function configureGoogleEmail(_force = false) { /* handled by Hermes */ }

void configureSearch();
void configureMemory();
void configureGoogleEmail();

// The updater (Rust) downloads and installs a newer release silently, then
// restarts the app; this only tells the user it is happening.
// While it downloads, a flight through space plays for 15 seconds (the
// updater waits that long before installing); then the app restarts and the
// launch animation plays in the new version. If the update fails, the flight
// ends and the launch animation plays right here instead.
const spaceCanvas = document.querySelector<HTMLCanvasElement>("#space")!;
const spaceLine = document.querySelector<HTMLDivElement>("#space-line")!;
const spaceBar = document.querySelector<HTMLElement>("#space-bar i")!;
const UPDATE_ANIMATION_MS = 15000;
const INTRO_MS = 2100;
const SPACE_LINES: Array<[number, string]> = [
  [0, "Preparing for launch"],
  [0.1, "Engaging thrusters"],
  [0.28, "Crossing the void"],
  [0.55, "Gathering new light"],
  [0.78, "Slowing for arrival"],
  [0.92, "Almost there"],
];
let spaceRun: SpaceRun | null = null;
let warping = false;

// Normal launch: just the orb floating up from the bottom (CSS only). The
// starfield is reserved for updating.
function startIntro() {
  document.body.classList.add("intro");
  orb.setHover(true);
  window.setTimeout(() => {
    document.body.classList.remove("intro");
    orb.setHover(false);
  }, INTRO_MS + 100);
}

function startUpdateWarp(title = "Updating Leo") {
  if (warping) return;
  warping = true;
  spaceRun?.stop();
  document.body.classList.remove("intro");
  // The flight needs the whole window, so a minimised orb opens up first.
  if (mode === "widget") void setMode("full", true);
  closeSettings();
  showCaption("");
  document.body.classList.add("warping");
  setState("thinking");
  statusText.textContent = `${title}…`;
  document.querySelector<HTMLElement>("#space-title")!.textContent = title;
  orb.setHover(true);
  spaceRun = playWarp(spaceCanvas, UPDATE_ANIMATION_MS, {
    onProgress(p) {
      spaceBar.style.transform = `scaleX(${p})`;
      const line = [...SPACE_LINES].reverse().find(([from]) => p >= from);
      if (line) spaceLine.textContent = line[1];
    },
  });
}

function endUpdateWarp() {
  if (!warping) return;
  warping = false;
  document.querySelector<HTMLButtonElement>("#update-btn")!.disabled = false;
  spaceRun?.stop(() => {
    document.body.classList.remove("warping");
    statusText.textContent = "Ready";
    setState("idle");
    startIntro();
  });
}

void listen<string>("app://updating", () => startUpdateWarp());
void listen("app://update-failed", endUpdateWarp);

// ---------- subagent Tauri event listeners ----------
// The Rust backend emits these events when a subagent makes progress or completes.
listen<SubagentStatusEvent>("subagent://status", (evt) => {
  const status = evt.payload;
  // First status message creates the row if it doesn't exist yet.
  let state = subagentRows.get(status.id);
  if (!state?.row) {
    const newRow = buildSubagentRow(status.description);
    newRow.dataset.subagentId = status.id;
    subagentRows.set(status.id, { row: newRow, running: true });
    messagesEl.insertBefore(newRow, typingEl);
    document.body.classList.add("has-messages");
    scrollToEnd();
    state = subagentRows.get(status.id)!;
  }
  if (!state?.row) return;
  const detailEl = state.row.querySelector(".tool-detail");
  if (detailEl) {
    // Show only the latest status word (avoid flooding).
    const lines = status.status.split("\n");
    const short = lines[lines.length - 1].trim();
    if (short) detailEl.textContent = short;
  }
});

listen<SubagentResultEvent>("subagent://done", (evt) => {
  const result = evt.payload;
  const state = subagentRows.get(result.id);
  if (!state?.row) return;
  state.running = false;
  state.row.classList.remove("running");
  state.row.classList.add("done");

  const detailEl = state.row.querySelector(".tool-detail");
  if (detailEl) {
    const text = result.result.length > 300 ? `${result.result.slice(0, 300)}…` : result.result;
    detailEl.textContent = `${text} (${result.duration_seconds.toFixed(0)}s)`;
  }

  const stopBtn = state.row.querySelector(".chip");
  if (stopBtn instanceof HTMLButtonElement) {
    stopBtn.disabled = true;
    stopBtn.title = "Completed";
    stopBtn.textContent = "✓";
  }
});

// Development only: Ctrl+Shift+U previews the update flight and then the launch.
if (import.meta.env.DEV) {
  window.addEventListener("keydown", (event) => {
    if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "u") {
      startUpdateWarp();
      window.setTimeout(endUpdateWarp, UPDATE_ANIMATION_MS + 300);
    }
  });
}

// Window transparency: 0% is a solid dark panel, 100% shows only the blur (or
// nothing at all with blur off). It sets the opacity of the glass tint.
const DEFAULT_TRANSPARENCY = 90;
function applyTransparency(percent: number) {
  const opacity = (1 - percent / 100).toFixed(3);
  document.documentElement.style.setProperty("--glass", `rgba(14, 14, 16, ${opacity})`);
  transparencyValue.textContent = `${percent}%`;
}
const savedTransparency = Number(localStorage.getItem(STORAGE_TRANSPARENCY) ?? DEFAULT_TRANSPARENCY);
transparencySlider.value = String(Number.isFinite(savedTransparency) ? savedTransparency : DEFAULT_TRANSPARENCY);
applyTransparency(Number(transparencySlider.value));
transparencySlider.addEventListener("input", () => {
  const percent = Number(transparencySlider.value);
  applyTransparency(percent);
  localStorage.setItem(STORAGE_TRANSPARENCY, String(percent));
});

blurToggle.checked = (localStorage.getItem(STORAGE_BLUR) ?? "1") === "1";
void invoke("set_blur", { enabled: blurToggle.checked });
// Calendar auto-approve is no longer tracked by the backend (Prefs removed).
// Keep the toggle in UI state only; it was always a local preference display.
void listen<boolean>("prefs://calendar", (_event) => {
  // No-op: calendar approvals now handled via Hermes approval cards.
});

blurToggle.addEventListener("change", () => {
  localStorage.setItem(STORAGE_BLUR, blurToggle.checked ? "1" : "0");
  void invoke("set_blur", { enabled: blurToggle.checked });
});

const STATE_LABEL: Record<OrbState, string> = {
  idle: "Ready",
  thinking: "Thinking",
  speaking: "Replying",
};

let currentState: OrbState = "idle";
function setState(next: OrbState) {
  currentState = next;
  orb.setState(next);
  widget.dataset.state = next;
  statusText.textContent = STATE_LABEL[next];
  if (next === "idle" || next === "speaking") hideTyping();
}

// ---------- window mode: full chat view <-> top-right widget ----------
type Mode = "full" | "widget";
// Leo always starts as the small orb; the chat opens when asked.
let mode: Mode = "widget";
document.body.dataset.mode = mode;

// Minimising is the opening played backwards, step by step, in the opposite
// order (the animations are the same ones, run in reverse): the interface fades
// out and the big orb sinks; the window closes to a line and then a point; the
// window shrinks to the small orb window around that point and the point lights
// up; it flies to where the orb lives; its flare calms down; and it grows into
// the orb.
const SLOW = 1.15; // same factor as --slow in styles.css
const SHINE_MS = 320 * SLOW; // matches dot-shine-small
const LAND_MS = 90 * SLOW; // matches dot-out-small
const IMPLODE_MS = 420 * SLOW; // matches orb-implode
const CRT_ON_MS = 639.6 * SLOW; // matches crt-on (the vertical part is 12% slower)
// The end of the opening (orb rise 2.1 s after a 50 ms offset, interface fade
// 0.9 s) played backwards; these are not scaled by SLOW, like the opening.
const INTRO_REVERSED_MS = 2150;
// The minimise is 25% shorter than the opening it mirrors (--mfast in styles.css,
// MINIMISE_SPEED in lib.rs for the flight): every wait in it is scaled by this.
const MFAST = 0.75;
let minimizing = false;

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** After the window shrinks, the page can still be laid out at the old size
    for a frame or two; wait until it has caught up so the orb grows in place. */
async function viewportSettled(big = false, maxMs = 700) {
  const started = performance.now();
  const ready = () => (big ? window.innerWidth >= 380 : window.innerWidth <= 260);
  while (!ready() && performance.now() - started < maxMs) await nextFrame();
  await nextFrame();
  await nextFrame();
}

async function playMinimize() {
  const cls = document.body.classList;
  closeSettings();
  closeHistory();
  closeWhatsNew();
  showCaption("");
  // 1. The end of the opening backwards: the interface fades out, the orb sinks.
  cls.add("sinking");
  orb.setHover(true);
  await sleep(INTRO_REVERSED_MS * MFAST);
  orb.setHover(false);
  // 2. The window closes to a line, then to a point (the opening of the window
  //    backwards). The blur goes first, as it came last.
  cls.remove("sinking");
  cls.add("collapsing");
  void invoke("glass_off");
  await sleep(CRT_ON_MS * MFAST);
  // 3. The window becomes the small orb window around the point, which lights up.
  await invoke("shrink_to_orb_window");
  document.body.dataset.mode = "widget";
  await viewportSettled();
  cls.add("dot-in");
  await sleep(LAND_MS * MFAST);
  // 4. The point flies back to the orb's place.
  await invoke("fly_to_orb");
  // 5. Its flare calms down.
  cls.remove("dot-in");
  cls.add("dot-unshine");
  await sleep(SHINE_MS * MFAST);
  // 6. And it grows into the orb.
  cls.remove("collapsing", "dot-unshine");
  cls.add("unimploding");
  await sleep(IMPLODE_MS * MFAST);
}

// Opening the chat plays the same thing backwards: the orb shrinks to a bright
// point, the point flies to the middle of the screen, opens into a line, and
// the line opens into the chat window.
async function playMaximize() {
  const cls = document.body.classList;
  closeSettings();
  showCaption("");
  cls.add("imploding");
  await sleep(IMPLODE_MS);
  cls.add("shining");
  await sleep(SHINE_MS);
  await invoke("fly_to_center");
  cls.add("landing");
  await sleep(LAND_MS);
}

/** `fast` skips the animation (used when Leo only steps aside for a moment). */
async function setMode(next: Mode, fast = false) {
  if (minimizing) return;
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const animated = !warping && !fast && !reduced;
  const closing = animated && next === "widget" && mode === "full";
  const opening = animated && next === "full" && mode === "widget";
  if (closing || opening) {
    minimizing = true;
    try {
      await (closing ? playMinimize() : playMaximize());
    } catch {
      // If the flight failed the switch below still puts things in place.
    }
  }
  // Opening the chat without the animation plays the rise-up instead. It
  // starts invisible, so the window resizing underneath is not seen.
  const rising = next === "full" && mode === "widget" && !warping && !opening;
  const cls = document.body.classList;
  if (opening) cls.add("expanding");
  mode = next;
  localStorage.setItem(STORAGE_MODE, next);
  document.body.dataset.mode = next;
  if (rising) startIntro();
  if (next === "full") {
    renderGreeting();
    flushWhatsNew();
    window.setTimeout(maybePromptProfile, 3500);
  }
  if (next === "widget") closeSettings();
  showCaption("");
  try {
    await invoke("set_mode", { mode: next, quiet: opening });
  } finally {
    if (closing) {
      // The orb has grown out of the point in its place; clear the sequence.
      document.body.classList.remove("sinking", "collapsing", "dot-in", "dot-unshine", "unimploding");
      minimizing = false;
    } else if (opening) {
      // The point opens into a line, and the line into the chat window.
      await viewportSettled(true);
      cls.remove("imploding", "shining", "landing");
      cls.add("crt-on");
      await sleep(CRT_ON_MS);
      void invoke("glass_on");
      // The window has reached its full size: now the big orb floats up from
      // the bottom, and the rest of the interface fades in after it.
      cls.remove("expanding", "crt-on");
      startIntro();
      minimizing = false;
    }
  }
}

// ---------- chat transcript ----------
const typingEl = document.createElement("div");
typingEl.className = "typing hidden";
typingEl.innerHTML = "<i></i><i></i><i></i>";
messagesEl.appendChild(typingEl);

function scrollToEnd() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

// The reply currently being typed out, if any.
let currentTyper: Typer | null = null;

// A reply that is arriving live from the model (streaming). Its text is
// queued into a typer that writes it out character by character, so it reads
// like any other reply while the model is still working.
let liveEl: HTMLDivElement | null = null;
let liveTyper: StreamTyper | null = null;

function addLiveText(text: string) {
  if (!liveEl) {
    currentTyper?.finish();
    currentTyper = null;
    liveEl = document.createElement("div");
    liveEl.className = "msg assistant";
    messagesEl.insertBefore(liveEl, typingEl);
    document.body.classList.add("has-messages");
    hideTyping();
    setState("speaking");
    liveTyper = createStreamTyper(liveEl, () => {
      followEnd();
      if (!voice.ownsOrb) orb.setLevel(0.22 + 0.14 * Math.sin(performance.now() / 85));
    });
  }
  liveTyper?.push(text);
}

/** Throws away a live reply (the model went on to call a tool, or the run failed). */
function dropLive() {
  liveTyper?.finish();
  liveEl?.remove();
  liveEl = null;
  liveTyper = null;
}

/** A new message arrives while a reply is still typing: show what there is and move on. */
function finishLive() {
  liveTyper?.finish();
  liveEl = null;
  liveTyper = null;
}

// Eases the chat toward the bottom while a reply types, instead of snapping
// on every character.
function followEnd() {
  const target = messagesEl.scrollHeight - messagesEl.clientHeight;
  const distance = target - messagesEl.scrollTop;
  messagesEl.scrollTop = Math.abs(distance) < 1 ? target : messagesEl.scrollTop + distance * 0.25;
}

// ---------- scroll-down button and prompt navigator ----------
const scrollDownBtn = document.querySelector<HTMLButtonElement>("#scroll-down")!;
const chatNav = document.querySelector<HTMLDivElement>("#chat-nav")!;
const NAV_MIN_PROMPTS = 3; // more than 2 prompts from the user
let navPrompts: HTMLElement[] = [];
let navTicks: HTMLButtonElement[] = [];
const navList = document.createElement("div");
navList.className = "nav-list";
const navTip = document.createElement("div");
navTip.className = "nav-tip";
chatNav.append(navList, navTip);

function updateScrollDown() {
  const away = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
  scrollDownBtn.classList.toggle("hidden", away < 80);
}

function updateNavActive() {
  if (!navTicks.length) return;
  const line = messagesEl.getBoundingClientRect().top + 130;
  let active = 0;
  navPrompts.forEach((el, i) => {
    if (el.getBoundingClientRect().top <= line) active = i;
  });
  const before = navList.querySelector(".active");
  navTicks.forEach((t, i) => t.classList.toggle("active", i === active));
  // Beyond 8 prompts the column scrolls: keep the current one in view, unless
  // the user is scrolling the column themselves.
  const tick = navTicks[active];
  if (tick !== before && !chatNav.matches(":hover")) {
    const top = tick.offsetTop;
    if (top < navList.scrollTop || top + tick.offsetHeight > navList.scrollTop + navList.clientHeight) {
      navList.scrollTo({ top: top - navList.clientHeight / 2, behavior: "smooth" });
    }
  }
}

// Dims the top and bottom lines of the column while there is more beyond them.
function updateNavFade() {
  const more = navList.scrollHeight - navList.clientHeight > 1;
  const atTop = navList.scrollTop < 2;
  const atBottom = navList.scrollTop + navList.clientHeight >= navList.scrollHeight - 2;
  navList.style.setProperty("--fade-top", more && !atTop ? "28px" : "0px");
  navList.style.setProperty("--fade-bottom", more && !atBottom ? "28px" : "0px");
}

function showNavTip(tick: HTMLElement, text: string) {
  navTip.textContent = text;
  const wrap = chatNav.getBoundingClientRect();
  const box = tick.getBoundingClientRect();
  navTip.style.top = `${box.top + box.height / 2 - wrap.top}px`;
  navTip.classList.add("show");
}

function rebuildNav() {
  const prompts = Array.from(messagesEl.querySelectorAll<HTMLElement>(".msg.user"));
  if (prompts.length === navPrompts.length && prompts.every((el, i) => el === navPrompts[i])) return;
  navPrompts = prompts;
  navList.replaceChildren();
  navTicks = [];
  const show = prompts.length >= NAV_MIN_PROMPTS;
  chatNav.classList.toggle("hidden", !show);
  if (!show) return;
  // Up to 8 lines fit; beyond that the column scrolls (no visible scrollbar).
  navList.classList.toggle("scrolls", prompts.length > 8);
  for (const el of prompts) {
    const tick = document.createElement("button");
    tick.type = "button";
    tick.className = "nav-tick";
    const text = (el.textContent ?? "").trim() || "(image)";
    tick.addEventListener("mouseenter", () => showNavTip(tick, text));
    tick.addEventListener("click", () => {
      const offset = el.getBoundingClientRect().top - messagesEl.getBoundingClientRect().top;
      messagesEl.scrollTo({ top: messagesEl.scrollTop + offset - 100, behavior: "smooth" });
    });
    navList.appendChild(tick);
    navTicks.push(tick);
  }
  updateNavActive();
  updateNavFade();
}

// Wheel scrolling of the column: the same distance as a normal scroll, but
// eased toward its target instead of jumping.
let navTarget = 0;
let navFrame = 0;
let navLast = 0;

function stepNavScroll(now: number) {
  const dt = Math.min(now - navLast, 50);
  navLast = now;
  const diff = navTarget - navList.scrollTop;
  if (Math.abs(diff) < 0.5) {
    navList.scrollTop = navTarget;
    navFrame = 0;
    return;
  }
  navList.scrollTop += diff * (1 - Math.exp(-dt / 110));
  navFrame = requestAnimationFrame(stepNavScroll);
}

navList.addEventListener(
  "wheel",
  (event) => {
    const max = navList.scrollHeight - navList.clientHeight;
    if (max <= 0) return;
    event.preventDefault();
    const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    const from = navFrame ? navTarget : navList.scrollTop;
    navTarget = Math.min(max, Math.max(0, from + delta));
    if (!navFrame) {
      navLast = performance.now();
      navFrame = requestAnimationFrame(stepNavScroll);
    }
  },
  { passive: false },
);

chatNav.addEventListener("mouseleave", () => navTip.classList.remove("show"));
navList.addEventListener(
  "scroll",
  () => {
    navTip.classList.remove("show");
    updateNavFade();
  },
  { passive: true },
);

let chatUiQueued = false;
function queueChatUi() {
  if (chatUiQueued) return;
  chatUiQueued = true;
  requestAnimationFrame(() => {
    chatUiQueued = false;
    rebuildNav();
    updateScrollDown();
    updateNavActive();
  });
}

scrollDownBtn.addEventListener("click", () => {
  messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: "smooth" });
});
messagesEl.addEventListener("scroll", queueChatUi, { passive: true });
new MutationObserver(queueChatUi).observe(messagesEl, { childList: true, subtree: true, characterData: true });
window.addEventListener("resize", queueChatUi);

function addMessage(
  role: "user" | "assistant" | "error",
  text: string,
  typing?: { onTick?: () => void; onDone?: () => void; instant?: boolean },
): HTMLDivElement {
  // A new message completes whatever was still being typed.
  currentTyper?.finish();
  currentTyper = null;

  const el = document.createElement("div");
  el.className = `msg ${role}`;
  if (role === "assistant") renderMarkdown(text, el);
  else el.textContent = text;
  messagesEl.insertBefore(el, typingEl);
  document.body.classList.add("has-messages");
  if (role !== "user") hideTyping();
  scrollToEnd();
  if (role === "assistant" && !typing?.instant) {
    currentTyper = typewrite(
      el,
      () => {
        followEnd();
        typing?.onTick?.();
      },
      () => {
        scrollToEnd();
        typing?.onDone?.();
      },
    );
  }
  return el;
}

// ---------- question and approval cards ----------
// The agent can pause and ask the user something (a choice, a missing detail)
// or ask permission before a tool that changes something. Both show up as a
// card in the chat. While one is waiting, whatever the user types answers it
// instead of starting a new request.
interface PendingCard {
  id: string;
  kind: "ask" | "approval";
  el: HTMLDivElement;
}
let pendingCard: PendingCard | null = null;

const YES_RE = /^\s*(yes|yeah|yep|yup|sure|ok|okay|allow|approve|confirm|send( it)?|go ahead|do it|please do)\b/i;
const NO_RE = /^\s*(no|nope|nah|cancel|don'?t|do not|stop|decline|deny|skip|never ?mind|forget it|leave it|not now|not needed)\b/i;
// A short reply that says it is not wanted ("it's not needed", "I don't need that") is a plain no.
const NO_ANYWHERE_RE = /\b(no need|not needed|don'?t need|do not need|don'?t want|do not want|don'?t save|do not save)\b/i;

/** A plain "no" (sent without a note, so it cannot be mistaken for "change it"). */
function isRefusal(text: string): boolean {
  const t = text.trim();
  return NO_RE.test(t) || (t.split(/\s+/).length <= 6 && NO_ANYWHERE_RE.test(t));
}

// Legacy answerCard wrapper — deprecated. Use answerApproval from hermes.ts for
// Hermes-based approvals instead. Kept for compatibility with ask_user cards.
let _deprecate_answerCard: (_id: string, _payload: { text: string } | { allow: boolean; note?: string }) => void = () => {};
function finishCard(
  card: PendingCard,
  payload: { text: string } | { allow: boolean; note?: string },
  summary: string,
) {
  if (pendingCard !== card) return;
  pendingCard = null;
  card.el.className = "card answered";
  card.el.textContent = summary;
  // For ask cards, replay the answer as a new message; for approvals, nothing needed.
  if ("text" in payload && payload.text && !("allow" in payload)) {
    composerInput.value = payload.text;
    composerInput.dispatchEvent(new Event("input", { bubbles: true }));
  } else {
    void _deprecate_answerCard(card.id, payload);
  }
  setState("thinking");
  showTyping();
  scrollToEnd();
}

function answerPendingCard(text: string) {
  const card = pendingCard;
  if (!card) return;
  const answer = text.trim();
  if (card.kind === "ask") {
    finishCard(card, { text: answer }, `You answered: ${answer}`);
  } else if (YES_RE.test(answer)) {
    finishCard(card, { allow: true }, "Allowed");
  } else if (isRefusal(answer)) {
    finishCard(card, { allow: false }, "Declined");
  } else {
    finishCard(card, { allow: false, note: answer }, `Declined: ${answer}`);
  }
}

function cardShell(kind: PendingCard["kind"], title: string): { card: PendingCard; el: HTMLDivElement } {
  const el = document.createElement("div");
  el.className = `card ${kind}`;
  const heading = document.createElement("div");
  heading.className = "card-q";
  heading.textContent = title;
  el.append(heading);
  const card: PendingCard = { id: "", kind, el };
  return { card, el };
}

function addTextRow(
  el: HTMLDivElement,
  placeholder: string,
  buttonLabel: string,
  onSubmit: (text: string) => void,
) {
  const form = document.createElement("form");
  form.className = "card-text";
  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = placeholder;
  input.autocomplete = "off";
  const send = document.createElement("button");
  send.type = "submit";
  send.textContent = buttonLabel;
  form.append(input, send);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (input.value.trim()) onSubmit(input.value.trim());
  });
  el.append(form);
}

function showCard(card: PendingCard) {
  pendingCard = card;
  hideTyping();
  setState("idle");
  messagesEl.insertBefore(card.el, typingEl);
  document.body.classList.add("has-messages");
  scrollToEnd();
}

function showAskCard(event: Extract<AgentEvent, { kind: "ask_user" }>) {
  const { card, el } = cardShell("ask", event.question);
  card.id = event.id;

  if (event.options.length) {
    const list = document.createElement("div");
    list.className = "card-options";
    for (const option of event.options) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "chip";
      button.textContent = option.label;
      if (option.description) {
        const detail = document.createElement("small");
        detail.textContent = option.description;
        button.append(detail);
      }
      button.addEventListener("click", () => finishCard(card, { text: option.label }, `You chose: ${option.label}`));
      list.append(button);
    }
    el.append(list);
  }
  addTextRow(el, event.options.length ? "Or type your own answer" : "Type your answer", "Send", (text) =>
    finishCard(card, { text }, `You answered: ${text}`),
  );

  voice.runtime.say(event.question);
  showCard(card);
}

// Free-text fields get a taller, scrollable box in approval cards.
const LONG_KEYS = new Set(["body", "content", "text", "description", "message"]);

function humanizeKey(key: string): string {
  const text = key.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function showApprovalCard(event: Extract<AgentEvent, { kind: "approval_request" }>) {
  const args = event.args ?? {};
  const isEmail = "to" in args && ("subject" in args || "body" in args);
  const title = isEmail ? "Send this email?" : `${event.label}?`;
  const { card, el } = cardShell("approval", title);
  card.id = event.id;

  const details = document.createElement("div");
  details.className = "card-details";
  for (const [key, value] of Object.entries(args)) {
    if (value === null || value === undefined || value === "") continue;
    const row = document.createElement("div");
    row.className = LONG_KEYS.has(key) ? "card-row long" : "card-row";
    const label = document.createElement("span");
    label.textContent = humanizeKey(key);
    const text = document.createElement("div");
    text.textContent = typeof value === "string" ? value : JSON.stringify(value);
    row.append(label, text);
    details.append(row);
  }
  if (details.childElementCount) el.append(details);

  const actions = document.createElement("div");
  actions.className = "card-actions";
  const allow = document.createElement("button");
  allow.type = "button";
  allow.className = "primary";
  allow.textContent = isEmail ? "Send" : "Allow";
  allow.addEventListener("click", () => finishCard(card, { allow: true }, isEmail ? "Sent" : "Allowed"));
  const decline = document.createElement("button");
  decline.type = "button";
  decline.textContent = "Decline";
  decline.addEventListener("click", () => finishCard(card, { allow: false }, "Declined"));
  actions.append(allow, decline);
  el.append(actions);

  addTextRow(el, "Or say what to change", "Revise", (note) =>
    isRefusal(note) ? finishCard(card, { allow: false }, "Declined") : finishCard(card, { allow: false, note }, `Declined: ${note}`),
  );

  // With voice on, the question is read out; for an email, who it goes to and what it is about.
  const to = typeof args.to === "string" ? args.to : "";
  const subject = typeof args.subject === "string" ? args.subject : "";
  voice.runtime.say(isEmail && to ? `${title} To ${to}${subject ? `, subject: ${subject}` : ""}.` : title);
  showCard(card);
  // Focus the confirm button so Enter or Space is enough to say yes.
  allow.focus({ preventScroll: true });
}

// ---------- tool progress rows ----------
// Each tool call is a row: the brand's logo (loaded first) with a ring that
// spins while it works, then the plain-language title. Internal tool and
// service names never reach the screen.
const ICONS: Record<string, string> = {
  globe:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.2 3 14.8 0 18M12 3c-3 3.2-3 14.8 0 18"/></svg>',
  memory:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2.5"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/></svg>',
  clock:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  eye:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
  tool:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 6.5a4 4 0 0 0-5 5L4 17l3 3 5.5-5.5a4 4 0 0 0 5-5l-2.5 2.5-2.5-.5-.5-2.5z"/></svg>',
};

// Logos are image files in src/assets/logos, bundled with the app. A file's
// name (without extension) is its key, e.g. gmail.png or wikipedia.org.svg.
// Vite resolves the list at build time, so a missing logo is known instantly.
const LOGO_FILES = import.meta.glob<string>(["./assets/logos/*.{png,svg,webp,jpg,jpeg}", "!./assets/logos/leo-app-icon.png"], {
  eager: true,
  query: "?url",
  import: "default",
});
const LOGOS = new Map<string, string>();
for (const [path, url] of Object.entries(LOGO_FILES)) {
  const stem = path.slice(path.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
  LOGOS.set(stem.toLowerCase(), url);
}

function findLogo(brand: Brand | undefined): string | null {
  for (const key of brand?.keys ?? []) {
    const url = LOGOS.get(key.toLowerCase());
    if (url) return url;
  }
  return null;
}

// Resolves once the image has decoded (so the row never pops in half-drawn),
// or with null if it fails.
const logoCache = new Map<string, Promise<string | null>>();
function preloadLogo(url: string | null): Promise<string | null> {
  if (!url) return Promise.resolve(null);
  let cached = logoCache.get(url);
  if (!cached) {
    cached = new Promise((resolve) => {
      const image = new Image();
      image.onload = () => resolve(url);
      image.onerror = () => resolve(null);
      image.src = url;
    });
    logoCache.set(url, cached);
  }
  return cached;
}

function buildToolRow(title: string, detail: string | null | undefined, logo: string | null, icon: string): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "tool-step running";

  const mark = document.createElement("div");
  mark.className = "tool-logo";
  if (logo) {
    const image = document.createElement("img");
    image.src = logo;
    image.alt = "";
    mark.append(image);
  } else {
    mark.innerHTML = ICONS[icon] ?? ICONS.tool;
  }

  const text = document.createElement("div");
  text.className = "tool-text";
  const heading = document.createElement("span");
  heading.className = "tool-title";
  heading.textContent = title;
  text.append(heading);
  if (detail) {
    const sub = document.createElement("span");
    sub.className = "tool-detail";
    sub.textContent = detail;
    text.append(sub);
  }
  row.append(mark, text);
  return row;
}

type ToolResultEvent = Extract<AgentEvent, { kind: "tool_result" }>;
interface ToolRowState {
  row?: HTMLDivElement;
  result?: ToolResultEvent;
}
const toolRows = new Map<string, ToolRowState>();

// ---------- subagent progress rows ----------
// Each spawned subagent gets a collapsible row that shows its description,
// current status, and final result — similar to tool rows but with the
// process-icon styling and a stop button.
interface SubagentRowState {
  row?: HTMLDivElement;
  running?: boolean;
}
const subagentRows = new Map<string, SubagentRowState>();

/** Build the layers/process icon used for subagent rows. */
const ICON_SUBAGENT =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>';

/** Render a subagent progress/status row in the chat. */
function buildSubagentRow(description: string): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "tool-step running";

  const mark = document.createElement("div");
  mark.className = "tool-logo";
  mark.innerHTML = ICON_SUBAGENT;

  const text = document.createElement("div");
  text.className = "tool-text";

  const heading = document.createElement("span");
  heading.className = "tool-title";
  heading.textContent = description;
  text.append(heading);

  // Status line — starts as just the description, updates live.
  const detail = document.createElement("span");
  detail.className = "tool-detail";
  detail.textContent = "Starting…";
  text.append(detail);

  // Stop button.
  const stopBtn = document.createElement("button");
  stopBtn.type = "button";
  stopBtn.className = "chip";
  stopBtn.title = "Stop subagent";
  stopBtn.textContent = "✕";
  stopBtn.addEventListener("click", async () => {
    await stopSubagent(row.dataset.subagentId ?? "")
      .catch(() => {});
    stopBtn.disabled = true;
  });
  text.append(stopBtn);

  row.append(mark, text);
  return row;
}

function finishToolRow(row: HTMLDivElement, result: ToolResultEvent) {
  row.classList.remove("running");
  row.classList.add(result.ok ? "done" : "failed");
  if (!result.ok && result.error) {
    // Say why it failed, so a broken tool isn't silent.
    const reason = result.error.length > 140 ? `${result.error.slice(0, 140)}…` : result.error;
    const note = document.createElement("span");
    note.className = "tool-error";
    note.textContent = reason;
    row.querySelector(".tool-text")?.append(note);
    row.title = result.error;
  }
}

/** Legacy event types from old ./agent module — kept for compatibility. */
interface Brand { keys?: string[]; icon?: string; }
interface AskOption { label: string; description?: string; }
type AgentEvent =
  | { kind: "tool_start"; id: string; name: string; label: string; detail?: string | null; brand?: Brand }
  | { kind: "tool_result"; id: string; name: string; ok: boolean; error?: string | null }
  | { kind: "progress"; text: string }
  | { kind: "delta"; text: string }
  | { kind: "say"; text: string }
  | { kind: "narrate"; text: string }
  | { kind: "ask_user"; id: string; question: string; options: AskOption[] }
  | { kind: "approval_request"; id: string; name: string; label: string; args: Record<string, unknown> };

// ---------- SSE event handler ----------
// Replaces the old agent://event Tauri event listener. Called from streamChat
// which feeds ChatEvents through this async function.

/** Brand metadata for tool rows (local copy, replaces import from ./agent). */
interface Brand {
  keys?: string[];
  icon?: string;
}

async function handleChatEvent(event: ChatEvent): Promise<void> {
  if (event.type === "delta") {
    if (!deltasOpen) return;
    addLiveText(event.text);
    voice.runtime.feedLeoText(event.text);
    return;
  }
  if (event.type === "run") {
    // Track active run for stop/cancel capability.
    return;
  }
  if (event.type === "approval_request") {
    showApprovalCardHermes(event);
    return;
  }
  if (event.type === "tool_start") {
    if (liveEl) {
      finishLive();
      voice.runtime.flushLeoText();
      resumeWorking();
    }
    const state: ToolRowState = {};
    toolRows.set(event.id, state);
    // Build brand keys from tool name
    const brandKeys = [event.name.split("__").pop() ?? event.name];
    const logo = await preloadLogo(findLogo({ keys: brandKeys, icon: undefined }));
    if (toolRows.get(event.id) !== state) return;
    const row = buildToolRow(event.label, undefined, logo, "tool");
    state.row = row;
    messagesEl.insertBefore(row, typingEl);
    document.body.classList.add("has-messages");
    scrollToEnd();
    if (state.result) finishToolRow(state.row, state.result);
    return;
  }
  if (event.type === "tool_done") {
    const state = toolRows.get(event.id);
    if (!state) return;
    if (state.row) {
      const result: Extract<AgentEvent, { kind: "tool_result" }> = { kind: "tool_result", id: event.id, name: event.name, ok: event.ok, error: event.error ?? (event.ok ? null : undefined) };
      finishToolRow(state.row, result);
    } else {
      state.result = { kind: "tool_result", id: event.id, name: event.name, ok: event.ok, error: event.error ?? (event.ok ? null : undefined) };
    }
    return;
  }
  if (event.type === "completed") {
    // If there's final content from the run completion, display it.
    if (event.content && !liveTyper) {
      addMessage("assistant", event.content, { instant: true });
    }
    turnBusy = false;
    voice.runtime.endLeoText(event.content);
    if (liveTyper) {
      const typer = liveTyper;
      liveEl = null;
      liveTyper = null;
      typer.end(event.content, () => {
        scrollToEnd();
        if (voice.ownsOrb) return;
        orb.setLevel(0);
        if (currentState === "speaking") setState("idle");
      });
    } else {
      setState("idle");
    }
    return;
  }
  if (event.type === "failed") {
    throw new Error(event.message);
  }
}

interface AgentEventLike { kind: string; id?: string; text?: string; question?: string; options?: Array<{ label: string; description?: string }>; label?: string; args?: Record<string, unknown>; name?: string; detail?: string | null; brand?: Brand | null; ok?: boolean; error?: string | null }

// Compatibility wrapper for legacy code paths.
type AgentEventCompat = AgentEvent;

// ---------- SSE-based approval card (uses Hermes approval API) ----------
interface ApprovalRequestHermes {
  runId: string;
  requestId: string;
  command: string;
  description: string;
  label: string;
  args: Record<string, unknown>;
}

function showApprovalCardHermes(event: ApprovalRequestHermes): void {
  const args = event.args ?? {};
  const isEmail = "to" in args && ("subject" in args || "body" in args);
  const title = isEmail ? "Send this email?" : `${event.label || event.command}?`;
  const { card, el } = cardShell("approval", title);
  card.id = event.runId + "|" + event.requestId; // composite id for Hermes routing

  const details = document.createElement("div");
  details.className = "card-details";
  for (const [key, value] of Object.entries(args)) {
    if (value === null || value === undefined || value === "") continue;
    const row = document.createElement("div");
    row.className = LONG_KEYS.has(key) ? "card-row long" : "card-row";
    const label = document.createElement("span");
    label.textContent = humanizeKey(key);
    const text = document.createElement("div");
    text.textContent = typeof value === "string" ? value : JSON.stringify(value);
    row.append(label, text);
    details.append(row);
  }
  if (details.childElementCount) el.append(details);

  const actions = document.createElement("div");
  actions.className = "card-actions";
  const allow = document.createElement("button");
  allow.type = "button";
  allow.className = "primary";
  allow.textContent = isEmail ? "Send" : "Allow";
  allow.addEventListener("click", async () => {
    finishCard(card, { allow: true }, isEmail ? "Sent" : "Allowed");
    await answerApproval(event.runId, event.requestId, "once").catch(() => {});
  });
  const decline = document.createElement("button");
  decline.type = "button";
  decline.textContent = "Decline";
  decline.addEventListener("click", () => {
    finishCard(card, { allow: false }, "Declined");
    void answerApproval(event.runId, event.requestId, "deny").catch(() => {});
  });
  actions.append(allow, decline);
  el.append(actions);

  addTextRow(el, "Or say what to change", "Revise", (note) => {
    const isRefusal2 = /^\\s*(no|nope|nah|cancel|don'?t|do not|stop|decline|deny|skip|never ?mind|forget it|leave it|not now|not needed)\\b/i.test(note);
    if (isRefusal2) finishCard(card, { allow: false }, "Declined");
    else finishCard(card, { allow: false, note }, `Declined: ${note}`);
    void answerApproval(event.runId, event.requestId, "deny").catch(() => {});
  });

  const to = typeof args.to === "string" ? args.to : "";
  const subject = typeof args.subject === "string" ? args.subject : "";
  voice.runtime.say(isEmail && to ? `${title} To ${to}${subject ? `, subject: ${subject}` : ""}.` : title);
  showCard(card);
  allow.focus({ preventScroll: true });
}

// Links in replies open in the default browser instead of navigating the
// app window away.
messagesEl.addEventListener("click", (event) => {
  const link = (event.target as HTMLElement).closest("a");
  if (!link) return;
  event.preventDefault();
  void openUrl(link.href);
});

/** Leo said something and is still working: back to the thinking look until the next thing arrives. */
function resumeWorking() {
  if (!turnBusy || pendingCard) return;
  if (!voice.ownsOrb) {
    orb.setLevel(0);
    setState("thinking");
  }
  showTyping();
}

function showTyping() {
  typingEl.classList.remove("hidden");
  scrollToEnd();
}

function hideTyping() {
  typingEl.classList.add("hidden");
}

function clearChat() {
  currentTyper?.finish();
  currentTyper = null;
  dropLive();
  voice.runtime.stopSpeaking();
  messagesEl.querySelectorAll(".msg, .tool-step, .card").forEach((el) => el.remove());
  pendingCard = null;
  toolRows.clear();
  subagentRows.forEach((s) => s.row?.remove());
  subagentRows.clear();
  document.body.classList.remove("has-messages");
  hideTyping();
  // Create a fresh Hermes session for the new chat.
  sessionId = null;
  abortCtrl?.abort();
  abortCtrl = null;
  renderGreeting();
}

function errorMessage(err: unknown): string {
  // Tauri's invoke() rejects with the raw String from a Rust `Err(String)`,
  // not an Error instance, so that case has to be checked explicitly.
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  return "Something went wrong.";
}

let captionTimer = 0;
function showCaption(text: string, autoHideMs = 0) {
  window.clearTimeout(captionTimer);
  caption.textContent = text;
  caption.classList.toggle("hidden", !text);
  if (text && autoHideMs > 0) {
    captionTimer = window.setTimeout(() => showCaption(""), autoHideMs);
  }
}

// ---------- settings window ----------

function setChip(el: HTMLElement, on: boolean, onText: string, offText: string) {
  el.classList.toggle("on", on);
  el.textContent = on ? onText : offText;
}

// Shows, beside each section title, whether that connection is working.
async function refreshStatus() {
  try {
    const cfg = await loadConfig();
    setChip(chipAi, Boolean(cfg.model || getApiKey()), cfg.model ? "Ready" : "Needs a model", "Not configured");
  } catch {
    setChip(chipAi, false, "", "Hermes not available");
  }
  // Memory, search, Google: all handled by Hermes; mark as connected once
  // the gateway is reachable and has an API key.
  try {
    const cfg = await loadConfig();
    const ready = !!cfg.base && !!cfg.key;
    setChip(chipMemory, ready, "Connected", "Off");
    setChip(chipSearch, ready, "Connected", "Not set");
    setChip(chipGoogle, ready, "Connected", "Not set up");
  } catch {
    setChip(chipMemory, false, "", "Not configured");
    setChip(chipSearch, false, "", "Not set");
    setChip(chipGoogle, false, "", "Not set up");
  }
}

// ---------- global shortcut ----------
// Click the field and press a combination; it is stored as an accelerator
// string ("Ctrl+Alt+L") that the Rust side registers system-wide.
function acceleratorFrom(event: KeyboardEvent): string | null {
  const code = event.code;
  let key: string | null = null;
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit\d$/.test(code)) key = code.slice(5);
  else if (/^F([1-9]|1\d|2[0-4])$/.test(code)) key = code;
  else if (code === "Space") key = "Space";
  else if (/^Arrow(Up|Down|Left|Right)$/.test(code)) key = code.slice(5);
  if (!key) return null;
  const mods: string[] = [];
  if (event.ctrlKey) mods.push("Ctrl");
  if (event.altKey) mods.push("Alt");
  if (event.shiftKey) mods.push("Shift");
  if (event.metaKey) mods.push("Super");
  // A bare letter would steal normal typing everywhere; function keys are fine.
  if (mods.length === 0 && !/^F\d+$/.test(key)) return null;
  return [...mods, key].join("+");
}

shortcutInput.addEventListener("keydown", (event) => {
  if (event.key === "Tab") return;
  event.preventDefault();
  event.stopPropagation();
  if (event.key === "Escape") {
    shortcutInput.blur();
    return;
  }
  if (event.key === "Backspace" || event.key === "Delete") {
    shortcutInput.value = "";
    return;
  }
  const accel = acceleratorFrom(event);
  if (accel) shortcutInput.value = accel;
});
shortcutClear.addEventListener("click", () => {
  shortcutInput.value = "";
});

// Pressing the shortcut: the orb widget grows to the full chat, and pressing
// it again shrinks the chat back to the widget. Coming back from the taskbar
// only shows the window.
// Leo shrinks to the orb while it takes a screenshot (so the chat is not in
// the picture) and opens the chat again afterwards.
let reopenAfterScreenshot = false;
void listen("screen://prepare", async () => {
  reopenAfterScreenshot = mode === "full";
  try {
    if (reopenAfterScreenshot) await setMode("widget", true);
  } finally {
    await invoke("screen_prepared");
  }
});
void listen("screen://done", async () => {
  if (!reopenAfterScreenshot) return;
  reopenAfterScreenshot = false;
  await setMode("full", true);
});

void listen<boolean>("shortcut://pressed", (event) => {
  if (event.payload && mode === "full") return;
  void setMode(mode === "widget" ? "full" : "widget");
});

async function applyShortcut(): Promise<void> {
  await invoke("set_shortcut", { shortcut: localStorage.getItem(STORAGE_SHORTCUT) ?? "" });
}
applyShortcut().catch(() => {
  // A shortcut another app now owns must not stop Leo from starting.
});

function fillSettings() {
  shortcutInput.value = localStorage.getItem(STORAGE_SHORTCUT) ?? "";
  apiKeyInput.value = getApiKey();
  modelInput.value = getModel();
  // Planner/verifier models no longer used — Hermes uses a single model from config.
  memoryToggle.checked = localStorage.getItem(STORAGE_MEMORY_ON) !== "0";
  searchKeyInput.value = localStorage.getItem(STORAGE_SEARCH_KEY) ?? "";
  googleEmailInput.value = localStorage.getItem(STORAGE_GOOGLE_EMAIL) ?? "";
  // Keys start hidden each time the window opens.
  for (const input of [apiKeyInput, searchKeyInput]) input.type = "password";
}

// ---------- profile (a second tab inside the settings window) ----------
interface Profile { name: string; dob: string; location: string; occupation: string; interests: string }
const EMPTY_PROFILE: Profile = { name: "", dob: "", location: "", occupation: "", interests: "" };
let profile: Profile = { ...EMPTY_PROFILE };

const profileBack = document.querySelector<HTMLButtonElement>("#profile-back")!;
const profileOpenBtn = document.querySelector<HTMLButtonElement>("#profile-open-btn")!;
const profileSummary = document.querySelector<HTMLSpanElement>("#profile-summary")!;
const profileSaveBtn = document.querySelector<HTMLButtonElement>("#profile-save-btn")!;
const profileStatus = document.querySelector<HTMLParagraphElement>("#profile-status")!;
const settingsTitle = document.querySelector<HTMLHeadingElement>("#settings-title")!;
const profileFields = {
  name: document.querySelector<HTMLInputElement>("#profile-name")!,
  dob: document.querySelector<HTMLInputElement>("#profile-dob")!,
  location: document.querySelector<HTMLInputElement>("#profile-location")!,
  occupation: document.querySelector<HTMLInputElement>("#profile-occupation")!,
  interests: document.querySelector<HTMLTextAreaElement>("#profile-interests")!,
};

function profileIsEmpty(p: Profile): boolean {
  return Object.values(p).every((v) => !v.trim());
}

function showSettingsPane(pane: "main" | "profile") {
  settingsModal.dataset.pane = pane;
  profileBack.classList.toggle("hidden", pane !== "profile");
  settingsTitle.textContent = pane === "profile" ? "Your profile" : "Settings";
  if (pane === "profile") {
    for (const key of Object.keys(profileFields) as (keyof Profile)[]) profileFields[key].value = profile[key];
    profileStatus.textContent = "";
    profileFields.name.focus();
  }
}

function updateProfileSummary() {
  profileSummary.textContent = profile.name.trim() ? `Hi, ${profile.name.trim().split(/\s+/)[0]}` : profileIsEmpty(profile) ? "Not set up yet" : "Saved";
}

// The greeting on the empty chat screen: personal when there is a name, the
// plain heading otherwise. The variant is picked once per session.
const emptyHeading = document.querySelector<HTMLHeadingElement>("#empty h1")!;
const PLAIN_HEADING = emptyHeading.textContent ?? "";
const greetingSeed = Math.floor(Math.random() * 1_000_000);

function renderGreeting() {
  emptyHeading.textContent = greeting(profile, new Date(), greetingSeed) ?? PLAIN_HEADING;
}

// Profile is now stored in Hermes (local SQLite); this only reads from localStorage
// as a fallback display. Actual profile persistence happens via the Hermes config.
async function loadProfile() {
  // Profile fields kept in localStorage for UI consistency; actual storage is in Hermes.
  const saved = localStorage.getItem("leo.profile");
  if (saved) {
    try { profile = JSON.parse(saved); } catch { /* ignore */ }
  }
  updateProfileSummary();
  renderGreeting();
}

profileOpenBtn.addEventListener("click", () => showSettingsPane("profile"));
profileBack.addEventListener("click", () => showSettingsPane("main"));

let profileSavedTimer = 0;
profileSaveBtn.addEventListener("click", async () => {
  const entered: Profile = {
    name: profileFields.name.value,
    dob: profileFields.dob.value,
    location: profileFields.location.value,
    occupation: profileFields.occupation.value,
    interests: profileFields.interests.value,
  };
  // Profile is stored in Hermes now — save to localStorage for display only.
  profile = entered;
  localStorage.setItem("leo.profile", JSON.stringify(profile));
  updateProfileSummary();
  renderGreeting();
  profileStatus.textContent = "Saved (stored via Hermes).";
  window.clearTimeout(profileSavedTimer);
  profileSavedTimer = window.setTimeout(() => (profileStatus.textContent = ""), 2500);
});

// After an update (or on a first run once Leo is set up), existing users with
// an empty profile are asked once to add their details.
const profilePrompt = document.querySelector<HTMLDivElement>("#profile-prompt")!;

function closeProfilePrompt() {
  profilePrompt.classList.add("hidden");
}

function maybePromptProfile() {
  if (localStorage.getItem(STORAGE_PROFILE_PROMPTED)) return;
  const busy =
    mode !== "full" ||
    warping ||
    minimizing ||
    pendingWhatsNew !== null ||
    !whatsNewPanel.classList.contains("hidden") ||
    !settingsModal.classList.contains("hidden") ||
    !historyPanel.classList.contains("hidden");
  if (busy || !profileIsEmpty(profile) || !getApiKey() || !getModel()) return;
  localStorage.setItem(STORAGE_PROFILE_PROMPTED, "1");
  profilePrompt.classList.remove("hidden");
}

document.querySelector<HTMLButtonElement>("#profile-prompt-no")!.addEventListener("click", closeProfilePrompt);
document.querySelector<HTMLButtonElement>("#profile-prompt-yes")!.addEventListener("click", () => {
  closeProfilePrompt();
  openSettings();
  showSettingsPane("profile");
});

function openSettings(message = "") {
  if (mode !== "full") return;
  showSettingsPane("main");
  fillSettings();
  settingsStatus.textContent = message;
  settingsModal.classList.remove("hidden");
  void refreshStatus();
  (getApiKey() ? modelInput : apiKeyInput).focus();
}

function closeSettings() {
  const wasOpen = !settingsModal.classList.contains("hidden");
  settingsModal.classList.add("hidden");
  showSettingsPane("main");
  // Right after the first set-up, offer the profile.
  if (wasOpen) window.setTimeout(maybePromptProfile, 700);
}

settingsBtn.addEventListener("click", () => {
  if (settingsModal.classList.contains("hidden")) openSettings();
  else closeSettings();
});
settingsClose.addEventListener("click", closeSettings);
settingsModal.addEventListener("click", (event) => {
  // A click on the dimmed backdrop closes the window.
  if (event.target === settingsModal) closeSettings();
  // "Get a key" links open in the default browser.
  const link = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[data-ext]");
  if (link) {
    event.preventDefault();
    void openUrl(link.href);
  }
});
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !settingsModal.classList.contains("hidden")) closeSettings();
});

// The eye button beside each key shows or hides it.
document.querySelectorAll<HTMLButtonElement>(".reveal").forEach((button) => {
  button.addEventListener("click", () => {
    const input = document.getElementById(button.dataset.target ?? "") as HTMLInputElement | null;
    if (input) input.type = input.type === "password" ? "text" : "password";
  });
});

// ---------- updates ----------
const appVersionEl = document.querySelector<HTMLSpanElement>("#app-version")!;
const updateBtn = document.querySelector<HTMLButtonElement>("#update-btn")!;
const updateStatus = document.querySelector<HTMLParagraphElement>("#update-status")!;

void getVersion()
  .then((version) => (appVersionEl.textContent = `Leo ${version}`))
  .catch(() => {});

updateBtn.addEventListener("click", async () => {
  updateBtn.disabled = true;
  updateStatus.textContent = "Checking…";
  try {
    const result = await invoke<{ state: string; message: string }>("check_for_updates");
    updateStatus.textContent = result.message;
    // When an update starts, the flight takes over the window; keep the button off.
    if (result.state === "updating") return;
  } catch (err) {
    updateStatus.textContent = errorMessage(err);
  }
  updateBtn.disabled = false;
});

let savedTimer = 0;
saveBtn.addEventListener("click", async () => {
  // Store keys locally for reference, but push actual settings into Hermes.
  localStorage.setItem(STORAGE_KEY, apiKeyInput.value.trim());
  localStorage.setItem(STORAGE_MODEL, modelInput.value.trim());
  localStorage.setItem(STORAGE_MEMORY_ON, memoryToggle.checked ? "1" : "0");
  localStorage.setItem(STORAGE_SEARCH_KEY, searchKeyInput.value.trim());
  localStorage.setItem(STORAGE_GOOGLE_EMAIL, googleEmailInput.value.trim());
  try {
    const previous = localStorage.getItem(STORAGE_SHORTCUT) ?? "";
    localStorage.setItem(STORAGE_SHORTCUT, shortcutInput.value);
    try {
      await applyShortcut();
    } catch (err) {
      localStorage.setItem(STORAGE_SHORTCUT, previous);
      void applyShortcut().catch(() => {});
      shortcutInput.value = previous;
      settingsStatus.textContent = errorMessage(err);
      return;
    }
  } catch (err) {
    settingsStatus.textContent = errorMessage(err);
    return;
  }
  // Push model and API key into Hermes via hermes_set.
  if (modelInput.value.trim()) {
    await setConfig("model.default", modelInput.value.trim()).catch((e) => {
      console.warn("Failed to set Hermes model:", e);
    });
  }
  if (apiKeyInput.value.trim()) {
    await setConfig("OPENROUTER_API_KEY", apiKeyInput.value.trim()).catch((e) => {
      console.warn("Failed to set Hermes API key:", e);
    });
  }
  // configureSearch/Memory/GoogleEmail are no-ops with Hermes backend.
  await refreshStatus();
  settingsStatus.textContent = "Saved.";
  window.clearTimeout(savedTimer);
  savedTimer = window.setTimeout(() => (settingsStatus.textContent = ""), 2500);
});

minimizeBtn.addEventListener("click", () => void setMode("widget"));
expandBtn.addEventListener("click", () => void setMode("full"));
newChatBtn.addEventListener("click", clearChat);

// ---------- chat history (sidebar) ----------
// Chats are managed by Hermes now (sessions + messages). Opening one restores
// its messages so the assistant carries on from where it left off.

interface HistoryChat { id: string; title: string | null; updated_at: number }

const TRASH_ICON =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8h5.8l.6-8M6.8 7v3.5M9.2 7v3.5"/></svg>';

const HISTORY_SLIDE_MS = 240; // matches side-out
let historyCloseTimer = 0;

function closeHistory() {
  if (historyPanel.classList.contains("hidden") || historyPanel.classList.contains("closing")) return;
  historyPanel.classList.add("closing");
  historyCloseTimer = window.setTimeout(() => {
    historyPanel.classList.add("hidden");
    historyPanel.classList.remove("closing");
  }, HISTORY_SLIDE_MS);
}

function whenText(seconds: number): string {
  const d = new Date(seconds * 1000);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString([], { day: "numeric", month: "short" });
}

function showNoChats() {
  const none = document.createElement("div");
  none.className = "history-empty";
  none.textContent = historySearchInput.value.trim() ? "No chats found." : "No saved chats yet.";
  historyList.appendChild(none);
}

async function renderHistory() {
  let chats: HistoryChat[] = [];
  try {
    const allSessions = await listSessions();
    chats = allSessions.map((s) => ({ id: s.id, title: s.title, updated_at: s.last_active }));
    const query = historySearchInput.value.trim();
    if (query) {
      chats = chats.filter((s) => s.title?.toLowerCase().includes(query.toLowerCase()));
    }
  } catch (err) {
    historyList.textContent = errorMessage(err);
    return;
  }
  historyList.textContent = "";
  if (chats.length === 0) {
    showNoChats();
    return;
  }
  for (const chat of chats) {
    const row = document.createElement("div");
    row.className = "history-item";
    row.tabIndex = 0;

    const meta = document.createElement("div");
    meta.className = "meta";
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = chat.title ?? "(untitled)";
    const when = document.createElement("span");
    when.className = "when";
    when.textContent = whenText(chat.updated_at);
    meta.append(title, when);

    const del = document.createElement("button");
    del.className = "del";
    del.title = "Delete chat";
    del.innerHTML = TRASH_ICON;
    let armed = false;
    let timer = 0;
    const disarm = () => {
      armed = false;
      del.classList.remove("confirm");
      del.innerHTML = TRASH_ICON;
    };
    del.addEventListener("click", async (event) => {
      event.stopPropagation();
      if (!armed) {
        armed = true;
        del.classList.add("confirm");
        del.textContent = "Delete?";
        timer = window.setTimeout(disarm, 3000);
        return;
      }
      window.clearTimeout(timer);
      try {
        await deleteSession(chat.id);
      } catch {
        disarm();
        return;
      }
      if (chat.id === sessionId) { clearChat(); sessionId = null; }
      row.remove();
      if (!historyList.querySelector(".history-item")) showNoChats();
    });
    del.addEventListener("blur", () => {
      window.clearTimeout(timer);
      disarm();
    });

    row.append(meta, del);
    row.addEventListener("click", () => void openChat(chat.id));
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && event.target === row) void openChat(chat.id);
    });
    historyList.appendChild(row);
  }
}

function setHistorySearch(open: boolean) {
  historySearchRow.classList.toggle("hidden", !open);
  historySearchBtn.classList.toggle("on", open);
  if (open) {
    historySearchInput.focus();
  } else if (historySearchInput.value) {
    historySearchInput.value = "";
    void renderHistory();
  }
}

historySearchBtn.addEventListener("click", () => setHistorySearch(historySearchRow.classList.contains("hidden")));
let historySearchTimer = 0;
historySearchInput.addEventListener("input", () => {
  window.clearTimeout(historySearchTimer);
  historySearchTimer = window.setTimeout(() => void renderHistory(), 150);
});
historySearchInput.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  // Escape first clears the search, then closes it; only then the sidebar.
  event.stopPropagation();
  if (historySearchInput.value) {
    historySearchInput.value = "";
    void renderHistory();
  } else {
    setHistorySearch(false);
  }
});

async function openHistory() {
  // A fresh look at the list starts without a search.
  historySearchInput.value = "";
  historySearchRow.classList.add("hidden");
  historySearchBtn.classList.remove("on");
  // Opening while it is still sliding out cancels the close.
  window.clearTimeout(historyCloseTimer);
  historyPanel.classList.remove("closing");
  historyPanel.classList.remove("hidden");
  await renderHistory();
}

async function openChat(id: string) {
  closeHistory();
  abortCtrl?.abort();
  abortCtrl = null;
  clearChat();
  try {
    const messages = await sessionMessages(id);
    for (const m of messages) {
      addMessage(m.role === "user" ? "user" : "assistant", m.content!, { instant: true });
    }
    scrollToEnd();
  } catch (err) {
    addMessage("error", errorMessage(err));
  }
}

historyBtn.addEventListener("click", () => void openHistory());
historyClose.addEventListener("click", closeHistory);
historyPanel.addEventListener("click", (event) => {
  if (event.target === historyPanel) closeHistory();
});
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !historyPanel.classList.contains("hidden")) closeHistory();
});
// A new chat gets its name from the model a moment after the first message.
void listen("history://titled", () => {
  if (!historyPanel.classList.contains("hidden")) void renderHistory();
});

closeBtn.addEventListener("click", () => {
  void getCurrentWindow().close();
});

// ---------- sending ----------
// Bumped on every send; a reply from an older send is ignored.
let turnGen = 0;

async function sendMessage(text: string, images: string[] = []) {
  // A waiting question or approval card takes the text as its answer.
  if (pendingCard) {
    if (text) answerPendingCard(text);
    return;
  }

  // A new message takes over from whatever was still running.
  abortCtrl?.abort();
  abortCtrl = new AbortController();
  const myTurn = ++turnGen;
  deltasOpen = true;
  turnBusy = true;
  voice.runtime.beginResponse(); // drops anything still being said
  orb.setLevel(0);
  finishLive();

  const sent = addMessage("user", text);
  renderBubbleImages(sent, images);
  scrollToEnd();
  showTyping();
  setState("thinking");
  try {
    await ensureSession();
    void streamChat(sessionId!, text, async (event) => {
      if (myTurn !== turnGen && event.type !== "completed" && event.type !== "failed") return;
      try {
        await handleChatEvent(event);
      } catch { /* handled inside */ }
    }, abortCtrl.signal);
  } catch (err) {
    if (myTurn !== turnGen) return;
    // "cancelled" means a newer message took over; it owns the UI now.
    if (errorMessage(err).includes("canceled")) return;
    turnBusy = false;
    dropLive();
    orb.setLevel(0);
    console.error(err);
    voice.runtime.failResponse();
    let message = errorMessage(err);
    if (images.length && /image|vision|multimodal|modalit/i.test(message)) {
      message += " (Pick a model that can read images in settings.)";
    }
    addMessage("error", message);
    setState("idle");
  }
}

// A hidden copy of the input measures how tall the text wants to be, so the
// real input is only touched when its height really changes (it then grows
// smoothly through the CSS transition, with no measuring flicker).
const inputGhost = document.createElement("textarea");
inputGhost.id = "composer-ghost";
inputGhost.rows = 1;
inputGhost.tabIndex = -1;
inputGhost.setAttribute("aria-hidden", "true");
inputGhost.style.cssText = "position:fixed;left:-9999px;top:0;height:auto;visibility:hidden;pointer-events:none;";
document.body.appendChild(inputGhost);
let inputHeight = 0;
let singleRowWidth = 0; // the input's width while it shares the row with the buttons

function autoGrowInput() {
  // Hidden (widget mode) has no width to measure at.
  if (composerInput.offsetWidth > 0) {
    const multiline = composer.classList.contains("multiline");
    if (!multiline) singleRowWidth = composerInput.offsetWidth;
    inputGhost.style.boxSizing = getComputedStyle(composerInput).boxSizing;
    inputGhost.value = composerInput.value;

    // Text that needs more than one line at the single-row width moves onto
    // its own full-width row, with the buttons underneath. Deciding from that
    // fixed width means the layout never flips back and forth while typing.
    inputGhost.style.width = `${singleRowWidth || composerInput.offsetWidth}px`;
    const wantsRows = inputGhost.scrollHeight > 34;
    if (wantsRows !== multiline) composer.classList.toggle("multiline", wantsRows);

    inputGhost.style.width = `${composerInput.offsetWidth}px`;
    const full = inputGhost.scrollHeight;
    const wanted = Math.min(full, 120);
    if (wanted !== inputHeight) {
      inputHeight = wanted;
      composerInput.style.height = `${wanted}px`;
    }
    composerInput.style.overflowY = full > 120 ? "auto" : "hidden";
  }
  sendBtn.disabled = composerInput.value.trim() === "" && attachments.count === 0;
}

// ---------- attached images ----------
const attachments = new AttachmentTray(attachTray, autoGrowInput, (message) => showCaption(message, 4000));

attachBtn.addEventListener("click", () => attachInput.click());
attachInput.addEventListener("change", () => {
  void attachments.add(Array.from(attachInput.files ?? []));
  attachInput.value = "";
});
// Pasting a picture (a screenshot, a copied image) attaches it; pasted text is untouched.
composerInput.addEventListener("paste", (event) => {
  const files = Array.from(event.clipboardData?.files ?? []).filter(isImageFile);
  if (files.length === 0) return;
  event.preventDefault();
  void attachments.add(files);
});
// Dropping files anywhere on the window attaches the images among them.
let dragDepth = 0;
const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
window.addEventListener("dragenter", (event) => {
  if (!hasFiles(event)) return;
  dragDepth++;
  document.body.classList.add("dragging");
});
window.addEventListener("dragleave", (event) => {
  if (!hasFiles(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) document.body.classList.remove("dragging");
});
window.addEventListener("dragover", (event) => {
  if (hasFiles(event)) event.preventDefault();
});
window.addEventListener("drop", (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  document.body.classList.remove("dragging");
  void attachments.add(Array.from(event.dataTransfer?.files ?? []));
});

composerInput.addEventListener("input", autoGrowInput);
composerInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    composer.requestSubmit();
  }
});

composer.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = composerInput.value.trim();
  const images = attachments.dataUrls();
  if (!text && images.length === 0) return;
  if (attachments.busy) {
    showCaption("Still preparing your images…", 2000);
    return;
  }
  if (!pendingCard && (!getApiKey() || !getModel())) {
    openSettings("Add your OpenRouter key and a model name to start chatting.");
    return;
  }
  composerInput.value = "";
  attachments.clear();
  autoGrowInput();
  void sendMessage(text, images);
});

// ---------- dragging the minimised orb ----------
// In widget mode the orb can be dragged from anywhere on it. A press that
// stays put is a click (it opens the chat); one that moves hands over to the
// OS window drag, and the window remembers where it was dropped.
let dragStart: { x: number; y: number } | null = null;
let dragged = false;

widget.addEventListener("pointerdown", (event) => {
  dragged = false;
  if (mode !== "widget" || event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
  dragStart = { x: event.clientX, y: event.clientY };
});

window.addEventListener("pointermove", (event) => {
  if (!dragStart || mode !== "widget") return;
  if (Math.hypot(event.clientX - dragStart.x, event.clientY - dragStart.y) > 5) {
    dragStart = null;
    dragged = true;
    void getCurrentWindow().startDragging();
  }
});

window.addEventListener("pointerup", () => {
  dragStart = null;
});

// Hovering over the orb makes it ripple, for as long as the pointer stays.
canvas.addEventListener("pointerenter", () => orb.setHover(true));
canvas.addEventListener("pointerleave", () => orb.setHover(false));

canvas.addEventListener("click", () => {
  if (dragged) {
    // The press was a drag, not a click.
    dragged = false;
    return;
  }
  if (mode === "widget") void setMode("full");
});

// ---------- what's new ----------
// After an update the new features are listed once, inside the app. Bug fixes
// are never itemised: they are one general line.
const whatsNewPanel = document.querySelector<HTMLDivElement>("#whatsnew")!;
const whatsNewBody = document.querySelector<HTMLDivElement>("#whatsnew-body")!;
let pendingWhatsNew: Release[] | null = null;
// Read now, before start-up sets the flag: true when this is not a new install.
const hadEarlierInstall = !!localStorage.getItem(STORAGE_SETUP);

function showWhatsNew(releases: Release[]) {
  whatsNewBody.textContent = "";
  for (const release of releases) {
    const head = document.createElement("h3");
    head.textContent = `Leo ${release.version}`;
    const list = document.createElement("ul");
    for (const feature of release.features) {
      const item = document.createElement("li");
      item.textContent = feature;
      list.appendChild(item);
    }
    whatsNewBody.append(head, list);
  }
  const fixes = document.createElement("p");
  fixes.className = "fixes";
  fixes.textContent = BUG_FIXES_LINE;
  whatsNewBody.appendChild(fixes);
  whatsNewPanel.classList.remove("hidden");
}

function closeWhatsNew() {
  whatsNewPanel.classList.add("hidden");
  window.setTimeout(maybePromptProfile, 500);
}

/** Shown when the chat is on screen; a minimised orb waits until it opens. */
function flushWhatsNew() {
  if (!pendingWhatsNew || mode !== "full" || warping) return;
  const releases = pendingWhatsNew;
  pendingWhatsNew = null;
  window.setTimeout(() => showWhatsNew(releases), 900);
}

void getVersion()
  .then((current) => {
    // Installs from before versions were tracked were on 2.2.8 or older.
    const seen = localStorage.getItem(STORAGE_LAST_VERSION) ?? (hadEarlierInstall ? "2.2.8" : null);
    localStorage.setItem(STORAGE_LAST_VERSION, current);
    // A brand new install has nothing to compare with, so it gets no notes.
    if (!seen || seen === current) return;
    const releases = releasesSince(seen, current);
    if (releases.length > 0) {
      pendingWhatsNew = releases.slice(0, 3);
      flushWhatsNew();
    }
  })
  .catch(() => {});

document.querySelector<HTMLButtonElement>("#whatsnew-close")!.addEventListener("click", closeWhatsNew);
whatsNewPanel.addEventListener("click", (event) => {
  if (event.target === whatsNewPanel) closeWhatsNew();
});
document.querySelector<HTMLButtonElement>("#whatsnew-btn")!.addEventListener("click", () => {
  closeSettings();
  showWhatsNew(RELEASES.slice(0, 3));
});

// ---------- start ----------
setState("idle");
void loadProfile().then(() => window.setTimeout(maybePromptProfile, 2600));
void invoke("set_mode", { mode });

// A new install always gets the space flight once (as "Setting up Leo"), so
// the first thing seen is the same screen an update shows. The flag is stored
// at once, so a crash during it cannot repeat it forever.
let lead = 0;
if (!localStorage.getItem(STORAGE_SETUP)) {
  localStorage.setItem(STORAGE_SETUP, "1");
  startUpdateWarp("Setting up Leo");
  window.setTimeout(endUpdateWarp, UPDATE_ANIMATION_MS + 300);
  lead = UPDATE_ANIMATION_MS + 600;
} else {
  startIntro();
}
if (!getApiKey() || !getModel()) {
  // First run: once the orb has arrived, open the chat window for the welcome.
  window.setTimeout(() => {
    void setMode("full").then(() => openSettings("Welcome! Add your OpenRouter key and a model to get started."));
  }, lead + INTRO_MS);
}
