import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const CUSTOM_SUBMITTED_MESSAGE_TYPE = "image-attachments-submitted";

export interface ImageAttachment {
  type: "image";
  data: string;
  mimeType: string;
}

export interface StoredImageEntry {
  id: number;
  placeholder: string;
  label: string;
  attachment: ImageAttachment;
}

export interface ClipboardReader {
  getImage?(): Promise<Uint8Array | null | undefined>;
  getFilePaths?(): Promise<string[] | null | undefined>;
  getText?(): Promise<string | null | undefined>;
}

export const SUPPORTED_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".bmp",
  ".tiff",
  ".tif",
  ".ico",
  ".avif",
]);

export function formatPlaceholder(id: number): string {
  return `[#image ${id}]`;
}

export function parsePlaceholderIds(text: string): number[] {
  const ids: number[] = [];
  const regex = /\[#image\s+(\d+)\]/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const num = parseInt(match[1], 10);
    if (!Number.isNaN(num) && num > 0) {
      ids.push(num);
    }
  }
  return ids;
}

export function detectMimeTypeFromBytes(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
  ) {
    return "image/tiff";
  }
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return "image/x-icon";
  }
  if (bytes.length >= 10) {
    const head = Buffer.from(bytes.slice(0, 200)).toString("utf8").trim().toLowerCase();
    if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) {
      return "image/svg+xml";
    }
  }
  return null;
}

export function detectMimeTypeFromExtension(ext: string): string | null {
  const normalized = ext.toLowerCase();
  switch (normalized) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".svg":
      return "image/svg+xml";
    case ".bmp":
      return "image/bmp";
    case ".tiff":
    case ".tif":
      return "image/tiff";
    case ".ico":
      return "image/x-icon";
    case ".avif":
      return "image/avif";
    default:
      return null;
  }
}

