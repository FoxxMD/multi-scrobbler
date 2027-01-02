---
title: Listenbrainz (Endpoint)
---

This Source enables multi-scrobbler to accept scrobbles from outside applications **as if it was a Listenbrainz server.**

If your service/player has a "Scrobble to Listenbrainz" feature and there is an option to set the Listenbrainz URL then multi-scrobbler can accept scrobbles from that service/player by imitating a real Listenbrainz server.

:::tip\[Other Uses]

* To **scrobble to** Listenbrainz, create a [Listenbrainz (Client)](/configuration/clients/listenbrainz)
* To monitor and re-scrobble activity from your Listenbrainz account, create a [Listenbrainz (Source)](/configuration/sources/listenbrainz-source)

:::

## Setup

:::tip\[Scenario Picker]

Use **one** of the scenarios below based on how on your service(s) (things "scrobbling" to Multi-Scrobbler using this Source) will need to interact with MS.

**One Service:**

> You have **one** service, like Navidrome, that will scrobble to Multi-Scrobbler.

Configure **one** Listenbrainz Endpoint Source. Use the [standard base URL](#standard-base-url) to configure your service and set a [Token](#token), if necessary. Use the same **Token** in MS as you do in your service.

**Many Services, Same User:**

> You may have **more than one** service that will scrobble to Multi-Scrobbler, like Navidrome and Panoscrobbler.
>
> All of these services will scrobble for the same user (you) and all of the scrobbles should go to the same [Clients](/configuration/clients).

Configure **one** Listenbrainz Endpoint Source. Use the [standard base URL](#standard-base-url) to configure your service and configure a [Token](#token) in MS, if necessary. Use the same token for all your services as you configure in MS.

**Many Services, Many Users, Can use Tokens:**

> You have **more than one** service that will scrobble to Multi-Scrobbler, like Navidrome and Panoscrobbler.
>
> Some of these services should scrobble for different users, scrobble to different [Clients](/configuration/clients), or generally be treated differently (such as for transforms).
>
> **All** of these services can accept a **Token** to authenticate a Listenbrainz user/account.

Configure one Listenbrainz Endpoint Sources **per service that should be treated differently**. That is, if multiple services are all "the same user" then you only need one Source for that entire group of services.

For each Listenbrainz Endpoint Source, configure a different [**Token**](#token). Use that same token when configuring Listenbrainz for the associated service.

All Listenbrainz Endpoint Sources should use the same [standard base URL](#standard-base-url).

**Many Services, Many Users, Cannot use Tokens:**

> You have **more than one** service that will scrobble to Multi-Scrobbler, like Navidrome and Panoscrobbler.
>
> Some of these services should scrobble for different users, scrobble to different [Clients](/configuration/clients), or generally be treated differently (such as for transforms).
>
> All, or some, of these services **cannot** accept a **Token** to authenticate a Listenbrainz user/account.

**This is not a common scenario** but if it fits your usecase then use these guidelines to differentiate your services:

Configure one Listenbrainz Endpoint Sources **per service that should be treated differently**. That is, if multiple services are all "the same user" then you only need one Source for that entire group of services.

* For any groups of services that **can accept** a token, use the instructions for [Many Services, Many Users, Can use Tokens](./?scenario=multiple-tokens#setup)
* For any groups of services that **cannot accept** a token...
  * You can still configure a Source **without a [Token](#token)**. Any services not using a token will use this "default" Source.
  * If multiple groups cannot use a token, or the groups cannot use the [standard base URL](#standard-base-url), then use different [base url **Slugs**](#multiple-sources).

**Service cannot use standard URL:**

> You have **one** service, like Navidrome, that will scrobble to Multi-Scrobbler.
>
> You have already tried the [**One Service**](./?scenario=single#setup) scenario with both [standard base URL](#standard-base-url) and neither is working.

**This is not a common scenario.** Check the [**Troubleshooting URL**](#troubleshooting-url) section before trying this.

At this point, you can try to use a different [base url **Slug**](#multiple-sources). Your service must be able to set a "fully custom" URL for Listenbrainz IE it must allow you to set more than just a domain/host.

:::

### Standard Base URL

In most scenarios you should use one of the following as the **base URL** when configuring your service to scrobble to multi-scrobbler:

* `http://YOUR_MS_DOMAIN:9078`
* `http://YOUR_MS_DOMAIN:9078`

> **TIP: Standard Endpoints**
>
> Multi-scrobbler emulates some [Listenbrainz API](https://listenbrainz.readthedocs.io/en/latest/users/api/index.html) endpoints to ensure client compatibility.
>
> Most importantly, the scrobble endpoint is:
>
> ```text placeholder="http://YOUR_MS_DOMAIN:9078"
> http://YOUR_MS_DOMAIN:9078/1/submit-listens
> ```
>
> All available endpoints are found in the API documentation section [**Listenbrainz Ingress**](/api/accept-a-listenbrainz-scrobble-standard/).

### Token

Most Listenbrainz clients require an Authentication Token to be provided during setup. This value can be anything you want but ensure you use the same value for `token` (ENV `LZE_TOKEN`) in your configuration for this Listenbrainz Endpoint Source.

If your service does not require a token, or does not let you set one, then do not configure it for this Source either.

### Multiple Sources

If you need configure **more than one** Listenbrainz Endpoint Source then MS can differentiate scrobbles based on [Token](#token) so that you can use the [**same, standard base URL**](#standard-base-url) for many users.

However, if you cannot configure multiple tokens for your scenario you may also use a URL **Slug** to tell MS which Source belongs to a specific user. **This is not a common scenario** and should only be used if **Token** configuration is not sufficient or not possible.

> **TIP: Different URL Base (Slug)**
>
> When a **slug** is defined in ENV/File config MS will listen for listenbrainz `submit-listens` requests using the slug as the base route path. Example:
>
> ```
> LZE_SLUG=foobar
> ```
>
> MS will accept requests for `submit-listens` (scrobble submissions and now playing) at
>
> ```text placeholder="http://YOUR_MS_DOMAIN:9078"
> http://YOUR_MS_DOMAIN:9078/api/listenbrainz/foobar
> http://YOUR_MS_DOMAIN:9078/api/listenbrainz/foobar/submit-listens
> ```
>
> [**See API documentation for the slug endpoint for more information.**](/api/accept-a-listenbrainz-scrobble-slug/)

## Setup for Popular Apps

### Navidrome

<details>
  Set the [**ListenBrainz.BaseURL**](https://www.navidrome.org/docs/usage/configuration-options/#advanced-configuration) (env `ND_LISTENBRAINZ_BASEURL`) to <code>`http://YOUR_MS_DOMAIN:9078`/1/</code>
</details>

### Music Assistant

[Music Assistant](https://www.music-assistant.io) is an open source audio library manager that is commonly integrated into [Home Assistant](https://www.home-assistant.io/).

<details>
  [Music Assistant Docs](https://www.music-assistant.io/plugins/listenbrainz_scrobble/)

  * In your Music Assistant UI navigate to **Settings** -> **Plugins**
  * Click **Add a plugin**
    * Add **ListenBrainz Scrobbler**
  * In the ListenBrainz Scrobbler configuration screen:
    * User Token is the [Token](#token) you configured
    * Toggle **Show advanced settings**
      * Base URL is the [URL](#standard-base-url) you can configured, or the equivalent of <code>`http://YOUR_MS_DOMAIN:9078`</code> for your MS instance
  * Save the configuration and you are ready to scrobble

  To troubleshoot any errors, and assuming you are using Home Assistant, view the Logs in the Music Assistant Add-ons. Please include these logs in any reported issue.
</details>

### TIDAL Hi-Fi

[TIDAL Hi-Fi](https://github.com/Mastermindzh/tidal-hifi) is a web version of [TIDAL](https://tidal.com/) packaged as a desktop application. The desktop implementation enables [additional features](https://github.com/Mastermindzh/tidal-hifi#features) not available in the web-only player, including activity tracking and scrobbling.

<details>
  Hi-Fi has its own [documentation](https://github.com/Mastermindzh/tidal-hifi/blob/master/docs/custom-scrobbler.md) on how to setup Multi-Scrobbler. The instructions below are based off their docs.

  Hi-Fi recommends using the [non-standard URL scenario](./?scenario=slug#setup).

  Create a Listenbrainz Endpoint Source config that includes both a [Token](#token) and a [Slug](#multiple-sources).

  **ENV:**

  ```yaml title="compose.yaml"
  services:
    multi-scrobbler:
      # ...
      environment:
        # ...
        - LZE_TOKEN=tidal-hifi-scrobbles-2025 # [!code highlight]
        - LZE_SLUG=tidal # [!code highlight]
  ```

  **File:**

  ```json title="endpointlz.json" brackets
  [
    {
      "name": "tidal-hifi-endpoint",
      "data": {
        "token": "tidal-hifi-scrobbles-2025", // [!code highlight]
        "slug": "tidal" // [!code highlight]
      }
    }
  ]
  ```

  **AIO:**

  ```json title="config.json" brackets
  {
    "sources": [
      {
        "name": "tidal-hifi-endpoint",
        "type": "endpointlz",
        "data": {
          "token": "tidal-hifi-scrobbles-2025", // [!code highlight]
          "slug": "tidal" // [!code highlight]
        }
      }
    ]
  }
  ```

  Then, follow the steps to enable and configure Listenbrainz in TIDAL Hi-Fi Settings [outlined in the Hi-Fi docs.](https://github.com/Mastermindzh/tidal-hifi/blob/master/docs/custom-scrobbler.md#step-3-configure-tidal-hi-fi)

  In those settings, ensure that:

  * the ending of the **API URL** you set matches the `slug` you configured above EX `slug=tidal` => `http://YOUR_MS_DOMAIN:9078`
  * the token you configured above matches the **User Token** you set in Hi-Fi
</details>

### Other Community Apps

See the [github discussion for more applications that work with this Source.](https://github.com/FoxxMD/multi-scrobbler/discussions/878)

## Troubleshooting URL

If you think your service should be able to use the [standard base URL](#standard-base-url) but it is not working follow these steps before trying the [the base URL Slug](#multiple-sources).

#### Verify URL Format

Some service may require `http/https` in the URL format (`http://YOUR_MS_DOMAIN:9078`) while others may not. Check the docs for your service to see if they specify this or have an example. Try both versions, if possible, to see if one works.

> **NOTE: Some Services Require HTTPS**
>
> Some services that can scrobble to a custom Listenbrainz URL may require the URL to have a real domain (`example.com`) and/or use SSL (`https://`). In this case you should setup multi-scrobbler behind a reverse proxy to support this functionality.

#### Is MS is Reachable?

Verify that MS can be accessed by your service, or from the same host as the service is running. See the [**FAQ**](/FAQ/#ingress-connection) for guidance on troubleshooting ingress connection issues.

#### Service Logging

If you service has accessible logging, check to see if it outputs the URL it is trying to reach when authenticating the Listenbrainz account/user, or trying to make a scrobble request.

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

> **NOTE: Artist Extraction and Matching**

> **TIP: Request Body Size Limit**