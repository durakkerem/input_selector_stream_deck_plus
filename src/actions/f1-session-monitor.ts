import streamDeck, {
  action,
  DialAction,
  DialDownEvent,
  DialRotateEvent,
  SingletonAction,
  TouchTapEvent,
  WillAppearEvent,
} from "@elgato/streamdeck";
import {
  getLatestSession,
  getRaceControl,
  getWeather,
  flagLabel,
  RaceControl,
} from "../openf1";

@action({ UUID: "com.kerem.audio-input.f1-session" })
export class F1SessionMonitor extends SingletonAction {
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private rcMessages: RaceControl[] = [];
  private rcIndex = 0;
  private lcdAction: DialAction | null = null;

  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    if (!ev.action.isDial()) return;
    this.lcdAction = ev.action;
    await this.refresh();
    this.pollTimer = setInterval(() => this.refresh().catch(() => {}), 5_000);
  }

  override onWillDisappear(): void {
    if (this.pollTimer !== null) { clearInterval(this.pollTimer); this.pollTimer = null; }
    this.lcdAction = null;
  }

  private async refresh(): Promise<void> {
    const action = this.lcdAction;
    if (!action) return;
    try {
      const session = await getLatestSession();
      if (!session) {
        await action.setFeedback({ title: "F1 LIVE", line1: "No active session", line2: "---" });
        return;
      }

      const [rc, weather] = await Promise.all([
        getRaceControl(session.session_key),
        getWeather(session.session_key),
      ]);

      // Most recent messages first; skip duplicates
      this.rcMessages = [...rc].reverse();
      if (this.rcIndex >= this.rcMessages.length) this.rcIndex = 0;

      const latestFlag = this.rcMessages.find(m => m.flag);
      const flagStr = latestFlag ? flagLabel(latestFlag.flag) : "---";
      const weatherStr = weather
        ? `${weather.track_temp.toFixed(0)}°C ${weather.rainfall ? "🌧" : "☀️"} ${weather.wind_speed.toFixed(0)}m/s`
        : "";

      const sessionLabel = `${session.session_type.toUpperCase()}  ${session.circuit_short_name}`;

      await action.setFeedback({
        title: sessionLabel,
        line1: flagStr,
        line2: weatherStr || (this.rcMessages[0]?.message.substring(0, 20) ?? "No messages"),
      });
    } catch (e) {
      streamDeck.logger.error(`F1Session error: ${e}`);
      await this.lcdAction?.setFeedback({ title: "F1 SESSION", line1: "API Error", line2: "Retrying…" });
    }
  }

  // Dial rotate: browse race control messages
  override async onDialRotate(ev: DialRotateEvent): Promise<void> {
    if (this.rcMessages.length === 0) return;
    const dir = ev.payload.ticks > 0 ? 1 : -1;
    this.rcIndex = (this.rcIndex + dir + this.rcMessages.length) % this.rcMessages.length;
    const msg = this.rcMessages[this.rcIndex];
    const time = msg.date.substring(11, 19);
    await ev.action.setFeedback({
      title: `RC ${this.rcIndex + 1}/${this.rcMessages.length}  ${time}`,
      line1: msg.message.substring(0, 20),
      line2: msg.message.length > 20 ? msg.message.substring(20, 40) : (flagLabel(msg.flag) || msg.category),
    });
  }

  // Dial press or touch: force refresh and return to live view
  override async onDialDown(ev: DialDownEvent): Promise<void> {
    this.rcIndex = 0;
    this.lcdAction = ev.action;
    await this.refresh();
  }

  override async onTouchTap(ev: TouchTapEvent): Promise<void> {
    this.rcIndex = 0;
    this.lcdAction = ev.action;
    await this.refresh();
  }
}
