process.on("message", (message: unknown) => {
  if (
    typeof message === "object" &&
    message !== null &&
    (message as { type?: string }).type === "emitSignal"
  ) {
    const name = (message as { name?: string }).name;
    if (name === "SIGINT" || name === "SIGTERM") {
      process.emit(name, name);
    }
    if (process.connected && typeof process.disconnect === "function") {
      process.disconnect();
    }
  }
});

await import("../../src/worker.js");
