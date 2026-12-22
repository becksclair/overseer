// Run with Bun on the simulator host. Supply mock coordinates and grant OS location first.
// iPad: build with ios/Tests/build-camera-location.sh and launch the resulting simulator app.
// Android: reverse tcp:19838, grant camera, and run LiveCameraEmulatorTest with
// -e overseerLiveCameraTest 1 -e privacy 1 on a disposable emulator with moving GPS.
const runs = new Map<string, string[]>();

Bun.serve({
  hostname: "127.0.0.1",
  port: 19838,
  async fetch(request) {
    const headers = request.headers;
    const id = headers.get("x-camera-id");
    if (!id || headers.get("authorization") !== "Bearer test")
      return new Response(null, { status: 403 });
    await request.arrayBuffer();
    const steps = runs.get(id) ?? [];
    runs.set(id, steps);
    const platform = new URL(request.url).pathname.includes("/ios/") ? "iPad" : "Android";
    if (request.method === "POST") {
      const pose = JSON.parse(headers.get("x-camera-pose") ?? "{}");
      const step = headers.get("x-location-generation") + (pose.location ? " on" : " off");
      if (steps.at(-1) !== step) steps.push(step);
    } else if (request.method === "PATCH") {
      steps.push("revoked");
    } else if (request.method === "DELETE") {
      const passed = steps.join(",") === "0 off,0 on,revoked,1 off,1 on";
      console.log(platform, passed ? "PASS" : "FAIL", steps);
      if (!passed) process.exitCode = 1;
      runs.delete(id);
    }
    return new Response(null, { status: 204 });
  },
});
