import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CUSTOM_SUBMITTED_MESSAGE_TYPE,
  detectMimeTypeFromBytes,
  detectMimeTypeFromExtension,
  loadImageAttachmentFromFile,
  modelSupportsImages,
  parseDataUri,
  parsePlaceholderIds,
  prepareContextMessagesForModel,
  renderSubmittedImagesComponent,
  replaceImagePathsWithPlaceholders,
  resolveImagePath,
  type ClipboardReader,
} from "../extensions/lib/image-attachments.ts";
import imageAttachmentsExtension from "../extensions/image-attachments.ts";

// 1x1 transparent PNG bytes
const TINY_PNG_BUFFER = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

// 1x1 JPEG bytes
const TINY_JPEG_BUFFER = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48,
  0x00, 0x48, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43, 0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08,
  0x07, 0x07, 0x07, 0x09, 0x09, 0x08, 0x0a, 0x0c, 0x14, 0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12,
  0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a, 0x1c, 0x1c, 0x20, 0x24, 0x2e, 0x27, 0x20,
  0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29, 0x2c, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1f, 0x27,
  0x39, 0x3d, 0x38, 0x32, 0x3c, 0x2e, 0x33, 0x34, 0x32, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01,
  0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x1f, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01,
  0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04,
  0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f,
  0x00, 0xbf, 0x80, 0xff, 0xd9,
]);

test("detects MIME types from extensions and magic bytes", () => {
  assert.equal(detectMimeTypeFromExtension(".png"), "image/png");
  assert.equal(detectMimeTypeFromExtension(".JPG"), "image/jpeg");
  assert.equal(detectMimeTypeFromExtension(".webp"), "image/webp");
  assert.equal(detectMimeTypeFromExtension(".svg"), "image/svg+xml");
  assert.equal(detectMimeTypeFromExtension(".txt"), null);

  assert.equal(detectMimeTypeFromBytes(TINY_PNG_BUFFER), "image/png");
  assert.equal(detectMimeTypeFromBytes(TINY_JPEG_BUFFER), "image/jpeg");
  assert.equal(detectMimeTypeFromBytes(Buffer.from("GIF89a")), "image/gif");
  assert.equal(detectMimeTypeFromBytes(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>")), "image/svg+xml");
  assert.equal(detectMimeTypeFromBytes(Buffer.from("not-an-image")), null);
});

test("resolves image paths across quotes, tilde, file URLs, and shell escapes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-img-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const normalFile = join(dir, "test.png");
  const fileWithSpace = join(dir, "my screenshot.png");
  const emptyFile = join(dir, "empty.png");

  await writeFile(normalFile, TINY_PNG_BUFFER);
  await writeFile(fileWithSpace, TINY_PNG_BUFFER);
  await writeFile(emptyFile, Buffer.alloc(0));

  assert.equal(resolveImagePath(normalFile, dir), normalFile);
  assert.equal(resolveImagePath(`"${normalFile}"`, dir), normalFile);
  assert.equal(resolveImagePath(`'${normalFile}'`, dir), normalFile);
  assert.equal(resolveImagePath(fileWithSpace.replace(/ /g, "\\ "), dir), fileWithSpace);
  assert.equal(resolveImagePath(`file://${normalFile}`, dir), normalFile);
  assert.equal(resolveImagePath(`file://${fileWithSpace.replace(/ /g, "%20")}`, dir), fileWithSpace);
  assert.equal(resolveImagePath("./test.png", dir), normalFile);
  assert.equal(resolveImagePath(join(dir, "nonexistent.png"), dir), null);
  assert.equal(resolveImagePath(emptyFile, dir), null);
});

test("parses data URIs and loads image files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-img-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const file = join(dir, "pixel.png");
  await writeFile(file, TINY_PNG_BUFFER);

  const loaded = await loadImageAttachmentFromFile(file);
  assert.ok(loaded);
  assert.equal(loaded.type, "image");
  assert.equal(loaded.mimeType, "image/png");
  assert.equal(loaded.data, TINY_PNG_BUFFER.toString("base64"));

  const dataUri = `data:image/png;base64,${TINY_PNG_BUFFER.toString("base64")}`;
  const parsed = parseDataUri(dataUri);
  assert.ok(parsed);
  assert.equal(parsed.type, "image");
  assert.equal(parsed.mimeType, "image/png");
  assert.equal(parsed.data, TINY_PNG_BUFFER.toString("base64"));

  assert.equal(parseDataUri("data:text/plain;base64,SGVsbG8="), null);
  assert.equal(parseDataUri("invalid-data"), null);
});

