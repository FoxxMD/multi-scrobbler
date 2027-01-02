---
title: Overview
---

[![Latest Release](https://img.shields.io/github/v/release/foxxmd/multi-scrobbler)](/updating/changelog/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://github.com/FoxxMD/multi-scrobbler/blob/master/LICENSE)
![Docker Pulls](https://img.shields.io/docker/pulls/foxxmd/multi-scrobbler)

A dockerized app that monitors your music listening activity from *everywhere* and scrobbles it *anywhere*.

<h4 style={{fontWeight: 500}}>Monitor activity from many [**Sources**](/configuration/sources)</h4>

<h4 style={{fontWeight: 500}}>Scrobble to many [**Clients**](/configuration/clients)</h4>

Plus...

* More integrations with [community applications](https://github.com/FoxxMD/multi-scrobbler/discussions/878)
* Enhance/correct scrobble data with [search patterns](/configuration/transforms), [built-in corrections](/configuration/transforms), and the [Musicbrainz](/configuration/transforms/musicbrainz), [Spotify](/configuration/transforms/spotify), or [Rocksky](/configuration/transforms/rocksky) catalogs
* Monitor status of Sources and Clients using [webhooks (Gotify, Ntfy, Apprise)](/configuration#webhook-configurations) or [healthcheck endpoint](/configuration#health-endpoint)
* Supports [Now Playing](/configuration/clients#now-playing) for scrobble Clients
* Supports configuring for single or multiple users (scrobbling for your friends and family!)
* Mobile-friendly web interface for stats, control, scrobble audit trail, and logs
* [Secure instance with authentication](/security/overview) and display a Public Dashboard and iframe with your stats and latest activity
* Graceful network and client failure handling (queued scrobbles that auto-retry)
* Smart handling of credentials (persistent, authorization through app)
* Easy configuration through [ENVs or JSON](/configuration#configuration-types)
* Install using [Docker images for x86/ARM](/installation#docker) or [locally with NodeJS](/installation#nodejs)

[**Quick Start Guide**](/quickstart)

**Why should I use this over a browser extension and/or mobile app scrobbler?**

* **Platform independent** -- Because multi-scrobbler communicates directly with service APIs it will scrobble everything you play regardless of where you play it. No more need for apps on every platform you use!
* **Open-source** -- Get peace of mind knowing exactly how your personal data is being handled.
* **Track your activity regardless of where you listen** -- Scrobble from many Sources to one Client with ease and without duplicating tracks.
* **Manage scrobbling for others** -- Scrobble for your friends and family without any setup on their part. Easily silo sources to specific clients to keep plays separate.
* **Standardize your data** -- Match your scrobbles with the [Musicbrainz](/configuration/transforms/musicbrainz) database to ensure scrobbled data is as correct and rich as possible.

**But I already scrobble my music to Last.fm/ListenBrainz, is multi-scrobbler for me?**

Yes! You can use [Last.fm as a **Source**](/configuration/sources/lastfm-source) or [Listenbrainz as a **Source**](configuration/sources/listenbrainz-source) to forward scrobbles from your profile to any other Client! That way you can keep your current scrobble setup as-is but still get the benefit of capturing your data to a self-hosted location.

Use the **Last.fm** tab in the [Quickstart Sources](/quickstart/#setup-sources) to get started.

## How Does multi-scrobbler (MS) Work?

You set up [configurations](/configuration) for one or more [**Sources**](/configuration/sources) and one or more [**Clients**](/configuration/clients). MS monitors all of your configured **Sources**. When new tracks are played by a Source MS grabs that information and then sends it (scrobbles it) to all **Clients** that Source is configured to forward to.

<details>
  <summary>Diagram</summary>

  <img class="image-center" src={withBase("img/diagrams/ms-visual.png")} />
</details>

### Source

A [**Source**](/configuration/sources) is a data source that contains information about music you are playing or have listened to, such as: a desktop player, web music player, or cloud music service. Examples are **Spotify, Jellyfin, Plex, Youtube Music, Navidrome**, etc...

Source configurations consist of:

* A friendly name.
* Any data needed to communicate or authenticate with the Source.
* An optional list of Client names that the Source should scrobble to. If omitted the Source also scrobbles to all configured Clients.

### Client

A [**Client**](/configuration/clients) is an application that stores the historical information about what music you have played (scrobbles). Examples are **Koito, Last.fm, Listenbrainz**...

Client configurations consist of:

* A friendly name.
* Any data needed to communicate or authenticate with the Client.

## Quick Start

[See the **Quick Start Guide**](/quickstart)

## Installation

[See the **Installation** documentation](/installation)

## Configuration

[See the **Configuration** documentation](/configuration)

## Usage

A status page with statistics, recent logs, and some runtime configuration options can be found at

```text placeholder="http://YOUR_MS_DOMAIN:9078"
http://YOUR_MS_DOMAIN:9078
```

Output is also provided to stdout/stderr as well as file if specified in configuration.

On first startup you may need to authorize Spotify and/or Last.fm by visiting the callback URL (which can also be accessed from the status page). Visit the status page above to find the applicable link to trigger this.

## Help/FAQ

Having issues with connections or configuration? Check the [FAQ](/FAQ) before creating an issue!

## Development

[Detailed architecture and development guides for Sources/Clients](/development/dev-common)

## License

MIT