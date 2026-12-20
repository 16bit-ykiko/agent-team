function compressToBlob(file: File, src: string, maxDim = 1600, quality = 0.85): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const scale = maxDim / Math.max(width, height);
          width = Math.round(width * scale);
          height = Math.round(height * scale);
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.getContext("2d")!.drawImage(img, 0, 0, width, height);
        canvas.toBlob(
          (blob) => {
            if (blob) resolve(blob);
            else reject(new Error("toBlob returned null"));
          },
          "image/jpeg",
          quality,
        );
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    };
    img.onerror = () => {
      reject(new Error(`Failed to load image: ${file.name}`));
    };
    img.src = src;
  });
}

export async function uploadImage(file: File, options?: { preserveLossless?: boolean }) {
  let blob: Blob = file;
  if (!options?.preserveLossless) {
    const src = URL.createObjectURL(file);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      blob = await Promise.race([
        compressToBlob(file, src),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Compression timeout")), 10000);
        }),
      ]);
    } catch {
      blob = file;
    } finally {
      clearTimeout(timer);
      URL.revokeObjectURL(src);
    }
  }
  const contentType = blob.type || "image/jpeg";
  const subtype = /^image\/(?:x-)?([a-z0-9]+)(?:\+xml)?(?:;|$)/i
    .exec(contentType)?.[1]
    ?.toLowerCase();
  const transportName = `image.${subtype === "jpeg" ? "jpg" : (subtype ?? "bin")}`;
  const res = await fetch("upload", {
    method: "POST",
    headers: { "Content-Type": contentType, "X-Filename": transportName },
    credentials: "include",
    body: blob,
  });
  if (!res.ok) throw new Error(`Upload failed: ${res.status}`);

  const { url } = (await res.json()) as { url: string };
  return { name: file.name, url };
}
