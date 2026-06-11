import streamDeck from "@elgato/streamdeck";

import { AudioInputSelector } from "./actions/audio-input-selector";
import { LaunchCursor } from "./actions/launch-cursor";
import { F1SessionMonitor } from "./actions/f1-session-monitor";
import { F1DriverStandings } from "./actions/f1-driver-standings";
import { F1CarTelemetry } from "./actions/f1-car-telemetry";

streamDeck.actions.registerAction(new AudioInputSelector());
streamDeck.actions.registerAction(new LaunchCursor());
streamDeck.actions.registerAction(new F1SessionMonitor());
streamDeck.actions.registerAction(new F1DriverStandings());
streamDeck.actions.registerAction(new F1CarTelemetry());
streamDeck.connect();