test("replaces pasted/dropped image paths with [#image N] placeholders in place", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-img-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const rexFile = join(dir, "rex-clipboard-37B4D46E-89BA-413D-B3FE-DF5D76C2FE0C.png");
  const img2 = join(dir, "my after.jpg");
  await writeFile(rexFile, TINY_PNG_BUFFER);
  await writeFile(img2, TINY_JPEG_BUFFER);

  let counter = 1;
  const res = await replaceImagePathsWithPlaceholders(
    `Compare ${rexFile} with "${img2}" and fix layout`,
    { cwd: dir, allocateId: () => counter++ },
  );

  assert.equal(res.text, "Compare [#image 1] with [#image 2] and fix layout");
  assert.equal(res.entries.length, 2);
  assert.equal(res.entries[0].id, 1);
  assert.equal(res.entries[0].placeholder, "[#image 1]");
  assert.equal(res.entries[0].attachment.mimeType, "image/png");
  assert.equal(res.entries[1].id, 2);
  assert.equal(res.entries[1].placeholder, "[#image 2]");
  assert.equal(res.entries[1].attachment.mimeType, "image/jpeg");

  assert.deepEqual(parsePlaceholderIds(res.text), [1, 2]);
});

test("handles [clipboard] token replacement with mock clipboard", async () => {
  const mockClipboard: ClipboardReader = {
    getImage: async () => TINY_PNG_BUFFER,
  };
  let counter = 1;
  const res = await replaceImagePathsWithPlaceholders("Explain this [clipboard]", {
    allocateId: () => counter++,
    checkClipboard: true,
    customClipboard: mockClipboard,
  });

  assert.equal(res.text, "Explain this [#image 1]");
  assert.equal(res.entries.length, 1);
  assert.equal(res.entries[0].attachment.mimeType, "image/png");
});

test("leaves normal code, paths, and non-image text completely untouched", async () => {
  const codePrompt = `Please check src/components/button.tsx and update import './styles.css';`;
  let counter = 1;
  const res = await replaceImagePathsWithPlaceholders(codePrompt, {
    allocateId: () => counter++,
  });
  assert.equal(res.entries.length, 0);
  assert.equal(res.text, codePrompt);
});

test("checks model image support and converts images to base64 for text-only models", () => {
  assert.equal(modelSupportsImages(undefined), true);
  assert.equal(modelSupportsImages({ input: ["text", "image"] }), true);
  assert.equal(modelSupportsImages({ input: ["text"] }), false);

  const sampleMessages = [
    {
      role: "user",
      content: [
        { type: "text", text: "Look at [#image 1]" },
        { type: "image", data: "QUJD", mimeType: "image/png" },
      ],
    },
    {
      role: "custom",
      customType: CUSTOM_SUBMITTED_MESSAGE_TYPE,
      content: "",
      display: true,
      details: { images: [] },
    },
  ];

  // Multimodal model: strips display-only custom message, keeps image block intact
  const multimodal = prepareContextMessagesForModel(sampleMessages, { input: ["text", "image"] });
  assert.equal(multimodal.changed, true);
  assert.equal(multimodal.messages.length, 1);
  assert.equal(multimodal.messages[0].content[1].type, "image");
  assert.equal(multimodal.messages[0].content[1].data, "QUJD");

  // Text-only model: strips custom message AND converts image block to base64 data URI text block
  const textOnly = prepareContextMessagesForModel(sampleMessages, { input: ["text"] });
  assert.equal(textOnly.changed, true);
  assert.equal(textOnly.messages.length, 1);
  assert.equal(textOnly.messages[0].content[1].type, "text");
  assert.equal(textOnly.messages[0].content[1].text, "data:image/png;base64,QUJD");
});

test("renders submitted images back in conversation via custom message renderer", () => {
  class MockContainer {
    children: any[] = [];
    addChild(c: any) {
      this.children.push(c);
    }
  }
  class MockText {
    text: string;
    constructor(text: string) {
      this.text = text;
    }
  }
  class MockImage {
    data: string;
    mimeType: string;
    constructor(data: string, mimeType: string) {
      this.data = data;
      this.mimeType = mimeType;
    }
  }

  const fakeTui = { Container: MockContainer, Text: MockText, Image: MockImage };
  const comp = renderSubmittedImagesComponent(
    fakeTui,
    [
      {
        id: 1,
        placeholder: "[#image 1]",
        label: "shot.png",
        attachment: { type: "image", data: "QUJD", mimeType: "image/png" },
      },
    ],
    undefined,
  );

  assert.ok(comp);
  assert.equal(comp.children.length, 2);
  assert.equal(comp.children[0].text, "[#image 1] shot.png");
  assert.equal(comp.children[1].data, "QUJD");
  assert.equal(comp.children[1].mimeType, "image/png");
});

