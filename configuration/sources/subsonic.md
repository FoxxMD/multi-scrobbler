---
title: Subsonic
---

This Source can be used for any application that implements the [Subsonic API](http://www.subsonic.org/pages/api.jsp) and supports the [`getNowPlaying`](http://www.subsonic.org/pages/api.jsp#getNowPlaying) endpoint (such as [Airsonic](https://airsonic.github.io/) and [Navidrome](https://www.navidrome.org/))

> **WARNING: Known Issues**
>
> * If using [Airsonic Advanced](https://github.com/airsonic-advanced/airsonic-advanced) the password used (under **Credentials**) must be **Decodable**

> **TIP: Recommended Alternative Sources**
>
> If your service supports scrobbling to **Listenbrainz** (such as Navidrome), you may want to use [**Listenbrainz (Endpoint)** Source](/configuration/sources/listenbrainz-endpoint) instead of this one.
>
> Pros of Listenbrainz (Endpoint) Source:
>
> * *May* support better artist/album information (MBIDs, multiple artists if this Subsonic Source does not report them correctly)
> * Offline scrobbling from a third-party client usually triggers the built-in Listenbrainz scrobbling from the server; this Subsonic Source would not catch those
>
> Cons of Listenbrainz (Endpoint) Source:
>
> * No live album art support
> * Now Playing is less granular

Use the optional `usersAllow` property with **File** or **AIO** configuration to restrict scrobbling to a list of defined users.

## Enhanced Playback Reporting

Multi-Scrobbler supports the new [Open Subsonic](https://opensubsonic.netlify.app) extension, [Playback Report](https://opensubsonic.netlify.app/docs/extensions/playbackreport/), that enables millisecond-accurate player position and state reporting.

To use this new data, your Subsonic server must support the extension **and** the active playback Client must report it. The UI for your Subsonic Source and active Player will indicate support using contextual icons.

Usage of Enhanced Playback Reporting is optional: MS will fallback to classic, less accurate Subsonic Now Playing when it is not available.

> **INFO: Stale Players without Playback Reporting**
>
> For Subsonic server/client combinations that do not support [Enhanced Playback Reporting](#enhanced-playback-reporting), multi-scrobbler will cleanup players that report they are playing for much longer period of time than the track's length (when length is reported). This prevents repeated scrobbles from Subsonic-compatible servers that continue returning a track after playback stops.
>
> If the server properly reports no playing song when playback has stopped or this causes issues for your setup, the detection can be disabled by setting `detectStaleNowPlayingFromMinutesAgo` to `false` in File/AIO config.

## Configuration