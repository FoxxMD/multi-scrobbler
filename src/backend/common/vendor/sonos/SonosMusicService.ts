/**
 * Sonos service IDs (the `sid` in a track URI), as reported by ListAvailableServices.
 * Not exhaustive: the catalog varies by region and households can register custom services (sid 240-253, 255),
 * so unknown IDs are resolved from the household's own list, see SonosSource.
 *
 * Spotify is 12 on current systems but 9 in older ones.
 *
 * Sources (not part of the @svrooij/sonos library or Sonos docs):
 * - Most IDs: output of the library's ListAvailableServices on a real household (2019), https://github.com/bertique/SonosNPROneServer/issues/7
 * - Spotify 12, Apple Music 204, TuneIn 254, SoundCloud 160, YouTube Music 284, Calm Radio 144: current sid values listed in https://github.com/scottwaters/Choragus/blob/v3.7/CHANGELOG.md
 * - Amazon Music (201) and Sonos Radio (303): only seen in the Choragus changelog above, less verified than the rest
 * - Names/IDs also checked against ListAvailableServices from a real current household (Dec 2026, 114 services): live names override older ones, services
 *   that have since been retired from the live list are kept in case they still appear on other systems
 * - Custom service sid range 240-253, 255: https://github.com/bertique/SonosNPROneServer/issues/7
 * 
 *  
 *  https://github.com/SoCo/SoCo/wiki/Music-Service-IDs lists "encoded" ids instead of sids. Sonos derives the encoded id from the sid
 *   (sid * 256 + 7, e.g. Spotify 12 * 256 + 7 = 3079, Apple Music 204 * 256 + 7 = 52231) and uses it in places other than track URIs,
 *   like the account descriptor "SA_RINCON3079_X_#Svc3079-0-Token" in DIDL metadata. This file does not use encoded ids, only sids.
 *   To compare against that list (or such a descriptor), convert back with (encoded - 7) / 256.
 *   NOTE: this is a found pattern but not officially documented anywhere...
 * */
export const SONOS_SERVICES: Readonly<Record<number, string>> = {
    2: 'Deezer',
    6: 'iHeartRadio',
    9: 'Spotify',
    12: 'Spotify',
    13: 'Stitcher',
    17: 'LiveOne',
    24: 'DAR.fm Record Radio',
    31: 'Qobuz',
    33: 'Murfie',
    36: 'HEARTS of SPACE',
    37: 'SiriusXM',
    38: '7digital',
    44: 'Hype Machine',
    45: 'DMD2 Music',
    50: 'YouSee Musik',
    144: 'Calm Radio',
    150: 'RUSC',
    151: 'Google Play Music',
    154: 'Radionomy',
    157: 'Bandcamp',
    160: 'SoundCloud',
    162: 'radioPup',
    163: 'Spreaker',
    164: 'Saavn',
    167: 'Gaana',
    169: 'Tribe of Noise',
    171: 'Mood Mix',
    174: 'TIDAL',
    181: 'Mixcloud',
    182: 'FamilyStream',
    184: 'Stingray Music',
    187: 'NhacCuaTui',
    188: 'AccuRadio',
    189: 'SoundMachine',
    191: 'Classical Archives',
    192: 'focus@will',
    193: 'Tunify for Business',
    198: 'Anghami',
    199: 'Qsic',
    201: 'Amazon Music',
    203: 'Napster',
    204: 'Apple Music',
    210: 'Rockbot',
    211: 'The Music Manager',
    212: 'Plex',
    213: 'Custom Channels',
    217: 'FIT Radio Workout Music',
    218: 'Soundsuit.fm',
    219: 'Audiobooks.com',
    220: 'Claro Música',
    221: 'LivePhish+',
    222: 'nugs',
    223: 'RauteMusik.FM',
    224: 'HitsNL',
    226: 'Storytel',
    230: 'NTS Radio',
    231: "Wolfgang's Music",
    233: 'Pocket Casts',
    234: 'deliver.media',
    235: 'Sveriges Radio',
    236: 'Pandora',
    237: 'storePlay',
    239: 'Audible',
    254: 'TuneIn',
    256: 'CBC Radio & Music',
    259: 'Triple M',
    260: 'Minidisco',
    261: 'Hit Network',
    262: 'My Cloud Home',
    264: 'radio.net',
    265: 'PowerApp',
    268: 'myTuner Radio',
    270: 'Relisten',
    271: 'IDAGIO',
    272: 'Worldwide FM',
    273: 'Klassik Radio Plus',
    275: 'Art Radio - RadioArt.com',
    276: 'Jukeboxy Music for Business',
    277: 'NRK Radio',
    279: 'Global Player',
    280: 'Audacy',
    283: 'Calm',
    284: 'YouTube Music',
    285: 'Soundry',
    287: 'toníque',
    294: 'Radio Javan',
    295: 'Soundtrack',
    296: 'Pandora CloudCover',
    299: 'POSmusic',
    300: 'JUKE',
    301: 'Primephonic',
    303: 'Sonos Radio',
    305: 'Libby by OverDrive',
    306: 'Atmosphere by Kollekt.fm',
    307: 'Bookmate',
    308: 'Radio Paradise',
    310: 'iBroadcast',
    312: 'Radioshop',
    314: 'JazzGroove.org',
    315: 'Convoy Network',
    317: 'Yogi Tunes',
    321: '80s80s - REAL 80s Radio',
    322: 'Activaire',
    324: 'Piraten.FM',
    326: 'Schlager Radio',
    327: 'iChill Music Service',
    329: 'Music Your Brand',
    330: 'Community Radio Plus',
    333: 'TuneIn (New)',
    335: 'The Lot Radio',
    336: 'Virgin Radio UK',
    500: 'Sonos Backgrounds',
    511: '90s90s Radio',
    516: 'SomaFM Radio',
    518: 'Familystream',
    585: 'Radio France',
    633: 'Spectre',
    635: 'Harmony',
    666: 'RadioSparx Royalty-Free Music',
    799: 'amidAudio',
    827: 'Radio Energy',
    846: 'Download Player',
    861: 'Astiga',
    894: '80er-Radio harmony',
    895: 'HIT RADIO FFH',
    896: 'planet radio',
    962: 'Radio Paloma',
    1099: 'Melodial - Music For Retail',
    1157: 'HearDis! Instore Radio',
    1412: 'Reservatet.fm',
    1455: 'Tonada',
    1520: 'Neon',
    1607: 'SoundNode Radio Player',
    1639: 'JEMP Radio',
    1677: 'FIVEAA',
    1678: 'Nova',
    1679: 'Smooth',
    1680: 'Star 104.5',
    1728: 'Sevenfy',
    1758: 'Jukeboxy: Music for Business',
    1783: 'Music Source'
};

/** Parses the service id from a Sonos URI like "x-sonos-spotify:spotify:track:xxx?sid=12&flags=0&sn=2" */
export const parseSonosSid = (uri?: string): number | undefined => {
    const match = /[?&]sid=(\d+)/.exec(uri ?? '');
    return match === null ? undefined : Number.parseInt(match[1], 10);
};

/**
 * Returns a music service name for the first URI that contains a `sid`:
 * built-in name, then the household's own service list, then "Sonos service {sid}"
 * */
export const getSonosMusicService = (uris: (string | undefined)[], householdServices?: ReadonlyMap<number, string>): string | undefined => {
    for (const uri of uris) {
        const sid = parseSonosSid(uri);
        if (sid !== undefined) {
            return SONOS_SERVICES[sid] ?? householdServices?.get(sid) ?? `Sonos service ${sid}`;
        }
    }
    return undefined;
};
