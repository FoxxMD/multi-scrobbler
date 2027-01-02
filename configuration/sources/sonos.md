---
title: Sonos
---

Multi-scrobbler can use the [Sonos](https://www.sonos.com) [local API](https://docs.sonos.com/docs/control) to monitor what your Sonos system is playing.

MS supports scrobbling simultaneous, different Plays based on what each Group/Zone is playing.

> **TIP: Use Musicbrainz for better scrobbling**
>
> For some services, including Spotify, Sonos only reports the **first** artist for a Track. You will most likely want to enable [Musicbrainz scrobble enhancements](/configuration/transforms/musicbrainz) so that your plays have correct information, including all artists, when scrobbled.

> **NOTE: Avoid Sonos activity through other Sources**
>
> Activity reporting for **other [Sources](/configuration/sources)** does not work well **when played through Sonos.**
>
> If you have other Sources configured for Multi-Scrobbler that you may play *through Sonos* you should try to add Sonos to the "deny" list for that Source so that it does not try to monitor Sonos activity. Check the documentation for each individual Source to see how to configure this exclusion.
>
> For example, to prevent the [Plex](/configuration/sources/plex) Source from monitoring audio played through Sonos, add Sonos to the "block" list ENV EX: `PLEX_DEVICES_BLOCK=sonos`

<details>
  <summary>How to report issues</summary>

  If your Sonos Source is logging errors or the scrobble data is not as expected please [create a bug report](https://github.com/FoxxMD/multi-scrobbler/issues/new?template=01-bug-report.yml) **after** enabling the following debug logging options based on the config type you have:

  **ENV:**

  Enable [Debug Mode](/configuration#debug-mode) using `DEBUG_MODE=true`

  **File:**

  Enable `logPayload` and `logFilterFailure` in your `sonos.json`, or AIO file, config:

  ```json title="sonos.json" brackets
  [
    {
      "enable": true,
      "name": "MySonos",
      "data": {
        "host": "192.168.0.150"
      },
      "options": {
        "logFilterFailure":  "warn", // [!code highlight]
        "logPayload": true // [!code highlight]
       }
    }
  ]
  ```

  Additional logging for the Sonos library may be enabled by including this environmental variable (regardless of config type):

  ```
  DEBUG=sonos:*
  ```

  The above changes:

  * Triggers multi-scrobbler to log the raw data recieved from Sonos when a new track/device/service is seen for the first time
  * Trigger multi-scrobbler to log the reason it considers a play from Sonos as invalid (and will not monitor it)
  * Logs low-level activity from the Sonos library

  Please include these additional logs when creating a bug report. They are essential to troubleshooting your issue.
</details>

### Filtering Activity

The **optional** `devices` and `groups` related properties found in the config below can be used to include or exclude Sonos devices/groups by name, case-insensitive.

The **optional** `activityAllow` and `activityBlock` properties can include or exclude plays by what is playing on the device, such as a specific app or input. They are only available in file or All-in-One configuration. Open the "Filter Plays by activity" box below for details.

> **TIP: Filter Plays by music service**
>
> Multi-scrobbler sets the `musicService` of each Play to the service playing it on Sonos, like `Spotify`, `Deezer` or `YouTube Music`. If the service isn't recognized it is set to `Sonos service` followed by a number, like `Sonos service 250`. Plays from inputs that aren't a service, like Bluetooth or line-in, have no `musicService`.
>
> This is useful to avoid scrobbling the same Play twice, once from Sonos and once from the service's own Source. Use `musicService` in a [Match Stage](/configuration/transforms/match) to discard those Plays:
>
> ```json5
> {
>   "type": "match",
>   "musicService": "deezer",
>   "onSuccessAction": "discard", // [!ref] Play is from Deezer, discard it
>   "onFailure": "continue"
> }
> ```
>
> Or use `musicService` in a [`when`](/configuration/transforms#conditional-modification) condition to only run a Stage on Plays from that service.
>
> Things to know when matching:
>
> * The match is case-insensitive and matches part of the name, so `deezer` matches `Deezer`
> * Spaces and punctuation must match exactly, so `youtube music` matches `YouTube Music` but `youtubemusic` does not
> * Multiple words are best matched with a [regular expression](/configuration/transforms/match#search-expression) such as `/youtube\s*music/`
>
> If you are unsure of the service's name or your existing config does not seem to be matching, check the raw JSON Play data for a track multi-scrobbler for that service on your Sonos Source:
>
> * Navigate to your Source (from the dashboard)
> * Find/filter to the Play
> * Play Data -> Initial
> * <kbd>...</kbd> -> <kbd>Show Code</kbd>
>
> <img src={withBase("img/show_code.jpg")} height="127" />
>
> <img src={withBase("img/meta_musicService.jpg")} height="127" />

> **TIP: Filter Plays by activity**
>
> Use `activityBlock` to ignore plays that match a rule. Use `activityAllow` to scrobble only plays that match a rule. Each property is a list of rules. A play matches the list if it matches at least one rule.
>
> There are two types of URIs from Sonos activity data that can be matched on:
>
> * `TrackUri` => example: `x-sonos-spotify:spotify:track:0yh5FKzDJfz3xkEOvnOfTm?sid=12&flags=0&sn=2`
> * `CurrentURI` => example: `x-sonos-vli:RINCON_000000000000001400:3,bluetooth:0000`
>
> The above example consists of two parts:
>
> **prefix:**
>
> In the contents before `?` this is the value found before `:`, split by comma.
>
> Examples using the strings above:
>
> ```text
> # [!info /x-sonos-spotify/] prefix
> x-sonos-spotify:spotify:track:0yh5FKzDJfz3xkEOvnOfTm?sid=12&flags=0&sn=2
> # [!info /x-sonos-vli/] first prefix
> # [!info /bluetooth/] second prefix
> x-sonos-vli:RINCON_000000000000001400:3,bluetooth:0000
> ```
>
> A `prefix` can be matched as:
>
> * **text** => matches if the value *contains* your string IE `spotify` matches on the prefix `x-sonos-spotify`
> * a [regular expression](/configuration/transforms/match#search-expression)
>
> **params:**
>
> The contents after `?`, split like a [query string](https://en.wikipedia.org/wiki/Query_string).
>
> Examples using the strings above:
>
> ```text
> # [!warn /x-sonos-spotify:spotify:track:0yh5FKzDJfz3xkEOvnOfTm/] not this
> # [!info /sid=12/] `sid` key with value of `12`
> # [!info /flags=0/] `flags` key with value of `0`
> # [!info /sn=2/] `sn` key with value of `2`
> x-sonos-spotify:spotify:track:0yh5FKzDJfz3xkEOvnOfTm?sid=12&flags=0&sn=2
> # [!warn /x-sonos-vli:RINCON_000000000000001400:3,bluetooth:0000/] no params on this string because there is no `?`
> x-sonos-vli:RINCON_000000000000001400:3,bluetooth:0000
> ```
>
> A `param` can be matched as:
>
> * **text** => must match **exactly** on the value
> * a [regular expression](/configuration/transforms/match#search-expression)
>
> Example config
>
> ```json5
> // TrackURI: x-sonos-spotify:spotify:track:0yh5FKzDJfz3xkEOvnOfTm?sid=12&flags=0&sn=2
> {
>   "host": "192.168.0.150",
>   "activityBlock": [
>     // [!ref] matches this combination
>     {
>       "sn": "12",     // [!ref] the track must have this sn
>       "prefix": "spotify" // [!ref] AND contain this in the prefix
>     },
>     // [!ref] OR must have this combination below (does not match)
>     {
>       "prefix": "/spotify-vli.*/"
>     }
>   ]
> }
> ```
>
> If you set both `activityAllow` and `activityBlock`, a play must match `activityAllow` first. Then it is blocked if it matches `activityBlock`.
>
> When a play is dropped, multi-scrobbler writes a message to the log. For `activityBlock`, the message shows the rule that matched.
>
> To find the values to use, set `logPayload` to `true` in the `options` of your Sonos Source and play the track. Look for `Sonos Data` in the log. Then use:
>
> * `mediaInfo.CurrentURI` for `prefix`
> * The parts after `?` in `positionInfo.TrackMetaData.TrackUri` for the other keys. For `?sid=12&flags=0&sn=2`, the keys are `sid`, `flags` and `sn`.
>
> You can also find this information later in the **Show Code** view for **Play Data** on a Play in your dashboard.

## Configuration

You **must** define the IP address of at least one Sonos/accessory in order for Multi-scrobbler to connect to your Sonos system.