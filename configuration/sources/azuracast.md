---
title: Azuracast
---

:::tip\[Scrobbling Threshold]

Azuracast may not correctly report track length or position. If this is the case you should reduce the "listened to" **duration** using [Scrobble Thresholds](/configuration/sources#scrobble-thresholds) so that multi-scrobbler scrobbles correctly.

:::

The Azuracast server should have **Use [High-Performance Now Playing Updates](https://www.azuracast.com/docs/developers/now-playing-data/#high-performance-updates)** enabled in *Administration -> System Settings*

### URL

The URL used by MS to connect to Azuracast has the syntax:

```
[ws|wss]://HOST:[PORT]
```

MS will automatically add the path required for websockets, [`/api/live/nowplaying/websocket`](https://www.azuracast.com/docs/developers/now-playing-data/#websockets), to your URL if none is provided. If you use a reverse proxy with a path-based URL or otherwise need a custom path to access the websockets path correctly then explicitly provide it. Examples:

```
URL From Config                => MS Uses

'ws://192.168.0.101'                 => ws://192.168.0.101/api/live/nowplaying/websocket
'ws://azura.mydomain.com'            => ws://azura.mydomain.com.com/api/live/nowplaying/websocket
'wss://mydomain.com/custom/azura/ws' => wss://mydomain.com/custom/azura/ws
```

When [`autoMonitor`](/configuration/sources#default-monitoring-and-activity-detection) is not explicitly set, Multi-scrobbler will set the **default monitoring behavior** based on if either of these settings is configured:

* live status (`AZURA_LIVE` or `monitorWhenLive`) or
* listener count (`AZURA_LISTENERS_NUM` or `monitorWhenListeners`)

If either is configured then MS will automatically monitor based on when these conditions are met.

If neither is configured automatic monitoring defaults to **off** and you should either manually initiate it or explicitly set the default behavior.

### Station

#### Station Identifier

The station identifier multi-scrobbler uses (ENV `AZURA_STATION` or `station` in File/AIO config) needs to be the **URL Stub** or **shortcode** of the Azuracast station, **not** its display name. Use of the methods below to find an apprioriate station identifier.

**URL Stub:**

The **URL Stub** is the value used in the URL to access the station EX

```
https://azura.mydomain.com/public/my-cool-station
                                  ^^^^ url stub ^^
```

Use `my-cool-station` as the station identifier.

**Shortcode:**

The **shortcode** can be found in the raw JSON response for your station. Navigate to this URL in your browser:

```
https://azura.mydomain.com/api/stations
```

Find your station in the returned data (by `name`) and then locate the value of the `shortcode` property in that object.

<details>
  <summary>Example</summary>

  ```json {5}
  [
      {
          "id": 1,
          "name": "My Cool Station",
          "shortcode": "my-cool-station",
          "description": "Re-broadcasts of my cool music",
          "frontend": "icecast",
          "backend": "liquidsoap",
          ...
  ```

  Use `my-cool-station` as the station identifier.
</details>

#### Station Access

Multi-Scrobbler does not use authentication to communicate with Azuracast. Your station will likely need some form of **Public Pages** in order for you to monitor it.

In your station's **Edit Station Settings** -> **Public Pages** make sure that at least one of these is enabled:

* Enable Public Pages
* Enable Public APIs

:::note

For users who aren't administrators of Azuracast: if you can access the station using `https://azura.mydomain.com/public/xxxxxx` then it is public.

:::

## Configuration