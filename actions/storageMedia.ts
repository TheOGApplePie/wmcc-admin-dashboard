"use server";

import { createHash } from "node:crypto";
import { z } from "zod";
import { createSafeActionClient } from "next-safe-action";
import { requirePermission } from "@/utils/permissions";
import { createServiceClient } from "@/utils/supabase/serviceRole";
import { ok, fail } from "@/utils/actionResponse";
import { createInstagramStoryImage, readInstagramImage, readStorageImageRatio } from "@/features/socialCampaigns/instagram/imageValidation";

const ListStorageZod = z.object({
  context: z.enum(["social", "announcements", "events"]),
  bucket: z.enum(["event-posters", "videos"]),
  prefix: z
    .string()
    .max(500)
    .regex(
      /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\\]*$/,
      "Invalid storage folder.",
    )
    .default(""),
  search: z.string().trim().max(200).default(""),
  mediaKind: z
    .enum(["image", "instagram_image", "video", "image_or_video"])
    .default("image_or_video"),
  offset: z.number().int().min(0).max(10_000).default(0),
});

const actionClient = createSafeActionClient();

export const listStorageMedia = actionClient
  .inputSchema(ListStorageZod.extend({ aspectRatio: z.enum(["4:5", "9:16"]).optional() }))
  .action(async ({ parsedInput }) => {
    try {
      await requirePermission(parsedInput.context, "edit");
      const storage = createServiceClient().storage.from(parsedInput.bucket);
      const { data, error } = await storage
        .list(parsedInput.prefix, {
          limit: 60,
          offset: parsedInput.offset,
          search: parsedInput.search,
          sortBy: { column: "name", order: "asc" },
        });
      if (error) throw new Error(error.message);

      const entries = (data ?? []).map((entry) => {
        const path = parsedInput.prefix
          ? `${parsedInput.prefix}/${entry.name}`
          : entry.name;
        const isFolder = entry.id === null;
        return {
          name: entry.name,
          path,
          isFolder,
          mimeType: isFolder ? null : String(entry.metadata?.mimetype ?? "").toLowerCase(),
          size: isFolder ? null : Number(entry.metadata?.size ?? 0),
          url: isFolder
            ? null
            : storage.getPublicUrl(path).data.publicUrl,
        };
      });
      const visible = entries.filter((entry) => {
        if (entry.isFolder) return true;
        const extension = entry.name.split(".").pop()?.toLowerCase();
        const mime =
          entry.mimeType ||
          (
            {
              jpg: "image/jpeg",
              jpeg: "image/jpeg",
              mp4: "video/mp4",
            } as Record<string, string>
          )[extension ?? ""];
        if (parsedInput.mediaKind === "instagram_image")
          return mime === "image/jpeg";
        if (parsedInput.mediaKind === "image")
          return mime === "image/jpeg" || mime === "image/jpg";
        if (parsedInput.mediaKind === "video") return mime === "video/mp4";
        return ["image/jpeg", "image/jpg", "video/mp4"].includes(mime ?? "");
      });
      const { aspectRatio } = parsedInput;
      if (!aspectRatio) return ok({ entries: visible, hasMore: entries.length === 60 });

      const signal = AbortSignal.timeout(12_000);
      const matching: typeof visible = [];
      for (let offset = 0; offset < visible.length; offset += 8) {
        const batch = await Promise.all(visible.slice(offset, offset + 8).map(async (entry) => {
          if (entry.isFolder) return entry;
          const isJpeg = entry.mimeType
            ? ["image/jpeg", "image/jpg"].includes(entry.mimeType)
            : /\.jpe?g$/i.test(entry.name);
          if (parsedInput.bucket !== "event-posters" || !entry.url || !isJpeg)
            return null;
          return await readStorageImageRatio(entry.url, signal) === aspectRatio ? entry : null;
        }));
        matching.push(...batch.filter((entry) => entry !== null));
      }
      return ok({ entries: matching, hasMore: entries.length === 60 });
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : String(error),
        "Failed to browse media.",
      );
    }
  });

const UploadStorageZod = ListStorageZod.omit({ offset: true })
  .extend({
    name: z.string().min(1).max(255),
    contentType: z.enum(["image/jpeg", "image/jpg", "video/mp4"]),
    size: z.number().int().positive(),
    mediaKind: z.enum(["image", "instagram_image", "video", "image_or_video"]),
  })
  .superRefine((input, ctx) => {
    const video = input.contentType.startsWith("video/");
    if (video !== (input.bucket === "videos")) {
      ctx.addIssue({
        code: "custom",
        message: "Choose the matching image or video bucket.",
        path: ["bucket"],
      });
    }
    if (
      input.mediaKind === "instagram_image" &&
      !["image/jpeg", "image/jpg"].includes(input.contentType)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Instagram images must be JPEG files.",
        path: ["contentType"],
      });
    }
    if (
      (input.mediaKind === "image" && video) ||
      (input.mediaKind === "video" && !video)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "This file does not match the required media type.",
        path: ["contentType"],
      });
    }
    const limit = video ? 50 : 5;
    if (input.size > limit * 1024 * 1024) {
      ctx.addIssue({
        code: "custom",
        message: `File must be ${limit} MB or smaller.`,
        path: ["size"],
      });
    }
  });

export const prepareStorageUpload = actionClient
  .inputSchema(UploadStorageZod)
  .action(async ({ parsedInput }) => {
    try {
      await requirePermission(parsedInput.context, "edit");
      const extensions = {
        "image/jpeg": "jpg",
        "image/jpg": "jpg",
        "video/mp4": "mp4",
      };
      const base =
        parsedInput.name
          .replace(/\.[^.]+$/, "")
          .replaceAll(/[^a-zA-Z0-9_-]/g, "_")
          .slice(0, 80) || "media";
      const name = `${base}-${crypto.randomUUID()}.${extensions[parsedInput.contentType]}`;
      const path = [parsedInput.prefix, name].filter(Boolean).join("/");
      const storage = createServiceClient().storage.from(parsedInput.bucket);
      const { data, error } = await storage.createSignedUploadUrl(path, {
        upsert: false,
      });
      if (error) throw new Error(error.message);
      return ok({
        path,
        token: data.token,
        url: storage.getPublicUrl(path).data.publicUrl,
      });
    } catch (error) {
      return fail(
        error instanceof Error ? error.message : "Unable to prepare upload.",
      );
    }
  });

export const prepareInstagramStory = actionClient
  .inputSchema(z.object({ sourceUrl: z.url().max(2048) }))
  .action(async ({ parsedInput: { sourceUrl } }) => {
    try {
      await requirePermission("social", "edit");
      const story = await createInstagramStoryImage(await readInstagramImage(sourceUrl));
      const digest = createHash("sha256").update(story).digest("hex");
      const path = `public/instagram-stories/story-${digest}.jpg`;
      const storage = createServiceClient().storage.from("event-posters");
      const { error } = await storage.upload(path, story, {
        contentType: "image/jpeg",
        upsert: false,
      });
      if (error && error.status !== 409 && error.statusCode !== "409" && error.statusCode !== "Duplicate")
        throw new Error(error.message);
      return ok({ url: storage.getPublicUrl(path).data.publicUrl });
    } catch (error) {
      return fail(error instanceof Error ? error.message : "Unable to create the Story image.");
    }
  });
