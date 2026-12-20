import { useEffect, useState } from "react";
import { formatSize } from "../format";
import { MediaLightbox } from "./MediaLightbox";
import { previewImageUrl, videoPosterUrl } from "./mediaUrl";

export function ImagePreview({
  rawUrl,
  alt,
  path,
  size,
  previewWidth = 1200,
  className,
  showToolbar = false,
}: {
  rawUrl: string;
  alt: string;
  path?: string;
  size?: number;
  previewWidth?: number;
  className?: string;
  showToolbar?: boolean;
}) {
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [forceOriginal, setForceOriginal] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);

  useEffect(() => {
    setForceOriginal(false);
    setPreviewFailed(false);
  }, [rawUrl]);

  const previewSrc = previewImageUrl(rawUrl, previewWidth, path, size);
  const isPreview = previewSrc !== rawUrl && !forceOriginal && !previewFailed;
  const src = isPreview ? previewSrc : rawUrl;
  const lightboxSrc = isPreview ? previewImageUrl(rawUrl, 1600, path, size) : rawUrl;

  return (
    <>
      <span
        className={className ? `media-image-wrap ${className}` : "media-image-wrap"}
        data-media-path={path || rawUrl}
      >
        <button
          type="button"
          className="media-image-trigger"
          aria-label={alt ? `Preview ${alt}` : "Preview image"}
          onClick={() => setLightboxOpen(true)}
        >
          <img
            src={src}
            alt={alt}
            loading="lazy"
            decoding="async"
            onError={() => {
              if (isPreview) setPreviewFailed(true);
            }}
          />
        </button>
        {showToolbar && (
          <span className="media-meta-bar">
            {size !== undefined && <span className="media-meta-info">{formatSize(size)}</span>}
            {isPreview && (
              <button
                type="button"
                className="media-meta-btn"
                onClick={() => setForceOriginal(true)}
              >
                Load original
              </button>
            )}
            <button type="button" className="media-meta-btn" onClick={() => setLightboxOpen(true)}>
              Zoom
            </button>
          </span>
        )}
      </span>
      {lightboxOpen && (
        <MediaLightbox
          item={{
            kind: "image",
            src: lightboxSrc,
            originalSrc: rawUrl,
            alt,
            size,
          }}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </>
  );
}

export function VideoPlayer({
  src,
  name,
  size,
  compact = false,
}: {
  src: string;
  name: string;
  size?: number;
  compact?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const poster = videoPosterUrl(src);

  return (
    <span className={compact ? "file-video is-compact" : "file-video"} data-media-path={src}>
      {failed ? (
        <span className="file-note">
          This video format cannot be played in this browser ·{" "}
          <a href={src} target="_blank" rel="noopener noreferrer">
            open raw
          </a>
        </span>
      ) : (
        <video
          src={src}
          poster={poster}
          controls
          playsInline
          preload="metadata"
          aria-label={name}
          onError={() => setFailed(true)}
        />
      )}
      {!compact && (
        <span className="media-meta-bar">
          <span className="media-meta-info">{size !== undefined ? formatSize(size) : name}</span>
          <a className="media-meta-btn" href={src} target="_blank" rel="noopener noreferrer">
            Open raw
          </a>
        </span>
      )}
    </span>
  );
}

export function AudioPlayer({ src, name, size }: { src: string; name: string; size?: number }) {
  const [failed, setFailed] = useState(false);

  return (
    <span className="file-audio" data-media-path={src}>
      <span className="file-audio-head">
        <span className="file-audio-name clip" title={name}>
          {name}
        </span>
        {size !== undefined && <span className="media-meta-info">{formatSize(size)}</span>}
      </span>
      {failed ? (
        <span className="file-note">
          This audio format cannot be played in this browser ·{" "}
          <a href={src} target="_blank" rel="noopener noreferrer">
            open raw
          </a>
        </span>
      ) : (
        <audio
          src={src}
          controls
          preload="metadata"
          aria-label={name}
          onError={() => setFailed(true)}
        />
      )}
    </span>
  );
}
