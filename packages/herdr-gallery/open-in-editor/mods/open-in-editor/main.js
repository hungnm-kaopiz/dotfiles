import { View, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, closeOverlay, exec, focused, notify, openOverlay, panes, props, run, settings, spaces, theme } from "herdr";

const EDITORS = [
  { name: "Zed", desktop: "dev.zed.Zed-Preview" },
  { name: "VS Code", desktop: "com.microsoft.VSCode" },
];

// The focused pane's live folder. A space's `folder` is only where it was made, so it is the
// last resort. Null when the folder is on another machine.
function currentFolder() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const remote = f?.pane === null ? f.terminal?.includes("/") : space?.machine;
  return remote ? null : pane?.cwd || f?.cwd || space?.folder || null;
}

export default class OpenInEditor extends View {
  init(_props, cx) {
    this.overlay = props()?.overlay;
    this.selected = -1;
    if (this.overlay) {
      this.focus = cx.focus_handle();
      this.focus.focus();
    }
  }

  launch(editor, cx) {
    if (checking() || this.launching) return;
    this.launching = true;
    const folder = currentFolder();
    cx.spawn(async () => {
      try {
        const result = await exec("gtk-launch", folder ? [editor.desktop, folder] : [editor.desktop]);
        if (result.code !== 0) throw new Error(result.stderr.trim() || `gtk-launch exited with ${result.code}`);
      } catch (error) {
        notify({ title: editor.name, body: String(error.message ?? error), level: "error" });
      } finally {
        closeOverlay(this.overlay);
      }
    });
  }

  renderMenu(t) {
    return v_flex().id("editor-menu").track_focus(this.focus).size_full().p(5).gap(2)
      .bg(t.popover).border_1().border_color(t.border).rounded(8)
      .on_key_down((event, cx) => {
        if (event.key === "escape") closeOverlay(this.overlay);
        else if (event.key === "enter") this.launch(EDITORS[Math.max(0, this.selected)], cx);
        else if (event.key === "down" || event.key === "up") {
          const dir = event.key === "down" ? 1 : -1;
          if (this.selected < 0) this.selected = dir === 1 ? 0 : EDITORS.length - 1;
          else this.selected = (this.selected + dir + EDITORS.length) % EDITORS.length;
          cx.notify();
        } else return;
        cx.stop_propagation();
      })
      .children(EDITORS.map((editor, index) => h_flex().id(`editor-${index}`).w_full().h(28).px(9)
        .items_center().rounded(5).text_size(12.5).text_color(t.foreground).cursor_pointer()
        .when(index === this.selected, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
        .accessibility_label(`Open ${editor.name}`).on_click((_event, cx) => this.launch(editor, cx))
        .child(editor.name)));
  }

  render() {
    const t = theme();
    if (this.overlay) return this.renderMenu(t);
    return h_flex().id("open-in-editor-trigger").size_full().px(8).gap(9).items_center().rounded(7)
      .text_size(12.5).text_color(t.muted).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label("Open in Editor").tooltip("Choose an editor for the current workspace")
      .on_mouse_down("left", ({ position }) => { this.triggerPosition = position; })
      .on_click(() => {
        const position = this.triggerPosition;
        this.triggerPosition = null;
        if (!position) return run("mod.open", { name: "open-in-editor" });
        const zoom = settings().zoom;
        openOverlay({ mod: "open-in-editor", kind: "popup", frame: "none", width: 164, height: 76,
          at: { x: position.x - 20 * zoom, y: position.y - 96 * zoom } });
      })
      .child(svg("mods/open-in-editor/editor.svg").size(15).flex_none())
      .child("Open in Editor").child(svg("mods/open-in-editor/chevron.svg").size(13).flex_none());
  }
}
