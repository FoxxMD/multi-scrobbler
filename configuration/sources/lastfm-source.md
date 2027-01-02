---
title: Last.fm
description: Last.fm (Source)
---

This Source **monitors your Last.fm scrobble history** and re-scrobbles new activity to configured [Clients.](/configuration/clients)

:::tip\[Other Uses]

* To **scrobble to** Last.fm/Libre.fm, create a [Last.fm (Client)](/configuration/clients/lastfm)
* To accept scrobbles from outside applications as if multi-scrobbler was Last.fm, create a [Last.fm (Endpoint)](/configuration/sources/lastfm-endpoint)

:::

> **WARNING:**
>
> [Starting **December 1st 2026**](https://support.last.fm/t/api-update-pro-will-not-be-required-to-use-scrobbling-methods/121188) Last.fm will restrict **API Keys for free (non-Pro, paid) Last.fm Accounts.**
>
> This applies to all new **and existing** keys. This means that your existing Last.fm Source with Multi-Scrobbler will stop working on this day unless you have a Pro (paid) account.
>
> Multi-Scrobbler detects a free API key automatically.
>
> **With a free key, the Source fails authentication with an error that says a Pro API key is required.** This is because to get your scrobbles this Source requires the **non-free** Last.fm API [`user.getRecentTracks`](https://www.last.fm/api/show/user.getRecentTracks).
>
> Use an [**Import Job**](/transfer/overview) to copy your Last.fm history via API into multi-scrobbler **before** Dec 1st, or from an export file afterwards. Supported third-party tools:
>
> * backup your Last.fm history using one of these tools
>   * https://lastfm.ghan.nl/export/ (recommended, use JSON export with CSV as backup)
>   * https://benjaminbenben.com/lastfm-to-csv/ (backup if the above does not work)
> * or create a [listenbrainz](https://listenbrainz.org) account and use their automated import in settings -> imports listens

To configure this Source use the same registration instructions and configuration data shown in [Last.fm (Client)](/configuration/clients/lastfm) with the difference being `"configureAs": "source"` defined in the File/AIO configuration below.

## Configuration