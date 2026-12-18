export type InstagramImageRatio = "4:5" | "9:16";

export function imageRatio(width: number, height: number): InstagramImageRatio | null {
  if (width <= 0 || height <= 0) return null;
  if (width * 5 === height * 4) return "4:5";
  if (width * 16 === height * 9) return "9:16";
  return null;
}

export function assertImageRatio(
  width: number,
  height: number,
  ratio: InstagramImageRatio,
) {
  if (imageRatio(width, height) !== ratio) {
    throw new Error(
      `Choose a ${ratio} JPEG, such as ${ratio === "4:5" ? "1080 × 1350" : "1080 × 1920"}. This image is ${width} × ${height}.`,
    );
  }
}
export function assertFourByFive(width: number, height: number) {
  assertImageRatio(width, height, "4:5");
}
export async function checkImageFileRatio(
  file: File,
  ratio: InstagramImageRatio = "4:5",
) {
  const bitmap = await createImageBitmap(file);
  try {
    assertImageRatio(bitmap.width, bitmap.height, ratio);
  } finally {
    bitmap.close();
  }
}
export async function checkImageUrlRatio(
  url: string,
  ratio: InstagramImageRatio = "4:5",
) {
  const image = new window.Image();
  image.src = url;
  await image.decode();
  assertImageRatio(image.naturalWidth, image.naturalHeight, ratio);
}
