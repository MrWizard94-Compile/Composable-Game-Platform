/**
 * Sandboxed player page. It paints frames and forwards input.
 * It does not author a scene and it does not choose a game.
 */
import { frameError, type Frame } from "../../src/modules/frame.ts";
import { paintFrame } from "../console/frame-view.ts";
import { actionFromGamepad } from "../../src/modules/input-map.ts";

type Binding = { actions?: { id?: string }[]; keys?: Record<string, string>; devices?: string[] };
type Status = { detail?: string; phase?: string; error?: string; ok?: boolean; outcome?: string; cue?: string };
type Summary = { ok?: boolean; name?: string; imported?: boolean; note?: string; error?: string; modules?: { moduleId: string }[] };

declare global {
  interface Window {
    cgpPlayer?: {
      inspect(): Promise<Summary>;
      authorize(): Promise<Summary>;
      act(action: string): Promise<Status>;
      frame(): Promise<unknown>;
      status(): Promise<Status>;
      tone(cue: string): Promise<unknown>;
      bindings(): Promise<Binding>;
      clock(): Promise<{ mode?: string; hz?: number }>;
      restart(): Promise<{ ok?: boolean; error?: string }>;
      save(): Promise<{ ok?: boolean; note?: string; error?: string }>;
      restore(): Promise<{ ok?: boolean; note?: string; error?: string }>;
      shutdown(): Promise<{ ok?: boolean; error?: string }>;
    };
  }
}

const board = document.querySelector<HTMLCanvasElement>("#board");
const status = document.querySelector<HTMLElement>("#status");
const trust = document.querySelector<HTMLElement>("#trust");
const title = document.querySelector<HTMLElement>("#title");
const audio = document.querySelector<HTMLElement>("#audio");
const runButton = document.querySelector<HTMLButtonElement>("#run");
const pauseButton = document.querySelector<HTMLButtonElement>("#pause");
const resumeButton = document.querySelector<HTMLButtonElement>("#resume");
const restartButton = document.querySelector<HTMLButtonElement>("#restart");
const saveButton = document.querySelector<HTMLButtonElement>("#save");
const restoreButton = document.querySelector<HTMLButtonElement>("#restore");
const stopButton = document.querySelector<HTMLButtonElement>("#stop");
const freezeButton = document.querySelector<HTMLButtonElement>("#freeze");
const stepButton = document.querySelector<HTMLButtonElement>("#step");

let bindings: Binding = {};
let running = false;
let simulationPaused = false;
let inputFrozen = false;
let timer: ReturnType<typeof setInterval> | undefined;
let audioContext: AudioContext | undefined;

function say(text: string): void {
  if (status) status.textContent = text;
}

function paint(value: unknown): void {
  if (!board) return;
  if (frameError(value)) {
    paintFrame(board, undefined);
    return;
  }
  paintFrame(board, value as Frame);
}

async function refresh(): Promise<void> {
  const bridge = window.cgpPlayer;
  if (!bridge) return;
  const row = await bridge.status();
  if (row.error) {
    say(row.error);
    return;
  }
  say((row.phase ? row.phase + " · " : "") + (row.detail ?? ""));
  paint(await bridge.frame());
}

async function playCue(cue: string): Promise<void> {
  const bridge = window.cgpPlayer;
  if (!bridge || !audio) return;
  const tone = await bridge.tone(cue) as { hz?: number; ms?: number; pcm?: number[]; sampleRate?: number; absent?: boolean; reason?: string };
  if (!tone || tone.absent) {
    audio.textContent = tone?.reason ?? "No tone module is connected.";
    return;
  }
  const Context = window.AudioContext;
  if (!Context) {
    audio.textContent = "AudioContext is unavailable in this window.";
    return;
  }
  if (!audioContext) audioContext = new Context();
  if (audioContext.state === "suspended") await audioContext.resume();
  if (Array.isArray(tone.pcm) && typeof tone.sampleRate === "number") {
    const buffer = audioContext.createBuffer(1, tone.pcm.length, tone.sampleRate);
    buffer.getChannelData(0).set(tone.pcm.map((item) => typeof item === "number" ? item : 0));
    const source = audioContext.createBufferSource();
    source.buffer = buffer;
    source.connect(audioContext.destination);
    source.start();
    audio.textContent = "buffer " + tone.sampleRate + " Hz";
    return;
  }
  if (typeof tone.hz !== "number") {
    audio.textContent = "Tone did not include a frequency or a buffer.";
    return;
  }
  const oscillator = audioContext.createOscillator();
  const gain = audioContext.createGain();
  oscillator.frequency.value = tone.hz;
  gain.gain.value = 0.05;
  oscillator.connect(gain);
  gain.connect(audioContext.destination);
  oscillator.start();
  oscillator.stop(audioContext.currentTime + Math.max(0.02, (tone.ms ?? 40) / 1000));
  audio.textContent = "tone " + tone.hz + " Hz";
}

async function act(action: string, manual = false): Promise<void> {
  const bridge = window.cgpPlayer;
  if (!bridge || !running) return;
  if (inputFrozen && !manual) return;
  const row = await bridge.act(action);
  if (row.error) {
    if (row.error === "The player is still stepping.") return;
    say(row.error);
    return;
  }
  say((row.phase ? row.phase + " · " : "") + (row.detail ?? ""));
  paint(await bridge.frame());
  if (simulationPaused) return;
  const cue = typeof row.cue === "string" ? row.cue : row.outcome === "success" || row.outcome === "failure" ? "hit" : "step";
  await playCue(cue);
}

