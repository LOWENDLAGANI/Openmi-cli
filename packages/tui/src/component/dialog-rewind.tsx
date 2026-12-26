import { createMemo } from "solid-js"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"

/** `/rewind`: pick an earlier turn, then restore the chat and files (or the chat only). */
export function DialogRewind(props: { sessionID: string }) {
  const client = useClient()
  const data = useData()
  const dialog = useDialog()
  const toast = useToast()

  const messages = createMemo(() =>
    (data.session.message.list(props.sessionID) ?? []).filter(
      (message): message is Extract<typeof message, { type: "user" }> =>
        message.type === "user" && Boolean(message.text.trim()),
    ),
  )

  const rewind = async (messageID: string, files: boolean) => {
    dialog.clear()
    try {
      await client.api.session.interrupt({ sessionID: props.sessionID })
      await client.api.experimental.session.wait({ sessionID: props.sessionID })
      await client.api.session.revert.stage({ sessionID: props.sessionID, messageID, files })
      toast.show({
        message: files
          ? "Rewound the conversation and restored files. Run /redo to undo."
          : "Rewound the conversation. Run /redo to undo.",
        variant: "success",
        duration: 5000,
      })
    } catch (error) {
      toast.show({ title: "Rewind failed", message: errorMessage(error), variant: "error", duration: 6000 })
    }
  }

  return (
    <DialogSelect
      title="Rewind to a turn"
      searchInTitle
      titlePlaceholder="Search turns"
      options={messages()
        .toReversed()
        .map((message) => ({
          title: message.text.replace(/\s+/g, " ").trim(),
          value: message.id,
          description: new Date(message.time.created).toLocaleString(),
          onSelect: () => {
            dialog.replace(() => (
              <DialogSelect
                title="Restore"
                renderFilter={false}
                options={[
                  {
                    title: "Chat and files",
                    description: "Rewind the conversation to this turn and restore changed files to their state then",
                    value: "both" as const,
                    onSelect: () => void rewind(message.id, true),
                  },
                  {
                    title: "Chat only",
                    description: "Rewind the conversation without changing files on disk",
                    value: "chat" as const,
                    onSelect: () => void rewind(message.id, false),
                  },
                ]}
              />
            ))
          },
        }))}
      emptyView={<text>No turns to rewind to yet</text>}
      noMatchView={<text>No matching turns</text>}
    />
  )
}
