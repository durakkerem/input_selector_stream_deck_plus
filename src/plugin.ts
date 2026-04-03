import streamDeck from "@elgato/streamdeck";

import { AudioInputSelector } from "./actions/audio-input-selector";
import { LaunchCursor } from "./actions/launch-cursor";

streamDeck.actions.registerAction(new AudioInputSelector());
streamDeck.actions.registerAction(new LaunchCursor());
streamDeck.connect();
