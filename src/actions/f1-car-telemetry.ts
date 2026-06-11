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
  getDrivers,
  getPositions,
  getLatestCarData,
  getLatestLap,
  getCurrentStint,
  formatLapTime,
  tyreEmoji,
  drsLabel,
  Driver,
} from "../openf1";

type Mode = "telemetry" | "laptimes" | "tyre";
const MODES: Mode[] = ["telemetry", "laptimes", "tyre"];

@action({ UUID: "com.kerem.audio-input.f1-telemetry" })
export class F1CarTelemetry extends SingletonAction {
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private drivers: Driver[] = [];
  private driverCursor = 0;
  private mode: Mode = "telemetry";
  private lcdAction: DialAction | null = null;

  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    if (!ev.action.isDial()) return;
    this.lcdAction = ev.action;
    await this.refresh();
    // 2s poll for live car telemetry
    this.pollTimer = setInterval(() => this.refresh().catch(() => {}), 2_000);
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
        await action.setFeedback({ header: "F1 TELEMETRY", speed: "No active session", stats: "" });
        return;
      }

      // Seed driver list sorted by car number; keep stable order across polls
      if (this.drivers.length === 0) {
        this.drivers = (await getDrivers(session.session_key))
          .slice()
          .sort((a, b) => a.driver_number - b.driver_number);
      }

      if (this.drivers.length === 0) {
        await action.setFeedback({ header: "F1 TELEMETRY", speed: "No drivers found", stats: "" });
        return;
      }

      if (this.driverCursor >= this.drivers.length) this.driverCursor = 0;
      const driver = this.drivers[this.driverCursor];

      const positions = await getPositions(session.session_key);
      const pos = positions.get(driver.driver_number)?.position ?? null;

      switch (this.mode) {
        case "telemetry": await this.paintTelemetry(action, session.session_key, driver, pos); break;
        case "laptimes":  await this.paintLapTimes(action, session.session_key, driver, pos); break;
        case "tyre":      await this.paintTyre(action, session.session_key, driver, pos); break;
      }
    } catch (e) {
      streamDeck.logger.error(`F1Telemetry error: ${e}`);
      await this.lcdAction?.setFeedback({ header: "F1 TELEMETRY", speed: "API Error", stats: "" });
    }
  }

  private header(driver: Driver, pos: number | null, suffix: string): string {
    const posStr = pos !== null ? `P${pos}` : "P?";
    return `${driver.name_acronym}  ${posStr}  ${suffix}`;
  }

  private async paintTelemetry(action: DialAction, sessionKey: number, driver: Driver, pos: number | null): Promise<void> {
    const car = await getLatestCarData(sessionKey, driver.driver_number);
    if (!car) {
      await action.setFeedback({
        header: this.header(driver, pos, "LIVE"),
        speed: "Awaiting data…",
        throttle_bar: 0,
        brake_bar: 0,
        stats: "",
      });
      return;
    }

    const throttle = Math.round(car.throttle);
    // Brake is 0-100 in the API; values >0 mean braking
    const brake = car.brake > 0 ? Math.min(100, Math.round(car.brake)) : 0;
    const rpmK = (car.rpm / 1000).toFixed(1);

    await action.setFeedback({
      header: this.header(driver, pos, drsLabel(car.drs)),
      speed: `${car.speed} km/h   G${car.n_gear}`,
      throttle_bar: throttle,
      brake_bar: brake,
      stats: `T:${throttle}%  B:${brake > 0 ? "ON" : "off"}  RPM:${rpmK}k`,
    });
  }

  private async paintLapTimes(action: DialAction, sessionKey: number, driver: Driver, pos: number | null): Promise<void> {
    const lap = await getLatestLap(sessionKey, driver.driver_number);
    if (!lap) {
      await action.setFeedback({
        header: this.header(driver, pos, "LAP TIMES"),
        speed: "No lap data",
        throttle_bar: 0,
        brake_bar: 0,
        stats: "",
      });
      return;
    }

    const s1 = lap.duration_sector_1?.toFixed(3) ?? "--";
    const s2 = lap.duration_sector_2?.toFixed(3) ?? "--";
    const s3 = lap.duration_sector_3?.toFixed(3) ?? "--";

    await action.setFeedback({
      header: this.header(driver, pos, `LAP ${lap.lap_number}`),
      speed: formatLapTime(lap.lap_duration),
      throttle_bar: 0,
      brake_bar: 0,
      stats: `S1:${s1}  S2:${s2}  S3:${s3}`,
    });
  }

  private async paintTyre(action: DialAction, sessionKey: number, driver: Driver, pos: number | null): Promise<void> {
    const [stint, lap] = await Promise.all([
      getCurrentStint(sessionKey, driver.driver_number),
      getLatestLap(sessionKey, driver.driver_number),
    ]);

    if (!stint) {
      await action.setFeedback({
        header: this.header(driver, pos, "TYRES"),
        speed: "No stint data",
        throttle_bar: 0,
        brake_bar: 0,
        stats: "",
      });
      return;
    }

    const currentLap = lap?.lap_number ?? stint.lap_start;
    const tyreAge = currentLap - stint.lap_start + stint.tyre_age_at_start;
    const lapRange = stint.lap_end !== null
      ? `Laps ${stint.lap_start}–${stint.lap_end}`
      : `Laps ${stint.lap_start}–${currentLap}`;
    const emoji = tyreEmoji(stint.compound);

    // Use throttle bar as a visual age indicator (age as % of 40-lap max stint)
    const ageBar = Math.min(100, Math.round((tyreAge / 40) * 100));

    await action.setFeedback({
      header: this.header(driver, pos, `STINT ${stint.stint_number}`),
      speed: `${emoji} ${stint.compound}   Age: ${tyreAge}L`,
      throttle_bar: ageBar,
      brake_bar: 0,
      stats: lapRange,
    });
  }

  // Dial rotate: cycle drivers
  override async onDialRotate(ev: DialRotateEvent): Promise<void> {
    if (this.drivers.length === 0) return;
    const dir = ev.payload.ticks > 0 ? 1 : -1;
    this.driverCursor = (this.driverCursor + dir + this.drivers.length) % this.drivers.length;
    this.lcdAction = ev.action;
    await this.refresh();
  }

  // Dial press: cycle display mode (telemetry → lap times → tyre → …)
  override async onDialDown(ev: DialDownEvent): Promise<void> {
    this.mode = MODES[(MODES.indexOf(this.mode) + 1) % MODES.length];
    this.lcdAction = ev.action;
    await this.refresh();
  }

  // Touch: force refresh, stay on current driver/mode
  override async onTouchTap(ev: TouchTapEvent): Promise<void> {
    this.lcdAction = ev.action;
    await this.refresh();
  }
}