function stopClock(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}

function startClock(clock: { mode?: string; hz?: number }): void {
  stopClock();
  if (clock.mode !== "fixed") return;
  const actions = new Set((bindings.actions ?? []).map((item) => item.id));
  if (!actions.has("step")) return;
  const hz = typeof clock.hz === "number" && clock.hz >= 1 && clock.hz <= 60 ? clock.hz : 8;
  timer = setInterval(() => { void act("step"); }, Math.round(1000 / hz));
}

runButton?.addEventListener("click", async () => {
  const bridge = window.cgpPlayer;
  if (!bridge) return;
  const opened = await bridge.authorize();
  if (opened.error || opened.ok === false) {
    say(opened.error ?? "Run was refused.");
    return;
  }
  running = true;
  simulationPaused = false;
  inputFrozen = false;
  if (freezeButton) freezeButton.setAttribute("aria-pressed", "false");
  bindings = await bridge.bindings();
  const clock = await bridge.clock();
  if (trust) trust.textContent = opened.note ?? "Trusted in-process JavaScript. This is not a sandbox.";
  await refresh();
  await playCue("step");
  startClock(clock);
  board?.focus();
});

pauseButton?.addEventListener("click", () => {
  simulationPaused = true;
  stopClock();
  void audioContext?.suspend();
  say((status?.textContent ?? "") + " · paused");
});

resumeButton?.addEventListener("click", async () => {
  const bridge = window.cgpPlayer;
  if (!bridge || !running) return;
  simulationPaused = false;
  await audioContext?.resume();
  const clock = await bridge.clock();
  startClock(clock);
});

freezeButton?.addEventListener("click", () => {
  inputFrozen = !inputFrozen;
  freezeButton.setAttribute("aria-pressed", inputFrozen ? "true" : "false");
});

stepButton?.addEventListener("click", () => {
  void act("step", true);
});

restartButton?.addEventListener("click", async () => {
  const bridge = window.cgpPlayer;
  if (!bridge || !running) return;
  stopClock();
  const result = await bridge.restart();
  if (result.error) {
    say(result.error);
    return;
  }
  simulationPaused = false;
  await refresh();
  const clock = await bridge.clock();
  startClock(clock);
});

saveButton?.addEventListener("click", async () => {
  const bridge = window.cgpPlayer;
  if (!bridge || !running) return;
  const saved = await bridge.save();
  say(saved.error ?? saved.note ?? "Save failed.");
});

restoreButton?.addEventListener("click", async () => {
  const bridge = window.cgpPlayer;
  if (!bridge || !running) return;
  const restored = await bridge.restore();
  say(restored.error ?? restored.note ?? "Restore failed.");
  await refresh();
});

stopButton?.addEventListener("click", async () => {
  const bridge = window.cgpPlayer;
  stopClock();
  running = false;
  simulationPaused = false;
  inputFrozen = false;
  await audioContext?.close();
  audioContext = undefined;
  if (bridge) await bridge.shutdown();
  say("Stopped. Package code was shut down.");
  window.close();
});

window.addEventListener("keydown", (event) => {
  const action = bindings.keys?.[event.key.length === 1 ? event.key.toLowerCase() : event.key === " " ? " " : event.key.toLowerCase()];
  if (!action) return;
  event.preventDefault();
  void act(action);
});

board?.addEventListener("click", () => {
  board.focus();
  const actions = new Set((bindings.actions ?? []).map((item) => item.id));
  if (actions.has("click")) void act("click");
});

document.querySelector("#poll")?.addEventListener("click", () => {
  const pads = typeof navigator.getGamepads === "function" ? navigator.getGamepads() : [];
  const pad = [...pads].find((item) => item && item.connected);
  if (!pad || !audio) {
    if (audio) audio.textContent = "No gamepad is connected in this window.";
    return;
  }
  const binding = {
    buttons: Object.fromEntries((bindings.actions ?? []).map((item, index) => [index, item.id ?? ""])),
    axes: [
      { index: 0, negative: "west", positive: "east", deadzone: 0.5 },
      { index: 1, negative: "north", positive: "south", deadzone: 0.5 },
    ],
  };
  try {
    const action = actionFromGamepad({ buttons: pad.buttons.map((button) => button.pressed), axes: [...pad.axes] }, binding);
    if (action) void act(action);
  } catch (error) {
    if (audio) audio.textContent = error instanceof Error ? error.message : String(error);
  }
});

void (async () => {
  const bridge = window.cgpPlayer;
  if (!bridge) {
    say("Player bridge is missing.");
    return;
  }
  const inspected = await bridge.inspect();
  if (title && inspected.name) title.textContent = "CMSP Player · " + inspected.name;
  if (inspected.error || inspected.ok === false) {
    if (trust) trust.textContent = "Export refused before import.";
    say(inspected.error ?? "Export is invalid.");
    if (runButton) runButton.disabled = true;
    return;
  }
  if (trust) trust.textContent = (inspected.note ?? "") + " Run imports the verified packages.";
  say("Verified " + (inspected.modules ?? []).map((item) => item.moduleId).join(", ") + ". Nothing has been imported.");
})();
