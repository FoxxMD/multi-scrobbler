---
title: Lastfm (Endpoint)
---

This Source enables multi-scrobbler to accept scrobbles from outside applications as if it was a Last.fm server.

:::tip\[Other Uses]

* To **scrobble to** Last.fm, create a [Last.fm (Client)](/configuration/clients/lastfm)
* To monitor and re-scrobble activity from your Last.fm account, create a [Last.fm (Source)](/configuration/sources/lastfm-source)

:::

> **TIP: Recommended Alternative**
>
> This Source has the same data limitations as the [Last.fm (Source)](/configuration/sources/lastfm-source) and [Last.fm (Client)](/configuration/clients/lastfm) have: Last.fm does not support separating artists/album artists fields which means any multi-artist tracks will have all artists combined into one string. This makes scrobbling to other services, and using metadata corrections like [Musicbrainz](/configuration/transforms/musicbrainz), more difficult.
>
> If your application has the option to scrobble using Listenbrainz then use the [Listenbrainz (Endpoint)](/configuration/sources/listenbrainz-endpoint) Source instead.

## Setup

:::tip\[Scenario Picker]

Use **one** of the scenarios below based on how on your service(s) (things "scrobbling" to Multi-Scrobbler using this Source) will need to interact with MS.

**One Service:**

> You have **one** service, like Panoscrobbler, that will scrobble to Multi-Scrobbler.

