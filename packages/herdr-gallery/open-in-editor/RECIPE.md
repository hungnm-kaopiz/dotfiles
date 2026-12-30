# Open in Editor

A compact editor picker for Herdr Desktop on Linux. Open it from the command palette or pin the button to a layout. Choose Zed or VS Code to open the focused terminal’s current folder without starting a terminal.

![Open in Editor](preview.png)

## What you see

The optional bottom-bar button reads **Open in Editor**, with an editor icon and a chevron. A small, theme-colored popup shows two rows: **Zed**, then **VS Code**. Hover and keyboard selection highlight the row.

## How it behaves

Click a row, or use ↑/↓ and Enter to select it. Esc dismisses the popup. The editor opens the folder the focused terminal is in now, following `cd`. If no terminal folder is available, it uses the folder the active space was made in. If there is no local folder (for example, the terminal is on a remote machine), it opens the app without passing a path. A failed launch shows a notification in Herdr. No shell or terminal is opened by the mod.

## Built from

Copy `mods/open-in-editor/` to `~/.config/herdr-app/mods/open-in-editor/` and run `herdr-app check ~/.config/herdr-app/mods/open-in-editor`. Search for **Open in Editor** in Herdr’s command palette. To pin the button, place this block in a personal layout’s bottom row:

```json
{
  "id": "open-in-editor",
  "type": "block",
  "content": { "mod": "open-in-editor" },
  "size": { "px": 152 }
}
```

The block uses `openOverlay` to open the menu above the button. The palette invokes `mod.open`; its popup is configured in `mod.json`. The view uses the current theme, reads the live folder with `focused()` and `panes()` (falling back to `spaces()`), and calls `exec("gtk-launch", …)` with a desktop ID and the folder as separate arguments. It does not access the network or read project files. There are no default keybindings and no other mod dependencies.

## Watch out

This build expects Linux with `gtk-launch` and the desktop entries `dev.zed.Zed-Preview` and `com.microsoft.VSCode`. Edit the desktop IDs in `main.js` if your packages use different IDs. Use `"place": "none"` to prevent the app from inserting a new layout block on installation. This is a Herdr **Desktop** mod, not a TUI plugin.

## Done when

The command palette opens the picker, the optional layout button does the same, both choices launch their desktop app with the focused terminal’s current folder (also after a `cd`), and Esc dismisses the menu without launching anything.