export function resolveImagePath(rawPath: string, cwd = process.cwd()): string | null {
  let cleaned = rawPath.trim();
  if (!cleaned) return null;

  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  if (cleaned.startsWith("file://")) {
    try {
      const url = new URL(cleaned);
      cleaned = decodeURIComponent(url.pathname);
      if (platform() === "win32" && /^\/[a-zA-Z]:/.test(cleaned)) {
        cleaned = cleaned.slice(1);
      }
    } catch {
      cleaned = decodeURIComponent(cleaned.replace(/^file:\/\//, ""));
    }
  }

  cleaned = cleaned.replace(/\\([ \t()[\]{}'"`&$;|*?~<>!#])/g, "$1");

  if (cleaned === "~") {
    cleaned = homedir();
  } else if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    cleaned = resolve(homedir(), cleaned.slice(2));
  }

  const resolved = isAbsolute(cleaned) ? resolve(cleaned) : resolve(cwd, cleaned);

  try {
    if (!existsSync(resolved)) return null;
    const stat = statSync(resolved);
    if (!stat.isFile() || stat.size === 0) return null;
    return resolved;
  } catch {
    return null;
  }
}

export function parseDataUri(uri: string): ImageAttachment | null {
  const match = uri.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return null;
  return { type: "image", mimeType: match[1].toLowerCase(), data: match[2] };
}

async function tryResizeImage(
  bytes: Buffer,
  mimeType: string,
): Promise<{ data: string; mimeType: string } | null> {
  try {
    const mod = await import("@earendil-works/pi-coding-agent");
    if (typeof mod.resizeImage === "function") {
      const res = await mod.resizeImage(bytes, mimeType);
      if (res && res.data) {
        return { data: res.data, mimeType: res.mimeType };
      }
    }
  } catch {}
  return null;
}

async function tryGetNativeClipboard(): Promise<ClipboardReader | undefined> {
  try {
    const mod = await import("@earendil-works/pi-tui");
    if (typeof mod.getNativeClipboard === "function") {
      return mod.getNativeClipboard();
    }
  } catch {}
  return undefined;
}

export async function processImageBytes(
  bytes: Uint8Array | Buffer,
  hintMimeType?: string | null,
): Promise<ImageAttachment | null> {
  const detectedMime = detectMimeTypeFromBytes(bytes) || hintMimeType || "image/png";
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);

  const resized = await tryResizeImage(buf, detectedMime);
  if (resized) {
    return { type: "image", mimeType: resized.mimeType, data: resized.data };
  }

  return { type: "image", mimeType: detectedMime, data: buf.toString("base64") };
}

export async function loadImageAttachmentFromFile(
  filePath: string,
  cwd = process.cwd(),
): Promise<ImageAttachment | null> {
  const resolved = resolveImagePath(filePath, cwd);
  if (!resolved) return null;

  try {
    const bytes = readFileSync(resolved);
    const ext = resolved.slice(resolved.lastIndexOf("."));
    const hintMime = detectMimeTypeFromExtension(ext);
    return await processImageBytes(bytes, hintMime);
  } catch {
    return null;
  }
}

export async function loadImageAttachmentFromUrl(urlStr: string): Promise<ImageAttachment | null> {
  let cleaned = urlStr.trim();
  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  if (!cleaned.startsWith("http://") && !cleaned.startsWith("https://")) {
    return null;
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(cleaned, {
      signal: controller.signal,
      headers: { "User-Agent": "pi-agent-image-extension" },
    });
    clearTimeout(timeout);

    if (!res.ok) return null;

    const maxBytes = 20 * 1024 * 1024;
    const contentLen = Number(res.headers.get("content-length"));
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      controller.abort();
      return null;
    }

    const arrayBuf = await res.arrayBuffer();
    const bytes = Buffer.from(arrayBuf);
    if (bytes.length === 0 || bytes.length > maxBytes) return null;

    const contentType = res.headers.get("content-type");
    const mime = contentType ? contentType.split(";")[0].trim().toLowerCase() : null;

    return await processImageBytes(bytes, mime);
  } catch {
    return null;
  }
}

export async function readSystemClipboardImage(
  customClipboard?: ClipboardReader,
): Promise<{ attachment: ImageAttachment; filename?: string } | null> {
  const clip = customClipboard ?? (await tryGetNativeClipboard());

  try {
    if (clip?.getImage) {
      const imgBytes = await clip.getImage();
      if (imgBytes && imgBytes.length > 0) {
        const attachment = await processImageBytes(imgBytes, "image/png");
        if (attachment) return { attachment, filename: "clipboard.png" };
      }
    }
  } catch {}

  try {
    if (clip?.getFilePaths) {
      const paths = await clip.getFilePaths();
      if (paths && paths.length > 0) {
        for (const candidate of paths) {
          const attachment = await loadImageAttachmentFromFile(candidate);
          if (attachment) return { attachment, filename: basename(candidate) };
        }
      }
    }
  } catch {}

  try {
    if (clip?.getText) {
      const text = await clip.getText();
      if (text) {
        const trimmed = text.trim();
        if (trimmed.startsWith("data:image/")) {
          const dataUri = parseDataUri(trimmed);
          if (dataUri) return { attachment: dataUri, filename: "clipboard.png" };
        }
        if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
          const webImg = await loadImageAttachmentFromUrl(trimmed);
          if (webImg) return { attachment: webImg, filename: basename(new URL(trimmed).pathname) || "image.png" };
        }
        const resolved = resolveImagePath(trimmed);
        if (resolved) {
          const attachment = await loadImageAttachmentFromFile(resolved);
          if (attachment) return { attachment, filename: basename(resolved) };
        }
      }
    }
  } catch {}

  if (customClipboard) return null;

  const os = platform();
  const maxBuffer = 50 * 1024 * 1024;

  if (os === "darwin") {
    try {
      const { stdout } = await execFileAsync(
        "osascript",
        [
          "-e",
          "try\n  set pngData to (the clipboard as «class PNGf»)\n  return pngData\non error\n  return \"\"\nend try",
        ],
        { timeout: 3000, maxBuffer },
      );
      const raw = stdout.trim();
      if (raw.length > 16) {
        const hexMatch = raw.match(/([0-9A-Fa-f]{16,})/);
        if (hexMatch) {
          const bytes = Buffer.from(hexMatch[1], "hex");
          if (bytes.length > 0) {
            const attachment = await processImageBytes(bytes, "image/png");
            if (attachment) return { attachment, filename: "clipboard.png" };
          }
        }
      }
    } catch {}
  } else if (os === "linux") {
    if (process.env.WAYLAND_DISPLAY) {
      try {
        const { stdout } = await execFileAsync("wl-paste", ["--type", "image/png", "--no-newline"], {
          encoding: "buffer",
          timeout: 3000,
          maxBuffer,
        });
        if (stdout && stdout.length > 0) {
          const attachment = await processImageBytes(stdout, "image/png");
          if (attachment) return { attachment, filename: "clipboard.png" };
        }
      } catch {}
    }
    if (process.env.DISPLAY) {
      try {
        const { stdout } = await execFileAsync(
          "xclip",
          ["-selection", "clipboard", "-target", "image/png", "-out"],
          { encoding: "buffer", timeout: 3000, maxBuffer },
        );
        if (stdout && stdout.length > 0) {
          const attachment = await processImageBytes(stdout, "image/png");
          if (attachment) return { attachment, filename: "clipboard.png" };
        }
      } catch {}
    }
  } else if (os === "win32") {
    try {
      const psScript = `
Add-Type -AssemblyName System.Windows.Forms
$img = [System.Windows.Forms.Clipboard]::GetImage()
if ($img -ne $null) {
    $ms = New-Object System.IO.MemoryStream
    $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    [System.Convert]::ToBase64String($ms.ToArray())
}
`;
      const { stdout } = await execFileAsync("powershell", ["-NoProfile", "-Command", psScript], {
        timeout: 4000,
        maxBuffer,
      });
      const b64 = stdout.trim();
      if (b64) {
        return {
          attachment: { type: "image", mimeType: "image/png", data: b64 },
          filename: "clipboard.png",
        };
      }
    } catch {}
  }

  return null;
}

interface RawMatch {
  originalText: string;
  startIndex: number;
  label: string;
  attachment: ImageAttachment;
}

/**
 * Scan text for raw image references (paths, file:// URLs, http(s) URLs, data URIs, Rex clipboard paths,
 * and optional [clipboard] tokens), load them into memory, and replace each occurrence in `text`
 * with `[#image N]`.
 */
export async function replaceImagePathsWithPlaceholders(
  text: string,
  options: {
    cwd?: string;
    allocateId: () => number;
    checkClipboard?: boolean;
    fetchRemote?: boolean;
    customClipboard?: ClipboardReader;
  },
): Promise<{ text: string; entries: StoredImageEntry[] }> {
  const cwd = options.cwd ?? process.cwd();
  const allowClipboard = options.checkClipboard ?? false;
  const matches: RawMatch[] = [];

  // 1. Optional [clipboard] tokens
  if (allowClipboard) {
    const clipRegex = /\[(clipboard|clip|paste-image)\]|clipboard:image/gi;
    let clipMatch: RegExpExecArray | null;
    while ((clipMatch = clipRegex.exec(text)) !== null) {
      const clipImage = await readSystemClipboardImage(options.customClipboard);
      if (clipImage) {
        matches.push({
          originalText: clipMatch[0],
          startIndex: clipMatch.index,
          label: clipImage.filename || "clipboard.png",
          attachment: clipImage.attachment,
        });
      }
    }
  }

  // 2. Base64 data URIs
  const dataUriRegex = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g;
  let uriMatch: RegExpExecArray | null;
  while ((uriMatch = dataUriRegex.exec(text)) !== null) {
    const parsed = parseDataUri(uriMatch[0]);
    if (parsed) {
      matches.push({
        originalText: uriMatch[0],
        startIndex: uriMatch.index,
        label: "data-uri.png",
        attachment: parsed,
      });
    }
  }

  // 3. HTTP/HTTPS image URLs
  const httpUrlRegex = /https?:\/\/[^\s"'<>)\]]+\.(?:png|jpe?g|gif|webp|svg|bmp|tiff?|ico|avif)(?:\?[^\s"'<>)\]]*)?/gi;
  let httpMatch: RegExpExecArray | null;
  while (options.fetchRemote && (httpMatch = httpUrlRegex.exec(text)) !== null) {
    const attachment = await loadImageAttachmentFromUrl(httpMatch[0]);
    if (attachment) {
      let label = "web-image.png";
      try {
        label = basename(new URL(httpMatch[0]).pathname) || label;
      } catch {}
      matches.push({
        originalText: httpMatch[0],
        startIndex: httpMatch.index,
        label,
        attachment,
      });
    }
  }

  // 4. Rex clipboard paths
  const rexRegex = /(?:['"])?([^\s'"]*rex-clipboard-[A-Za-z0-9-]+\.png)(?:['"])?/gi;
  let rexMatch: RegExpExecArray | null;
  while ((rexMatch = rexRegex.exec(text)) !== null) {
    const attachment = await loadImageAttachmentFromFile(rexMatch[1], cwd);
    if (attachment) {
      matches.push({
        originalText: rexMatch[0],
        startIndex: rexMatch.index,
        label: basename(rexMatch[1]),
        attachment,
      });
    }
  }

  // 5. file:// URLs
  const fileUrlRegex = /file:\/\/[^\s"'<>)\]]+/gi;
  let fileMatch: RegExpExecArray | null;
  while ((fileMatch = fileUrlRegex.exec(text)) !== null) {
    const attachment = await loadImageAttachmentFromFile(fileMatch[0], cwd);
    if (attachment) {
      matches.push({
        originalText: fileMatch[0],
        startIndex: fileMatch.index,
        label: basename(fileMatch[0]),
        attachment,
      });
    }
  }

  // 6. Quoted paths
  const quotedRegex = /"([^"\n\r]+)"|'([^'\n\r]+)'/g;
  let quoteMatch: RegExpExecArray | null;
  while ((quoteMatch = quotedRegex.exec(text)) !== null) {
    const inner = quoteMatch[1] ?? quoteMatch[2];
    const dotIdx = inner.lastIndexOf(".");
    if (dotIdx !== -1 && SUPPORTED_EXTENSIONS.has(inner.slice(dotIdx).toLowerCase())) {
      const attachment = await loadImageAttachmentFromFile(inner, cwd);
      if (attachment) {
        matches.push({
          originalText: quoteMatch[0],
          startIndex: quoteMatch.index,
          label: basename(inner),
          attachment,
        });
      }
    }
  }

  // 7. Bare or shell-escaped paths
  const barePathRegex = /(?:[A-Za-z]:[\\/]|file:\/\/\/|\/|~\/|\.\.?\/)(?:\\ |\S)+\.(?:png|jpe?g|gif|webp|svg|bmp|tiff?|ico|avif)\b/gi;
  let bareMatch: RegExpExecArray | null;
  while ((bareMatch = barePathRegex.exec(text)) !== null) {
    const fullMatch = bareMatch[0];
    const attachment = await loadImageAttachmentFromFile(fullMatch, cwd);
    if (attachment) {
      matches.push({
        originalText: fullMatch,
        startIndex: bareMatch.index,
        label: basename(fullMatch.replace(/\\ /g, " ")),
        attachment,
      });
    }
  }

  // Sort by startIndex ascending, and longer match first so outer quoted matches win over inner substrings
  matches.sort((a, b) => a.startIndex - b.startIndex || b.originalText.length - a.originalText.length);
  const unique: RawMatch[] = [];
  for (const m of matches) {
    const mStart = m.startIndex;
    const mEnd = mStart + m.originalText.length;
    const overlaps = unique.some((u) => {
      const uStart = u.startIndex;
      const uEnd = uStart + u.originalText.length;
      return mStart < uEnd && uStart < mEnd;
    });
    if (!overlaps) {
      unique.push(m);
    }
  }

  if (unique.length === 0) {
    return { text, entries: [] };
  }

  // Replace from back to front so startIndex stays valid, but allocate IDs front to back
  const allocated: Array<{ match: RawMatch; entry: StoredImageEntry }> = unique.map((match) => {
    const id = options.allocateId();
    const placeholder = formatPlaceholder(id);
    return {
      match,
      entry: { id, placeholder, label: match.label, attachment: match.attachment },
    };
  });

  let updatedText = text;
  for (let i = allocated.length - 1; i >= 0; i--) {
    const { match, entry } = allocated[i];
    const before = updatedText.slice(0, match.startIndex);
    const after = updatedText.slice(match.startIndex + match.originalText.length);
    updatedText = `${before}${entry.placeholder}${after}`;
  }

  return {
    text: updatedText,
    entries: allocated.map((a) => a.entry),
  };
}

/**
 * Determine whether the given model supports multimodal image inputs.
 * Defaults to true when model metadata is absent.
 */
export function modelSupportsImages(model: { input?: string[] } | undefined | null): boolean {
  if (!model || !Array.isArray(model.input)) return true;
  return model.input.includes("image");
}

/**
 * Prepare context messages before sending to the LLM:
 * - Removes display-only image confirmation messages (`image-attachments-submitted`).
 * - If the target model does not support images, converts any ImageContent blocks
 *   into base64 text blocks (`data:<mimeType>;base64,<data>`).
 */
export function prepareContextMessagesForModel(
  messages: any[],
  model: { input?: string[] } | undefined | null,
): { messages: any[]; changed: boolean } {
  const supportsImages = modelSupportsImages(model);
  let changed = false;
  const output: any[] = [];

  for (const msg of messages) {
    if (msg?.customType === CUSTOM_SUBMITTED_MESSAGE_TYPE) {
      changed = true;
      continue;
    }

    if (!supportsImages && Array.isArray(msg?.content)) {
      let msgChanged = false;
      const newContent = msg.content.map((part: any) => {
        if (part?.type === "image" && typeof part.data === "string") {
          msgChanged = true;
          const mime = part.mimeType || "image/png";
          return {
            type: "text",
            text: `data:${mime};base64,${part.data}`,
          };
        }
        return part;
      });
      if (msgChanged) {
        changed = true;
        output.push({ ...msg, content: newContent });
        continue;
      }
    }

    output.push(msg);
  }

  return { messages: changed ? output : messages, changed };
}

/**
 * Render submitted image attachments back into the conversation transcript.
 */
export function renderSubmittedImagesComponent(
  tuiMod: any,
  items: StoredImageEntry[],
  theme: any,
): any {
  if (!tuiMod || !items || items.length === 0) return undefined;

  const { Container, Text, Image } = tuiMod;
  const container = new Container();

  for (const item of items) {
    const caption = theme?.fg
      ? `${theme.fg("accent", item.placeholder)} ${theme.fg("muted", item.label)}`
      : `${item.placeholder} ${item.label}`;
    container.addChild(new Text(caption, 1, 0));

    try {
      const imgComp = new Image(
        item.attachment.data,
        item.attachment.mimeType,
        { fallbackColor: (s: string) => (theme?.fg ? theme.fg("dim", s) : s) },
        { maxWidthCells: 48, maxHeightCells: 14, filename: item.label },
      );
      container.addChild(imgComp);
    } catch {
      const fallback = theme?.fg
        ? theme.fg("dim", `[${item.label}]`)
        : `[${item.label}]`;
      container.addChild(new Text(fallback, 1, 0));
    }
  }

  return container;
}
