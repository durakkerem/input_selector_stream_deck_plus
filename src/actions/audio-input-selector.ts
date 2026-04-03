import streamDeck, {
  action,
  DialAction,
  DialRotateEvent,
  DialDownEvent,
  SingletonAction,
  TouchTapEvent,
  WillAppearEvent,
} from "@elgato/streamdeck";
import { execSync } from "child_process";

const SAS = "/opt/homebrew/bin/SwitchAudioSource";
const LINE_MAX = 20;

function getInputDevices(): string[] {
  try {
    const out = execSync(`${SAS} -a -t input`, { encoding: "utf-8" });
    return out.trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function getCurrentInput(): string {
  try {
    return execSync(`${SAS} -c -t input`, { encoding: "utf-8" }).trim();
  } catch {
    return "Unknown";
  }
}

function setInputDevice(name: string): void {
  execSync(`${SAS} -t input -s "${name.replace(/"/g, '\\"')}"`);
}

function splitName(name: string): [string, string] {
  if (name.length <= LINE_MAX) return [name, ""];
  // Try to break at a space near the middle
  const mid = Math.ceil(name.length / 2);
  let breakAt = name.lastIndexOf(" ", mid);
  if (breakAt <= 0) breakAt = mid;
  return [name.slice(0, breakAt).trim(), name.slice(breakAt).trim()];
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function updateLCD(action: DialAction, devices: string[], index: number, isActive: boolean): Promise<void> {
  const name = devices[index] ?? "No devices";
  const [line1, line2] = splitName(name);
  await action.setFeedback({
    title: isActive ? "Active" : "Select?",
    line1,
    line2,
  });
}

const BAR = "\u2501".repeat(14);

async function flashConfirm(action: DialAction, devices: string[], index: number): Promise<void> {
  const name = devices[index] ?? "No devices";
  const [line1, line2] = splitName(name);

  // 1. Blank snap
  await action.setFeedback({ title: "", line1: "", line2: "" });
  await sleep(80);

  // 2. Horizontal bar wipe
  await action.setFeedback({ title: "", line1: BAR, line2: "" });
  await sleep(120);

  // 3. Big checkmark takeover
  await action.setFeedback({ title: "", line1: "\u2713", line2: "" });
  await sleep(300);

  // 4. Reveal name under confirmation
  await action.setFeedback({ title: "\u2713 Confirmed", line1, line2 });
  await sleep(700);

  // 5. Quick blink
  await action.setFeedback({ title: "", line1: "", line2: "" });
  await sleep(80);

  // 6. Settle to active
  await action.setFeedback({ title: "Active", line1, line2 });
}

@action({ UUID: "com.kerem.audio-input.selector" })
export class AudioInputSelector extends SingletonAction {
  private devices: string[] = [];
  private currentIndex = 0;

  private refreshDevices(): void {
    this.devices = getInputDevices();
    const current = getCurrentInput();
    const idx = this.devices.indexOf(current);
    this.currentIndex = idx >= 0 ? idx : 0;
  }

  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    this.refreshDevices();
    if (ev.action.isDial()) {
      await updateLCD(ev.action, this.devices, this.currentIndex, true);
    }
    streamDeck.logger.info(`Audio Input Selector appeared. ${this.devices.length} devices found.`);
  }

  override async onDialRotate(ev: DialRotateEvent): Promise<void> {
    if (this.devices.length === 0) return;

    const direction = ev.payload.ticks > 0 ? 1 : -1;
    this.currentIndex = (this.currentIndex + direction + this.devices.length) % this.devices.length;

    await updateLCD(ev.action, this.devices, this.currentIndex, false);
    streamDeck.logger.info(`Previewing: ${this.devices[this.currentIndex]}`);
  }

  override async onDialDown(ev: DialDownEvent): Promise<void> {
    if (this.devices.length === 0) return;

    try {
      setInputDevice(this.devices[this.currentIndex]);
      await flashConfirm(ev.action, this.devices, this.currentIndex);
      streamDeck.logger.info(`Selected: ${this.devices[this.currentIndex]}`);
    } catch (e) {
      streamDeck.logger.error(`Failed to switch device: ${e}`);
    }
  }

  override async onTouchTap(ev: TouchTapEvent): Promise<void> {
    if (this.devices.length === 0) return;

    try {
      setInputDevice(this.devices[this.currentIndex]);
      await flashConfirm(ev.action, this.devices, this.currentIndex);
      streamDeck.logger.info(`Selected: ${this.devices[this.currentIndex]}`);
    } catch (e) {
      streamDeck.logger.error(`Failed to switch device: ${e}`);
    }
  }
}
