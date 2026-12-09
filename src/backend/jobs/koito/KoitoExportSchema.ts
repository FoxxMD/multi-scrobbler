import * as z from "zod";

const AliasSchema = z.object({
    alias: z.string(),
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
    listened_at: z.iso.datetime({offset: true}),
    client: z.string().nullish(),
    track: KoitoExportTrackSchema,
    album: KoitoExportAlbumSchema.nullish(),
    artists: z.array(KoitoExportArtistSchema)
});

export type KoitoExportAlias = z.infer<typeof AliasSchema>;
export type KoitoExportListen = z.infer<typeof KoitoExportListenSchema>;
