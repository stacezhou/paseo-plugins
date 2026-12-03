# Cmd+Enter Steer Queued

When Paseo is configured with **Send shortcut = `Cmd+Enter` / `Ctrl+Enter`** and **Send behavior while running = `Queue` (排队)**:

- Pressing `Cmd/Ctrl+Enter` with text queues the message as usual (native Paseo behavior).
- Pressing `Cmd/Ctrl+Enter` again while the composer is **empty** merges all queued messages for that running agent and immediately sends them with **`activeTurnBehavior: "steer"` (引导)**.

## Notes

- Works on Paseo Desktop (Electron) and Web.
- Preserves attachments and rolls queued messages back to the queue if sending fails.
