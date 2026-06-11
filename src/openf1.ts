const BASE_URL = "https://api.openf1.org/v1";

// ── Types ───────────────────────────────────────────────────────────────────

export interface Session {
  session_key: number;
  session_name: string;
  session_type: string;
  date_start: string;
  date_end: string;
  location: string;
  country_name: string;
  circuit_short_name: string;
  meeting_key: number;
  year: number;
}

export interface Driver {
  driver_number: number;
  first_name: string;
  last_name: string;
  name_acronym: string;
  team_name: string;
  team_colour: string;
  session_key: number;
  full_name: string;
}

export interface CarData {
  date: string;
  driver_number: number;
  session_key: number;
  speed: number;
  throttle: number;   // 0-100
  brake: number;      // 0 or 1
  n_gear: number;     // 0-8
  rpm: number;
  drs: number;        // 0=off, >=10=open
}

export interface Position {
  date: string;
  driver_number: number;
  session_key: number;
  position: number;
}

export interface Interval {
  date: string;
  driver_number: number;
  session_key: number;
  gap_to_leader: number | null;
  interval: number | null;
}

export interface Lap {
  date_start: string;
  driver_number: number;
  session_key: number;
  lap_number: number;
  lap_duration: number | null;
  duration_sector_1: number | null;
  duration_sector_2: number | null;
  duration_sector_3: number | null;
  is_pit_out_lap: boolean;
}

export interface Stint {
  driver_number: number;
  session_key: number;
  stint_number: number;
  lap_start: number;
  lap_end: number | null;
  compound: string;
  tyre_age_at_start: number;
}

export interface Weather {
  date: string;
  session_key: number;
  air_temp: number;
  track_temp: number;
  humidity: number;
  pressure: number;
  wind_speed: number;
  wind_direction: number;
  rainfall: boolean;
}

export interface RaceControl {
  date: string;
  session_key: number;
  message: string;
  flag: string | null;
  category: string;
  driver_number: number | null;
  lap_number: number | null;
  sector: number | null;
}

// ── Cache ───────────────────────────────────────────────────────────────────

class TTLCache<T> {
  private value: T | null = null;
  private expiresAt = 0;
  constructor(private ttlMs: number) {}
  get(): T | null {
    return Date.now() < this.expiresAt ? this.value : null;
  }
  set(value: T): void {
    this.value = value;
    this.expiresAt = Date.now() + this.ttlMs;
  }
}

// ── HTTP ────────────────────────────────────────────────────────────────────

// Keys are NOT encoded so filter operators like > and >= pass through literally.
async function fetchAPI<T>(path: string, params: Record<string, string | number> = {}): Promise<T[]> {
  const qs = Object.entries(params)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join("&");
  const url = `${BASE_URL}/${path}${qs ? `?${qs}` : ""}`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`OpenF1 ${path}: HTTP ${res.status}`);
  return res.json() as Promise<T[]>;
}

function latestByDriver<T extends { driver_number: number; date: string }>(
  items: T[]
): Map<number, T> {
  const map = new Map<number, T>();
  for (const item of items) {
    const existing = map.get(item.driver_number);
    if (!existing || item.date > existing.date) map.set(item.driver_number, item);
  }
  return map;
}

// ── Session ─────────────────────────────────────────────────────────────────

const sessionCache = new TTLCache<Session>(30_000);

export async function getLatestSession(): Promise<Session | null> {
  const cached = sessionCache.get();
  if (cached) return cached;
  const data = await fetchAPI<Session>("sessions", { session_key: "latest" });
  const s = data[0] ?? null;
  if (s) sessionCache.set(s);
  return s;
}

// ── Drivers ──────────────────────────────────────────────────────────────────

const driverCache = new TTLCache<{ key: number; drivers: Driver[] }>(120_000);

export async function getDrivers(sessionKey: number): Promise<Driver[]> {
  const cached = driverCache.get();
  if (cached?.key === sessionKey) return cached.drivers;
  const drivers = await fetchAPI<Driver>("drivers", { session_key: sessionKey });
  driverCache.set({ key: sessionKey, drivers });
  return drivers;
}

// ── Positions ────────────────────────────────────────────────────────────────

const positionCache = new TTLCache<Map<number, Position>>(3_000);

export async function getPositions(sessionKey: number): Promise<Map<number, Position>> {
  const cached = positionCache.get();
  if (cached) return cached;
  const data = await fetchAPI<Position>("position", { session_key: sessionKey });
  const map = latestByDriver(data);
  positionCache.set(map);
  return map;
}