Configure **one** Last.fm Endpoint Source. Use the [standard base URL](#standard-base-url) to configure your service and [apikey/user](#authentication), if necessary. Use the same apikey/user in MS as you do in your service.

**Many Services, Same User:**

> You may have **more than one** service that will scrobble to Multi-Scrobbler, like ArchiveTune and Panoscrobbler.
>
> All of these services will scrobble for the same user (you) and all of the scrobbles should go to the same [Clients](/configuration/clients).

Configure **one** Lastfm Endpoint Source. Use the [standard base URL](#standard-base-url) to configure your service and configure [apikey/user](#authentication) in MS, if necessary. Use the same apikey/user for all your services as you configure in MS.

**Many Services, Many Users, Can use LFM Account:**

> You have **more than one** service that will scrobble to Multi-Scrobbler, like ArchiveTune and Panoscrobbler.
>
> Some of these services should scrobble for different users, scrobble to different [Clients](/configuration/clients), or generally be treated differently (such as for transforms).
>
> **All** of these services can accept a [**apikey/user**](#authentication) to authenticate a Last.fm user/account.

Configure one Last.fm Endpoint Sources **per service that should be treated differently**. That is, if multiple services are all "the same user" then you only need one Source for that entire group of services.

For each Lastfm Endpoint Source, configure a different [apikey/user](#authentication). Use that same apikey/user when configuring Last.fm for the associated service.

All Last.fm Endpoint Sources should use the same [standard base URL](#standard-base-url).

**Many Services, Many Users, Cannot use LFM Account:**

> You have **more than one** service that will scrobble to Multi-Scrobbler, like ArchiveTune and Panoscrobbler.
>
> Some of these services should scrobble for different users, scrobble to different [Clients](/configuration/clients), or generally be treated differently (such as for transforms).
>
> All, or some, of these services **cannot** accept an [apikey/user](#authentication) to authenticate a Last.fm user/account.

**This is not a common scenario** but if it fits your usecase then use these guidelines to differentiate your services:

Configure one Last.fm Endpoint Sources **per service that should be treated differently**. That is, if multiple services are all "the same user" then you only need one Source for that entire group of services.

* For any groups of services that **can use [apikey/user](#authentication)**, use the instructions for [Many Services, Many Users, Can use LFM Account](./?scenario=multiple-tokens#setup)
* For any groups of services that **cannot accept** an apikey/user...
  * You can still configure a Source **without an [apikey/user](#authentication)**. Any services not using an account will use this "default" Source.
  * If multiple groups cannot use an apikey/user, or the groups cannot use the [standard base URL](#standard-base-url), then use different [base url **Slugs**](#multiple-sources).

**Service cannot use standard URL:**

> You have **one** service, like PanoScrobbler, that will scrobble to Multi-Scrobbler.
>
> You have already tried the [**One Service**](./?scenario=single#setup) scenario with the [standard base URL](#standard-base-url) but it is not working.

**This is not a common scenario.** Check the [**Troubleshooting URL**](#troubleshooting-url) section before trying this.

At this point, you can try to use a different [base url **Slug**](#multiple-sources). Your service must be able to set a "fully custom" URL for Last.fm IE it must allow you to set more than just a domain/host.

:::

### Standard Base URL

When setting up your Last.fm client to communicate with Multi-Scrobbler replace the Last.fm domain with your Multi-Scrobbler domain:

https://**last.fm** => `http://YOUR_MS_DOMAIN:9078`

MS accepts Last.fm API calls with the same **url base** and structure as the [last.fm api](https://www.last.fm/api/intro), IE <code>`http://YOUR_MS_DOMAIN:9078`/2.0/</code>

See: API Documentation for [**Lastfm Ingress (Standard)**](/api/accept-a-last-fm-scrobble-standard/)

### Authentication

If you are only setting up **one** Lastfm Endpoint Source then you do not need to configure any explicit username/apiKey/password for MS. If your Last.fm Client requires these credentials use any fake values you want.

> **IMPORTANT: Supported Auth Types**
>
> Currently, Multi-Scrobbler only supports the [**Mobile Application**](https://www.last.fm/api/mobileauth) auth flow. If your client requires one of the other authentication flows please [open an issue](https://github.com/FoxxMD/multi-scrobbler/issues/new?template=02-feature-request.yml).
>
> **Note:** Your client does not **need** to implement any auth in order to use a Lastfm Endpoint Source. You can directly make [`track.scrobble`](https://www.last.fm/api/show/track.scrobble) or [`track.updateNowPlaying`](https://www.last.fm/api/show/track.updateNowPlaying) api calls to <code>`http://YOUR_MS_DOMAIN:9078`/2.0/</code> with any fake auth data you want.

### Multiple Sources

If you need configure **more than one** Lastfm Endpoint Source then you should configure username/apiKey for MS, per Source. This enables MS to differentiate scrobbles for each Source.

Use the same **username** and/or **API Key** you configure with MS when setting up your Last.fm Client. These values can be anything you want, as long as they match between MS and your client. Password can be anything and is not checked.

However, if you cannot configure username/apiKeys for your scenario you may also use a URL **Slug** to tell MS which Source belongs to a specific user. **This is not a common scenario** and should only be used if username/apiKey configuration is not sufficient or not possible.

> **TIP: Different URL Base (Slug)**
>
> If you cannot use different username/apiKey per Source (or Last.fm Client) you can still differentiate Sources by using a different **url base (slug)** for Last.fm communication.
>
> Setting a **slug** in config will change the **url base** for MS like this:
>
> ```
> slug: "mySlug"
> ```
>
> ```text placeholder="http://YOUR_MS_DOMAIN:9078"
> http://YOUR_MS_DOMAIN:9078/api/lastfm/mySlug
> ```
>
> The above url base is equivalent to making calls to <code>`http://YOUR_MS_DOMAIN:9078`/2.0/</code>
>
> See: API Documentation for [**Lastfm Ingress (Slug)**](/api/accept-a-last-fm-scrobble-slug/)

## Troubleshooting URL

If you think your service should be able to use the [standard base URL](#standard-base-url) but it is not working follow these steps before trying the [the base URL Slug](#multiple-sources).

#### Verify URL Format

Some service may require `http/https` in the URL format (`http://YOUR_MS_DOMAIN:9078`) while others may not. Check the docs for your service to see if they specify this or have an example. Try both versions, if possible, to see if one works.

> **NOTE: Some Services Require HTTPS**
>
> Some services that can scrobble to a custom Last.fm URL may require the URL to have a real domain (`example.com`) and/or use SSL (`https://`). In this case you should setup multi-scrobbler behind a reverse proxy to support this functionality.

#### Is MS is Reachable?

Verify that MS can be accessed by your service, or from the same host as the service is running. See the [**FAQ**](/FAQ/#ingress-connection) for guidance on troubleshooting ingress connection issues.

#### Service Logging

If you service has accessible logging, check to see if it outputs the URL it is trying to reach when authenticating the Last.fm apiKey/user, or trying to make a scrobble request.

If you decide to report this issue, please include this logging in your issue.

### Inferred Progress

By default this Source scrobbles every scrobble it receives and only uses "now playing" events to show what is playing.

With `inferProgress` enabled in `data`, Multi-scrobbler instead assumes each "now playing" or scrobble event starts a playthrough that plays to the end of the track, unless another event replaces it first. It shows the track's estimated position and decides itself when the track is scrobbled, using this Source's [scrobble thresholds](/configuration/sources#scrobble-thresholds). A track replaced before it passes the threshold is not scrobbled.

* `inferProgressOffset` - how far into a track (`0` to `1`) your player sends its scrobble, used when a scrobble does not include when the track started. Default `0.5`
* Pauses are only known if your player sends them, and repeating a track is only counted if your player sends an event for each playthrough

```json title="config.json"
{
  "data": {
    "inferProgress": true,
    "inferProgressOffset": 0.5
  }
}
```

## Configuration

> **TIP: Request Body Size Limit**