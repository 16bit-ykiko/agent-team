import { createContext } from "react";

// Below this size, requesting a transcoded WebP preview isn't worth the extra
// work; load the raw file directly.
export const PREVIEW_IMAGE_MIN_BYTES = 128 * 1024;

const RESIZABLE_IMAGE_EXT = /\.(png|jpe?g|webp|bmp)$/i;
const VIDEO_EXT = /\.(mp4|webm|mov|m4v|ogv|mkv)$/i;
const AUDIO_EXT = /\.(mp3|wav|m4a|ogg|opus|flac|aac)$/i;
const EXTERNAL_URL = /^(?:https?:|data:|blob:|\/\/)/i;

// Resolves a relative or local markdown media path (![alt](src)) to a servable
// URL (api/file/raw?... or uploads/...). Null when no workspace/project context.
export const MediaUrlContext = createContext<((src: string) => string | null) | null>(null);

function stripQueryHash(s: string): string {
  return s.replace(/[?#].*$/, "");
}

export function isResizableImagePath(pathOrUrl: string): boolean {
  return RESIZABLE_IMAGE_EXT.test(stripQueryHash(pathOrUrl));
}

export function isVideoPath(pathOrUrl: string): boolean {
  return VIDEO_EXT.test(stripQueryHash(pathOrUrl));
}

export function isAudioPath(pathOrUrl: string): boolean {
  return AUDIO_EXT.test(stripQueryHash(pathOrUrl));
}

export function isExternalMediaUrl(url: string): boolean {
  return EXTERNAL_URL.test(url);
}

export function withQueryParam(url: string, key: string, value: string): string {
  const hashIdx = url.indexOf("#");
  const base = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}${hash}`;
}

export function previewImageUrl(
  rawUrl: string,
  width: number,
  pathOrName?: string,
  size?: number,
): string {
  if (isExternalMediaUrl(rawUrl)) return rawUrl;
  if (size !== undefined && size <= PREVIEW_IMAGE_MIN_BYTES) return rawUrl;
  if (pathOrName !== undefined && !isResizableImagePath(pathOrName)) return rawUrl;
  return withQueryParam(rawUrl, "w", String(width));
}

export function videoPosterUrl(rawUrl: string): string | undefined {
  if (isExternalMediaUrl(rawUrl)) return undefined;
  return withQueryParam(rawUrl, "poster", "1");
}

// Strips file://, query, and hash before decoding URI escapes so relative
// filenames with spaces or CJK characters ("my%20diagram.png") resolve cleanly.
export function decodeMediaPath(src: string): string | null {
  const clean = src.replace(/^file:\/\//i, "").trim();
  if (!clean || clean.startsWith("#")) return null;
  const pathPart = clean.replace(/[?#].*$/, "");
  if (!pathPart) return null;
  try {
    return decodeURI(pathPart);
  } catch {
    return pathPart;
  }
}

// Resolves a markdown media reference in a workspace chat: uploads/... is
// already a served route, other local paths go through api/file/raw.
export function workspaceMediaUrl(wsId: string, src: string): string | null {
  const decoded = decodeMediaPath(src);
  if (!decoded) return null;
  if (decoded.startsWith("uploads/") || decoded.startsWith("/uploads/")) {
    return decoded.replace(/^\/+/, "");
  }
  return `api/file/raw?ws=${encodeURIComponent(wsId)}&path=${encodeURIComponent(decoded)}`;
}
