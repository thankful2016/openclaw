import type { ChannelAccountSnapshot } from "openclaw/plugin-sdk/channel-contract";
import {
  createConnectedChannelStatusPatch,
  createTransportActivityStatusPatch,
} from "openclaw/plugin-sdk/gateway-runtime";

type TelegramPollingStatusSink = (patch: Omit<ChannelAccountSnapshot, "accountId">) => void;
type TelegramPollingLog = (line: string) => void;

// Emit a heartbeat log at this interval so external liveness monitors (e.g.
// the session watchdog) can detect healthy-but-quiet polling via log presence
// rather than only detecting errors. Half the watchdog's silence window (600s).
const HEARTBEAT_INTERVAL_MS = 300_000;

export function createTelegramPollingStatusPublisher(
  setStatus?: TelegramPollingStatusSink,
  log?: TelegramPollingLog,
) {
  let lastHeartbeatAt = 0;

  return {
    notePollingStart() {
      lastHeartbeatAt = 0;
      setStatus?.({
        mode: "polling",
        connected: false,
        lastConnectedAt: null,
        lastEventAt: null,
        lastTransportActivityAt: null,
      });
    },
    notePollSuccess(at = Date.now()) {
      setStatus?.({
        ...createConnectedChannelStatusPatch(at),
        // A successful getUpdates call proves the Telegram HTTP long-poll is alive
        // even when the response has no user-visible updates.
        ...createTransportActivityStatusPatch(at),
        mode: "polling",
        lastError: null,
      });
      if (log && at - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
        lastHeartbeatAt = at;
        log("[telegram] [heartbeat] polling active");
      }
    },
    notePollingStop() {
      setStatus?.({
        mode: "polling",
        connected: false,
      });
    },
  };
}
