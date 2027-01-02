---
title: Rocksky
---

:::tip\[Other Uses]

To monitor and re-scrobble activity **from** Rocksky create a [Rocksky (Source)](/configuration/sources/rocksky-source)

:::

[**Rocksky**](https://rocksky.app/) is music tracking and discovery platform built on the AT Protocol and your your [**Atmosphere Account**](https://atmosphereaccount.com/).

<details>
  <summary>How does that work?</summary>
</details>

> **IMPORTANT: Your Data Is Public**
>
> Atproto PDS access is **public**, meaning your scrobbles are also public (read-only). This isn't any different than using Last.fm or Listenbrainz, in terms of privacy.

## Scrobble Data Standards

> **IMPORTANT:**
>
> Rocksky's design goal is to store scrobbles with **metdata-complete, 3rd party verifiable track information** so that it can be a metadata-rich discovery platform.
>
> **It is not intended to be an exhaustive source-of-truth or backup for all your data.**
>
> If you need a client that will accept your data, regardless of its completeness, consistency, or quality, you should consider scrobbling to an *additional* [Scrobble Client](/configuration/clients) like Koito, Maloja, or Listenbrainz.

## Setup

You will need an [**Atmosphere Account**](https://atmosphereaccount.com/) (like [Bluesky](https://bsky.app)) to use Rocksky.

Navigate to [rocksky.app](https://rocksky.app/) and sign up/logn using your Atmosphere Account.

Then, use one of the following approaches to configure communication with Rocksky and determine how scrobbling will occur.

**PDS (Recommended):**

The **PDS** approach enables Multi-Scrobbler to directly scrobble to your account's repository.

This is the recommended approach because MS can verify the [scrobble data quality](#scrobble-data-standards) before it is scrobbled, giving you the ability to get feedback on missing data and the chance to correct or retry the scrobble manually.

<h2>Setup</h2>

Navigate to the Account settings for your Atmosphere account on your respective PDS and create a new **App Password**.

If you don't know what a PDS is or how to find this just use Bluesky:

* Sign in to [Bluesky](https://bsky.app)  with your Atmosphere account
* Navigate to https://bsky.app/settings/app-passwords
  * Settings -> Privacy and Security -> App passwords
* Create a new **App Password** and save it somewhere, it will not be shown again

Use this App Password with ENV as `ROCKSKY_APP_PW` or as `appPassword` in File/AIO configuration.

> **NOTE: Scrobble Data Validation and Automatically Fixing It**
>
> When using the **PDS approach** Multi-scrobbler will validate that your scrobble data meets Rocksky's [scrobble data quality](#scrobble-data-standards) before it is sent:
>
> * if your data is missing `track`, `artist`, or `album` the scrobble will **always** fail
> * if your data does not have at least one of: `ISRC`, `Recording MBID`, or `Spotify Id` then it will fail on automatic scrobble
>   * You can **force** the scrobble if you are sure the data is correct by retrying the scrobble from MS's web UI
>
> There are some scenarios where you might not need to worry about this at all:
>
> * Your [Sources](/configuration/sources) already have high quality data: like Spotify, Listenbrainz, Plex/Jellyfin with metadata agents, Navidrome with Picard-matched files, etc...
> * You have a [Musicbrainz Stage](/configuration/transforms/musicbrainz) enriching Play data before it gets to the Rocksky Client.
>
> Otherwise, you should consider configuring the [Rocksky **Transformer Stage**](/configuration/transforms/rocksky) to fix/enrich your scrobble data automatically. This stage uses Rocksky's own metadata API to match your data and correct it so that it is high enough quality to submit to Rocksky.
>
> The default configuration for Rocksky Transformer Stage only makes calls to Rocksky when essential data is missing and only modifies your data when it has high confidence. You can safely apply this Stage without worrying about it majorly affecting what is actually scrobbled.
>
> <details>
>   <summary>Working Examples</summary>
>
>   **ENV:**
>
>   ```yaml
>   services:
>     multi-scrobbler:
>       image: foxxmd/multi-scrobbler
>       environment:
>         # [!code highlight:3]
>          # searches with the searchOrder
>          # isrc => basic
>         - RS_PRESETS=default
>          # ... your source ENVs go here
>          #
>         - ROCKSKY_ID=Rocky
>         - ROCKSKY_HANDLE=alice.bsky.social
>         - ROCKSKY_APP_PW=1234567
>         # [!code highlight:2]
>          # applies Rocksky Stage to preTransform of Rocksky Client
>         - ROCKSKY_TRANSFORMS=rocksky
>
>
>       volumes:
>         - "./config:/config"
>       ports:
>         - "9078:9078"
>       restart: unless-stopped
>   ```
>
>   **File:**
>
>   ```json5 title="rocksky.json" brackets
>   [
>     { 
>       // [!link /Rocksky/ /configuration/clients/rocksky]
>       // [!link /File Config/ /configuration?configType=file#configuration-types]
>       // ...your Rocksky File Config
>       "name": "Rocky",
>       "configureAs": "client",
>       "data": { /* ... */},
>       // [!code focus:10]
>       "options": {
>         "playTransform": {
>           "preCompare": [
>             {
>               "type": "rocksky",
>               "name": "MSDefault"
>             }
>           ]
>         }
>       }
>     }
>   ]
>   ```
>
>   **AIO:**
>
>   ```json5 title="config.json" brackets
>   {
>       "sources": [/* ... */],
>       "clients": [
>           { 
>               "name": "Rocky",
>               "type": "rocksky",
>               "configureAs": "client",
>               "data": { /* ... */},
>               "options": {
>               "playTransform": {
>                   "preCompare": [
>                     {
>                         "type": "rocksky",
>                         "name": "MSDefault"
>                     }
>                   ]
>                 }
>               }
>           }
>       ]
>   }
>   ```
> </details>

**Server (Deprecated):**

The **Server** approach has Multi-Scrobbler scrobble to Rocksky's server at `api.rocksky.app`. This is an **asynchronous** process and validation of your data occurs *after* scrobbling has occurred.

This means that MS recieves an "OK" response from Rocksky, but if Rocksky can't [validate the quality of your scrobble data](#scrobble-data-standards) it will delete the scrobble attempt and never add it your account's repository.

> **WARNING:**
>
> This approach is **deprecated** and will be removed in a future version of Multi-Scrobbler. You should switch to the **PDS** approach as soon as possible.

<h2>Setup</h2>

Navigate to the [Access Tokens](https://rocksky.app/access-tokens) in the Rocksky settings dropdown, and create a new **token**.

Use this token for the env `ROCKSKY_TOKEN` or `token` field in File/AIO configuration.

## More Details

> **TIP: Determining Your Atmosphere Handle/Identifier**

> **NOTE: Rate Limit Reserve**

## Configuration