import { Plugin } from "@opencode/plugin/tui"
import { createMermaidCodeBlockRenderer } from "./markdown.js"
import { resolveOpenmiDiagramPalette } from "./palette.js"

export default Plugin.define({
  id: "openmi.merman",
  setup(context) {
    context.markdown.registerCodeBlockRenderer(
      "mermaid",
      createMermaidCodeBlockRenderer(context.renderer, () => ({
        colors: resolveOpenmiDiagramPalette(context.theme, context.themeMode),
      })),
    )
  },
})
