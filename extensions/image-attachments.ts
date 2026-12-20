/**
 * Image Attachments Extension for Pi
 *
 * Workflow:
 *   1. Paste or drag/drop an image path/URL into the editor.
 *   2. The path is immediately replaced in the editor with `[#image 1]`, `[#image 2]`, etc.,
 *      and the image is stored in memory. Delete the placeholder text to remove an image before sending.
 *   3. On submit, Pi sends your text containing the placeholder(s) along with the actual image attachment(s).
 *   4. The submitted image(s) are rendered back in the conversation so you can confirm what was attached.
 *   5. Before sending to the model, checks if the active model supports images; if not, converts images
 *      to base64 text blocks (`data:<mimeType>;base64,<data>`).
 */
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  CUSTOM_SUBMITTED_MESSAGE_TYPE,
  formatPlaceholder,
  parsePlaceholderIds,
  prepareContextMessagesForModel,
  readSystemClipboardImage,
  renderSubmittedImagesComponent,
  replaceImagePathsWithPlaceholders,
  type ImageAttachment,
  type StoredImageEntry,
} from "./lib/image-attachments.ts";

export default function (pi: ExtensionAPI) {
  let nextImageId = 1;
  const storedImages = new Map<number, StoredImageEntry>();
  let pendingSubmittedRender: StoredImageEntry[] = [];
  let isProcessingPaste = false;
  let tuiMod: any = null;

  // Preload pi-tui asynchronously so message renderer has it synchronously
  import("@earendil-works/pi-tui")
    .then((mod) => {
      tuiMod = mod;
    })
    .catch(() => {});

  const allocateId = () => nextImageId++;

  function storeEntry(entry: StoredImageEntry) {
    storedImages.set(entry.id, entry);
  }

  // Render submitted images back in the conversation transcript
  pi.registerMessageRenderer<{ images?: StoredImageEntry[] }>(
    CUSTOM_SUBMITTED_MESSAGE_TYPE,
    (message, _options, theme) => {
      const items = message.details?.images;
      if (!items || items.length === 0) return undefined;
      return renderSubmittedImagesComponent(tuiMod, items, theme);
    },
  );

  // Immediately detect pasted/drag-dropped local image paths in the editor and replace with [#image N]
  pi.on("session_start", (_event, ctx) => {
    nextImageId = 1;
    storedImages.clear();
    pendingSubmittedRender = [];
    if (!ctx.hasUI || !ctx.ui.onTerminalInput) return;

    ctx.ui.onTerminalInput((data: string) => {
      const pasteMatch = data.match(/\x1b\[200~([\s\S]*?)\x1b\[201~/);

      const inspectEditor = async (pastedSnippet?: string) => {
        if (isProcessingPaste) return;
        isProcessingPaste = true;
        try {
          const editorText = ctx.ui.getEditorText();
          if (!editorText) return;

          const { text: updatedText, entries } = await replaceImagePathsWithPlaceholders(
            editorText,
            { cwd: ctx.cwd, allocateId, checkClipboard: false },
          );

          if (entries.length > 0) {
            for (const entry of entries) {
              storeEntry(entry);
            }
            // Only update editor if text still matches what we read (avoid clobbering fast typing)
            if (ctx.ui.getEditorText() === editorText) {
              ctx.ui.setEditorText(updatedText);
            }
          } else if (pastedSnippet) {
            // In case pasted snippet had the path before editor flushed
            const snippetRes = await replaceImagePathsWithPlaceholders(pastedSnippet, {
              cwd: ctx.cwd,
              allocateId,
              checkClipboard: false,
            });
            if (snippetRes.entries.length > 0) {
              const latestEditor = ctx.ui.getEditorText();
              if (latestEditor.includes(pastedSnippet)) {
                for (const entry of snippetRes.entries) {
                  storeEntry(entry);
                }
                ctx.ui.setEditorText(latestEditor.replace(pastedSnippet, snippetRes.text));
              }
            }
          }
        } catch {
          // Ignore UI polling errors
        } finally {
          isProcessingPaste = false;
        }
      };

      if (pasteMatch) {
        const pastedText = pasteMatch[1].trim();
        setTimeout(() => void inspectEditor(pastedText), 20);
      } else {
        setTimeout(() => void inspectEditor(), 50);
      }
      return undefined;
    });
  });

  // On submit: resolve [#image N] placeholders + any unreplaced paths in text, and attach images
  pi.on("input", async (event, ctx) => {
    if (event.source === "extension") {
      return { action: "continue" };
    }

    // Replace any raw paths still in event.text (e.g. instant Enter or RPC input)
    const { text: resolvedText, entries: inlineEntries } = await replaceImagePathsWithPlaceholders(
      event.text,
      { cwd: ctx.cwd, allocateId, checkClipboard: true, fetchRemote: true },
    );

    for (const entry of inlineEntries) {
      storeEntry(entry);
    }

    // Collect only images whose [#image N] placeholders are still present in the submitted text
    const referencedIds = parsePlaceholderIds(resolvedText);
    const attachedEntries: StoredImageEntry[] = [];
    const seenIds = new Set<number>();

    for (const id of referencedIds) {
      if (seenIds.has(id)) continue;
      const entry = storedImages.get(id);
      if (entry) {
        seenIds.add(id);
        attachedEntries.push(entry);
      }
    }

    // Reset stored images for the next turn
    storedImages.clear();

    if (attachedEntries.length === 0) {
      return { action: "continue" };
    }

    pendingSubmittedRender = attachedEntries;

    const combinedImages: ImageAttachment[] = [
      ...(event.images ?? []),
      ...attachedEntries.map((e) => e.attachment),
    ];

    return {
      action: "transform",
      text: resolvedText,
      images: combinedImages,
    };
  });

  // Inject display-only custom message right after the user prompt so submitted images render in chat
  pi.on("before_agent_start", (event) => {
    if (event.messageType !== "user" || pendingSubmittedRender.length === 0) {
      return;
    }
    const imagesToRender = pendingSubmittedRender;
    pendingSubmittedRender = [];
    return {
      message: {
        customType: CUSTOM_SUBMITTED_MESSAGE_TYPE,
        content: "",
        display: true,
        details: { images: imagesToRender },
      },
    };
  });

  // Before sending to model:
  // 1. Strip display-only confirmation messages from LLM context
  // 2. If active model does not support images, convert image parts to base64 text
  pi.on("context", (event, ctx) => {
    const { messages, changed } = prepareContextMessagesForModel(event.messages, ctx.model);
    if (changed) {
      return { messages };
    }
  });

  // Helper to insert a clipboard image as [#image N] into editor
  async function pasteClipboardIntoEditor(ctx: ExtensionContext) {
    const clipResult = await readSystemClipboardImage();
    if (!clipResult) {
      ctx.ui.notify("No image found on system clipboard.", "warning");
      return;
    }

    const id = allocateId();
    const placeholder = formatPlaceholder(id);
    storeEntry({
      id,
      placeholder,
      label: clipResult.filename || "clipboard.png",
      attachment: clipResult.attachment,
    });

    const current = ctx.ui.getEditorText();
    const separator = current && !current.endsWith(" ") && !current.endsWith("\n") ? " " : "";
    ctx.ui.setEditorText(`${current}${separator}${placeholder} `);
  }

  // /paste-image [prompt]
  pi.registerCommand("paste-image", {
    description: "Paste an image from system clipboard as [#image N]",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const promptArg = args.trim();
      if (!promptArg) {
        await pasteClipboardIntoEditor(ctx);
        return;
      }

      const clipResult = await readSystemClipboardImage();
      if (!clipResult) {
        ctx.ui.notify("No image found on system clipboard.", "warning");
        return;
      }

      const id = allocateId();
      const placeholder = formatPlaceholder(id);
      const entry: StoredImageEntry = {
        id,
        placeholder,
        label: clipResult.filename || "clipboard.png",
        attachment: clipResult.attachment,
      };
      pendingSubmittedRender = [entry];

      await ctx.sendUserMessage([
        { type: "text", text: `${promptArg} ${placeholder}` },
        clipResult.attachment,
      ]);
    },
  });

  // ctrl+shift+v shortcut to paste clipboard image as [#image N]
  try {
    pi.registerShortcut?.("ctrl+shift+v", {
      description: "Paste clipboard image as [#image N] placeholder",
      handler: pasteClipboardIntoEditor,
    });
  } catch {}
}