// ── Intervals ────────────────────────────────────────────────────────────────

const intervalCache = new TTLCache<Map<number, Interval>>(3_000);

export async function getIntervals(sessionKey: number): Promise<Map<number, Interval>> {
  const cached = intervalCache.get();
  if (cached) return cached;
  const data = await fetchAPI<Interval>("intervals", { session_key: sessionKey });
  const map = latestByDriver(data);
  intervalCache.set(map);
  return map;
}

// ── Car Data ─────────────────────────────────────────────────────────────────

// Fetches only the last 10 seconds of telemetry to avoid downloading a full race worth of data.
export async function getLatestCarData(sessionKey: number, driverNumber: number): Promise<CarData | null> {
  const since = new Date(Date.now() - 10_000).toISOString().replace("Z", "");
  const data = await fetchAPI<CarData>("car_data", {
    session_key: sessionKey,
    driver_number: driverNumber,
    "date>": since,
  });
  return data.length > 0 ? data[data.length - 1] : null;
}

// ── Laps ─────────────────────────────────────────────────────────────────────

export async function getLatestLap(sessionKey: number, driverNumber: number): Promise<Lap | null> {
  const data = await fetchAPI<Lap>("laps", {
    session_key: sessionKey,
    driver_number: driverNumber,
  });
  return data.length > 0 ? data[data.length - 1] : null;
}

// ── Stints ───────────────────────────────────────────────────────────────────

export async function getCurrentStint(sessionKey: number, driverNumber: number): Promise<Stint | null> {
  const data = await fetchAPI<Stint>("stints", {
    session_key: sessionKey,
    driver_number: driverNumber,
  });
  return data.length > 0 ? data[data.length - 1] : null;
}

// ── Weather ──────────────────────────────────────────────────────────────────

const weatherCache = new TTLCache<Weather>(30_000);

export async function getWeather(sessionKey: number): Promise<Weather | null> {
  const cached = weatherCache.get();
  if (cached) return cached;
  const data = await fetchAPI<Weather>("weather", { session_key: sessionKey });
  const w = data.length > 0 ? data[data.length - 1] : null;
  if (w) weatherCache.set(w);
  return w;
}

// ── Race Control ─────────────────────────────────────────────────────────────

const rcCache = new TTLCache<RaceControl[]>(5_000);

export async function getRaceControl(sessionKey: number): Promise<RaceControl[]> {
  const cached = rcCache.get();
  if (cached) return cached;
  const data = await fetchAPI<RaceControl>("race_control", { session_key: sessionKey });
  rcCache.set(data);
  return data;
}

// ── Formatters ───────────────────────────────────────────────────────────────

export function formatGap(gap: number | null): string {
  if (gap === null || gap === 0) return "LEADER";
  return `+${gap.toFixed(3)}s`;
}

export function formatInterval(interval: number | null): string {
  if (interval === null) return "---";
  return `+${interval.toFixed(3)}s`;
}

export function formatLapTime(seconds: number | null): string {
  if (seconds === null) return "--:--.---";
  const m = Math.floor(seconds / 60);
  const s = (seconds % 60).toFixed(3).padStart(6, "0");
  return `${m}:${s}`;
}

export function tyreEmoji(compound: string): string {
  switch (compound.toUpperCase()) {
    case "SOFT":         return "🔴";
    case "MEDIUM":       return "🟡";
    case "HARD":         return "⚪";
    case "INTERMEDIATE": return "🟢";
    case "WET":          return "🔵";
    default:             return "⚫";
  }
}

export function flagLabel(flag: string | null): string {
  switch (flag?.toUpperCase()) {
    case "GREEN":         return "🟢 GREEN";
    case "YELLOW":        return "🟡 YELLOW";
    case "DOUBLE YELLOW": return "🟡🟡 DBL YLW";
    case "RED":           return "🔴 RED FLAG";
    case "CHEQUERED":     return "🏁 FINISH";
    case "BLUE":          return "🔵 BLUE";
    case "CLEAR":         return "✅ CLEAR";
    case "BLACK AND WHITE": return "⚠️ B&W FLAG";
    default:              return flag ?? "---";
  }
}

export function drsLabel(drs: number): string {
  if (drs >= 10) return "DRS ON";
  if (drs > 0)   return "DRS✓";
  return "DRS--";
}
