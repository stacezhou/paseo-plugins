# Input Experience

Improve the Paseo Desktop and Web composer with reusable Prompt templates and queue steering. The plugin ID is `paseo-input-experience`; install from `github:stacezhou/paseo-plugins:paseo-input-experience`.

## Prompt templates

Open the plugin's settings in **Settings → Plugins → 输入框体验优化**. Add named, multiline templates, arrange their order, choose a click action, and save. Each template appears as a native button above an existing agent's composer.

- **Insert** (default): inserts the template at the cursor, replaces the selection, and focuses the composer. Other draft text remains available for editing.
- **Send**: sends only the template text using the current chat's send behavior. Existing draft text and attachments stay in the composer and are not included.

Templates and the click action are stored on this device, separately for each plugin installation. They do not sync across devices. Template buttons are not shown in new workspace or new agent draft composers.

## Cmd/Ctrl+Enter queue steering

With **Send shortcut = `Cmd+Enter` / `Ctrl+Enter`** and **Send behavior while running = `Queue`**:

- Pressing `Cmd/Ctrl+Enter` with text queues the message as usual.
- Pressing it again with an empty composer merges all queued messages for the running agent, preserving attachments, and immediately sends them as **steer** (引导).
