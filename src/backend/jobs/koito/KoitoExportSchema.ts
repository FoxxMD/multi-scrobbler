import * as z from "zod";

const AliasSchema = z.object({
    id: z.number(),
    alias: z.string(),
    source: z.string(),
    is_primary: z.boolean()
});

const MbidSchema = z.string().nullish();

export const KoitoExportArtistSchema = z.object({
    image_url: z.string().nullish(),
    mbid: MbidSchema,
    is_primary: z.boolean().optional(),
    aliases: z.array(AliasSchema).min(1)
});

export const KoitoExportAlbumSchema = z.object({
    image_url: z.string().nullish(),
    mbid: MbidSchema,
    aliases: z.array(AliasSchema).min(1),
    various_artists: z.boolean().optional()
});

export const KoitoExportTrackSchema = z.object({
    mbid: MbidSchema,
    duration: z.number().nullish(),
    aliases: z.array(AliasSchema).min(1)
});

export const KoitoExportListenSchema = z.object({
    listened_at: z.iso.datetime(),
    client: z.string().nullish(),
    track: KoitoExportTrackSchema,
    album: KoitoExportAlbumSchema.nullish(),
    artists: z.array(KoitoExportArtistSchema)
});

export const KoitoExportFileSchema = z.object({
    version: z.string(),
    exported_at: z.iso.datetime(),
    user: z.string(),
    listens: z.array(KoitoExportListenSchema)
});

export type KoitoExportAlias = z.infer<typeof AliasSchema>;
export type KoitoExportListen = z.infer<typeof KoitoExportListenSchema>;
export type KoitoExportFile = z.infer<typeof KoitoExportFileSchema>;
