import { describe, expect, test } from "bun:test";
import { withWebRtcWarpTrials } from "./webrtc-field-trials.ts";

describe("desktop WebRTC transport", () => {
  test("enables WARP trials and preserves explicit groups and unrelated trials", () => {
    const defaults = "WebRTC-IceHandshakeDtls/Enabled/WebRTC-Sctp-Snap/Enabled/";
    expect(withWebRtcWarpTrials("")).toBe(defaults);
    expect(withWebRtcWarpTrials(defaults)).toBe(defaults);
    expect(withWebRtcWarpTrials("Other/Group/*WebRTC-IceHandshakeDtls/Disabled/")).toBe(
      "Other/Group/*WebRTC-IceHandshakeDtls/Disabled/WebRTC-Sctp-Snap/Enabled/",
    );
    expect(withWebRtcWarpTrials("Unrecognized")).toBe("Unrecognized");
  });
});
