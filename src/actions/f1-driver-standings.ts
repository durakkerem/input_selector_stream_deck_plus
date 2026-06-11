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
  getIntervals,
  getCurrentStint,
  formatGap,
  formatInterval,
  tyreEmoji,
  Driver,
  Position,
  Interval,
  Stint,
} from "../openf1";

interface StandingEntry {
  driver: Driver;
  position: number;
  gap: number | null;
  interval: number | null;
  stint: Stint | null;
}

@action({ UUID: "com.kerem.audio-input.f1-driver" })
export class F1DriverStandings extends SingletonAction {
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private standings: StandingEntry[] = [];
  private cursor = 0;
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
        await action.setFeedback({ title: "F1 STANDINGS", line1: "No session", line2: "---" });
        return;
      }

      const [drivers, positions, intervals] = await Promise.all([
        getDrivers(session.session_key),
        getPositions(session.session_key),
        getIntervals(session.session_key),
      ]);

      const entries: StandingEntry[] = [];
      for (const [num, pos] of positions) {
        const driver = drivers.find(d => d.driver_number === num);
        if (!driver) continue;
        const iv = intervals.get(num) ?? null;
        entries.push({
          driver,
          position: pos.position,
          gap: iv?.gap_to_leader ?? null,
          interval: iv?.interval ?? null,
          stint: null,
        });
      }
      entries.sort((a, b) => a.position - b.position);

      // Fetch current tyre for the entry currently being viewed (lazy, avoid N+20 calls)
      if (entries.length > 0) {
        const viewedNum = entries[Math.min(this.cursor, entries.length - 1)].driver.driver_number;
        try {
          const stint = await getCurrentStint(session.session_key, viewedNum);
          entries[Math.min(this.cursor, entries.length - 1)].stint = stint;
        } catch { /* tyre info is optional */ }
      }

      this.standings = entries;
      if (this.cursor >= entries.length) this.cursor = 0;
      await this.paint(action);
    } catch (e) {
      streamDeck.logger.error(`F1Standings error: ${e}`);
      await this.lcdAction?.setFeedback({ title: "F1 STANDINGS", line1: "API Error", line2: "Retrying…" });
    }
  }

  private async paint(action: DialAction): Promise<void> {
    if (this.standings.length === 0) {
      await action.setFeedback({ title: "F1 STANDINGS", line1: "No data yet", line2: "Waiting…" });
      return;
    }
    const e = this.standings[this.cursor];
    const team = e.driver.team_name.substring(0, 12);
    const title = `P${e.position}  ${e.driver.name_acronym}  ${team}`;
    const line1 = formatGap(e.gap);
    let line2 = `Interval: ${formatInterval(e.interval)}`;
    if (e.stint) {
      const emoji = tyreEmoji(e.stint.compound);
      const age = e.stint.tyre_age_at_start + (e.stint.lap_end !== null ? e.stint.lap_end - e.stint.lap_start : 0);
      line2 = `${emoji} ${e.stint.compound.substring(0, 4)}  ${age}L · ${formatInterval(e.interval)}`;
    }
    await action.setFeedback({ title, line1, line2 });
  }

  // Dial rotate: scroll through drivers in position order
  override async onDialRotate(ev: DialRotateEvent): Promise<void> {
    if (this.standings.length === 0) return;
    const dir = ev.payload.ticks > 0 ? 1 : -1;
    this.cursor = (this.cursor + dir + this.standings.length) % this.standings.length;
    await this.paint(ev.action);
  }

  // Dial press: refresh + fetch tyre for current driver
  override async onDialDown(ev: DialDownEvent): Promise<void> {
    this.lcdAction = ev.action;
    await this.refresh();
  }

  override async onTouchTap(ev: TouchTapEvent): Promise<void> {
    this.lcdAction = ev.action;
    await this.refresh();
  }
}