test("full workflow: paste -> placeholder in editor -> delete placeholder -> submit -> render confirmation -> context conversion", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-img-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const img1 = join(dir, "one.png");
  const img2 = join(dir, "two.png");
  await writeFile(img1, TINY_PNG_BUFFER);
  await writeFile(img2, TINY_JPEG_BUFFER);

  const eventHandlers: Record<string, ((event: any, ctx: any) => any)[]> = {};
  const messageRenderers: Record<string, any> = {};
  let terminalInputListener: ((data: string) => any) | undefined;
  let editorText = "";
  let statusCalled = false;
  let widgetCalled = false;

  const mockPi: any = {
    on: (name: string, handler: any) => {
      eventHandlers[name] = eventHandlers[name] || [];
      eventHandlers[name].push(handler);
    },
    registerCommand: () => {},
    registerShortcut: () => {},
    registerMessageRenderer: (type: string, renderer: any) => {
      messageRenderers[type] = renderer;
    },
  };

  imageAttachmentsExtension(mockPi);

  assert.ok(messageRenderers[CUSTOM_SUBMITTED_MESSAGE_TYPE], "Registers custom message renderer");

  const mockCtx: any = {
    cwd: dir,
    hasUI: true,
    model: { input: ["text"] }, // Text-only model to test base64 fallback
    ui: {
      onTerminalInput: (fn: any) => {
        terminalInputListener = fn;
        return () => {};
      },
      getEditorText: () => editorText,
      setEditorText: (val: string) => {
        editorText = val;
      },
      setStatus: () => {
        statusCalled = true;
      },
      setWidget: () => {
        widgetCalled = true;
      },
      notify: () => {},
    },
  };

  // Trigger session_start
  eventHandlers["session_start"][0]({}, mockCtx);
  assert.ok(terminalInputListener);

  // 1. User pastes img1 and img2 into editor
  editorText = `${img1} and ${img2}`;
  terminalInputListener!(`\x1b[200~${editorText}\x1b[201~`);

  // Wait for async paste inspection
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(editorText, "[#image 1] and [#image 2]");
  assert.equal(statusCalled, false, "Should not set any status bar pill");
  assert.equal(widgetCalled, false, "Should not set any above-editor widget");

  // 2. User deletes [#image 1] from editor before submitting
  editorText = "Look at [#image 2]";

  // 3. User submits
  const inputResult = await eventHandlers["input"][0](
    { text: editorText, source: "interactive", images: undefined },
    mockCtx,
  );

  assert.equal(inputResult.action, "transform");
  assert.equal(inputResult.text, "Look at [#image 2]");
  assert.equal(inputResult.images.length, 1, "Only [#image 2] was kept and attached");
  assert.equal(inputResult.images[0].mimeType, "image/jpeg");

  // 4. before_agent_start injects display-only confirmation message
  const beforeStartRes = eventHandlers["before_agent_start"][0](
    { messageType: "user", prompt: inputResult.text, images: inputResult.images },
    mockCtx,
  );
  assert.ok(beforeStartRes?.message);
  assert.equal(beforeStartRes.message.customType, CUSTOM_SUBMITTED_MESSAGE_TYPE);
  assert.equal(beforeStartRes.message.display, true);
  assert.equal(beforeStartRes.message.details.images.length, 1);
  assert.equal(beforeStartRes.message.details.images[0].placeholder, "[#image 2]");

  // 5. context hook strips confirmation message and converts image to base64 for text-only model
  const contextRes = eventHandlers["context"][0](
    {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Look at [#image 2]" },
            inputResult.images[0],
          ],
        },
        beforeStartRes.message,
      ],
    },
    mockCtx,
  );
  assert.ok(contextRes?.messages);
  assert.equal(contextRes.messages.length, 1);
  assert.equal(contextRes.messages[0].content[1].type, "text");
  assert.match(contextRes.messages[0].content[1].text, /^data:image\/jpeg;base64,/);

  // Both the editor scan and the pasted-snippet fallback must stay local.
  const url = "https://example.test/shot.png";
  const fetchImage = t.mock.method(globalThis, "fetch", async () =>
    new Response(TINY_PNG_BUFFER, { headers: { "content-type": "image/png" } }));
  editorText = url;
  terminalInputListener!(`\x1b[200~${url}\x1b[201~`);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(fetchImage.mock.callCount(), 0);
  assert.equal(editorText, url);
  const submitted = await eventHandlers.input[0]({ text: editorText, source: "interactive" }, mockCtx);
  assert.equal(fetchImage.mock.callCount(), 1);
  assert.equal(submitted.images[0].mimeType, "image/png");
});

test("deduplicates overlapping quoted file:// URLs and handles monotonic IDs across turns", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-img-overlap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const img = join(dir, "shot.png");
  await writeFile(img, TINY_PNG_BUFFER);

  let counter = 1;
  const res = await replaceImagePathsWithPlaceholders(
    `Inspect "file://${img}" and also ${img}`,
    { cwd: dir, allocateId: () => counter++ },
  );

  assert.equal(res.text, "Inspect [#image 1] and also [#image 2]");
  assert.equal(res.entries.length, 2);
});
