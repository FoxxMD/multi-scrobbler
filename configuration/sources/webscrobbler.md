---
title: Webscrobbler
---

:::tip

The webscrobbler API endpoint for Multi-Scrobbler is documented [**here**](/api/accepts-a-webscrobbler-native-scrobble/).

:::

After installing the [Webscrobbler extension](https://web-scrobbler.com/) open the preferences/settings for it:

* Under **Accounts**
  * **Add Webhook**
    * API URL: `[YourMultiScrobblerInstance]/api/webscrobbler` EX `http://YOUR_MS_DOMAIN:9078`
    * Application name: `(whatever you want)`

Reload the extension after adding the webhook.

> **NOTE: URL Types Supported by Webscrobbler**
>
> * **On Firefox** - Only FQNs (domain.tld), `localhost`, and `127.0.0.1` are supported for API URL due to [firefox requiring https](https://github.com/web-scrobbler/web-scrobbler/issues/4183#issuecomment-1749222006)
> * **On Chromium-based Browsers** - Any domain will work for API URL
> * All other browsers are untested

> **WARNING: Public-Facing Usage**
>
> Multi-scrobbler is **not** designed to be publicly accessible from the internet. To use Webscrobbler outside your local network you should be accessing MS through a VPN or through a reverse proxy with some kind of authentication (though this is still not recommended).

### Multiple Users

If you would like use multiple WebScrobbler sources they can be matched using a **slug** at the end of the **API URL.** This requires using [a file-based config.](/configuration?configType=file#configuration-types)

<details>
  <summary>Example</summary>

  ```json title="webscrobbler.json" brackets
  [
    {
      "name": "aUserWS",
      "clients": [
        "client1Maloja"
      ],
      "data": {
        "slug": "usera" // [!code highlight]
      }
    },
    {
      "name": "bUserWS",
      "clients": [
        "client2Maloja"
      ],
      "data": {
        "slug": "userb" // [!code highlight]
      }
    }
  ]
  ```

  * To use `aUserWS` source set **API URL** to `http://YOUR_MS_DOMAIN:9078`
  * To use `bUserWS` source set **API URL** to `http://YOUR_MS_DOMAIN:9078`

  :::tip

  `http://YOUR_MS_DOMAIN:9078` is matched with the first source that *that does not have a slug defined.*

  :::

  See: [**Webscrobbler API Docs**](/api/accepts-a-webscrobbler-native-scrobble/)
</details>

### Connectors Black/Whitelist

MS can be configured to only scrobble, or NOT scrobble, from some WS connectors. Use the name of the website from the [supported websites](https://web-scrobbler.com/) or from the **Connectors** tab in the extension.

:::note

This affects **only** MS's behavior and does not affect the general connector behavior you have configured within the WebScrobbler extension.

:::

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