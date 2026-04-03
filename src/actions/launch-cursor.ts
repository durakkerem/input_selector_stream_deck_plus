import streamDeck, {
  action,
  KeyDownEvent,
  SingletonAction,
} from "@elgato/streamdeck";
import { execSync } from "child_process";

@action({ UUID: "com.kerem.audio-input.launch-cursor" })
export class LaunchCursor extends SingletonAction {
  override async onKeyDown(ev: KeyDownEvent): Promise<void> {
    try {
      execSync('osascript -e \'tell application "Cursor" to activate\'');
      streamDeck.logger.info("Cursor brought to front.");
    } catch (e) {
      streamDeck.logger.error(`Failed to activate Cursor: ${e}`);
    }
  }
}
