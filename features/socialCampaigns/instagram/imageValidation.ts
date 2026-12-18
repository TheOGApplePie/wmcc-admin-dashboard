import sharp from "sharp";
import { assertImageRatio, imageRatio, type InstagramImageRatio } from "../lib/imageDimensions";
import { createServiceClient } from "@/utils/supabase/serviceRole";

export class InstagramImageValidationError extends Error {}

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 40_000_000;

async function readJpegDimensions(bytes: Buffer) {
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES)
    throw new InstagramImageValidationError(
      "Instagram images must be non-empty JPEG files up to 8 MB.",
    );
  let metadata;
  try {
    metadata = await sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
  } catch {
    throw new InstagramImageValidationError(
      "Unable to read this Instagram image. Choose a valid JPG/JPEG file.",
    );
  }
  if (metadata.format !== "jpeg")
    throw new InstagramImageValidationError(
      "Instagram images must be JPG/JPEG files. PNG and other image formats are not supported.",
    );
  // Account for EXIF rotation: validate the displayed dimensions, not just encoded axes.
  const rotated =
    metadata.orientation !== undefined && metadata.orientation >= 5;
  const width = rotated ? metadata.height : metadata.width;
  const height = rotated ? metadata.width : metadata.height;
  if (!width || !height)
    throw new InstagramImageValidationError(
      "Unable to determine Instagram image dimensions.",
    );
  return { width, height };
}

export async function validateInstagramImageBuffer(bytes: Buffer, ratio: InstagramImageRatio) {
  const { width, height } = await readJpegDimensions(bytes);
  try {
    assertImageRatio(width, height, ratio);
  } catch (error) {
    throw new InstagramImageValidationError((error as Error).message);
  }
}

/** Inspect the header of a trusted public Storage URL, stopping once dimensions are available. */
export async function readStorageImageRatio(url: string, signal: AbortSignal) {
  const response = await fetch(url, { redirect: "error", signal, cache: "no-store" });
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Unable to check image dimensions in Storage.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let probeAt = 32 * 1024;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) {
        size += value.byteLength;
        if (size > MAX_IMAGE_BYTES) return null;
        chunks.push(value);
      }
      if (!done && size < probeAt) continue;
      try {
        const { width, height } = await readJpegDimensions(Buffer.concat(chunks, size));
        return imageRatio(width, height);
      } catch {
        if (done) return null;
        probeAt = Math.max(probeAt * 4, size + 1);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function readInstagramImage(value: string) {
  const url = new URL(value);
  const origin = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).origin;
  const prefix = "/storage/v1/object/public/event-posters/";
  if (
    url.origin !== origin ||
    !url.pathname.startsWith(prefix) ||
    url.username ||
    url.password
  ) {
    throw new InstagramImageValidationError(
      "Choose an Instagram JPEG from this project's event-posters bucket.",
    );
  }
  const objectPath = decodeURIComponent(url.pathname.slice(prefix.length));
  if (
    !objectPath ||
    objectPath.includes("\\") ||
    objectPath.split("/").some(segment => !segment || segment === "." || segment === "..")
  )
    throw new InstagramImageValidationError("Choose a valid image path in event-posters.");
  const storage = createServiceClient().storage.from("event-posters");
  const { data, error } = await storage.download(objectPath);
  if (error || !data)
    throw new Error("Unable to verify the Instagram image in Storage.");
  if (data.size > MAX_IMAGE_BYTES)
    throw new InstagramImageValidationError(
      "Instagram images must be 8 MB or smaller.",
    );
  return Buffer.from(await data.arrayBuffer());
}

export async function assertInstagramImageUrl(
  value: string,
  channel: "instagram_feed" | "instagram_story",
) {
  const ratio = channel === "instagram_story" ? "9:16" : "4:5";
  await validateInstagramImageBuffer(await readInstagramImage(value), ratio);
}

export async function createInstagramStoryImage(bytes: Buffer) {
  await validateInstagramImageBuffer(bytes, "4:5");
  return sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS })
    .autoOrient()
    .resize(1080, 1920, { fit: "contain", position: "centre", background: "#000000" })
    .jpeg({ quality: 92, chromaSubsampling: "4:4:4" })
    .toBuffer();
}
