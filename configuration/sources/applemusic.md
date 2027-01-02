---
title: Apple Music
---

This Source **monitors your Apple Music listening history** via the official Apple Music API and scrobbles new activity to your configured [Clients](/configuration/clients).

Because of how the Apple Music API works, Multi-Scrobbler (MS) requires two different tokens to function: a **Media User Token** (identifies your personal account) and an **Authentication Token** (authorizes API access).

### 1. Getting a Media User Token

The `mediaUserToken` is required to access your recently played history. You can extract it directly from the Apple Music web app:

1. Visit [music.apple.com](https://music.apple.com) in your browser and log in.
2. Open your browser's Developer Tools (usually `F12` or <kbd>⌘</kbd> + <kbd>⌥</kbd> + <kbd>I</kbd>).
3. Navigate to the **Application** tab (Chrome/Edge) or **Storage** tab (Safari/Firefox).
4. Expand **Cookies** in the left sidebar and select `https://music.apple.com`.
5. Find the cookie named `media-user-token` and copy its value (it typically starts with `0.`).

:::caution\[Token Expiry]
The `mediaUserToken` will eventually expire. If Multi-Scrobbler begins throwing authentication errors in the logs, simply repeat these steps to obtain and configure a fresh token.
:::

### 2. Authentication

To authorize API access, Multi-Scrobbler requires an Authentication Token (JWT). Because the official Apple Music API is designed for developers, there are two ways to provide this token depending on your situation:

* **Browser Token (Free & Most Common):** Best for 99% of users. You can easily extract a temporary token from the Apple Music web player without needing an Apple Developer account.
* **MusicKit Key (Requires Paid Apple Developer Account):** If you happen to be enrolled in the paid Apple Developer Program ($99/year), you can provide a private key to automatically generate permanent tokens.

Choose your preferred method below:

**Browser Token (Free):**

Since most users don't have a paid developer account, extracting the token from the web player is the standard approach.

Behind the scenes, the Apple Music website makes a lot of background requests, which can make finding the right token confusing. To filter out the noise and grab the exact token we need, follow the steps for your browser below:

<details>
  <summary>Chrome, Edge & Firefox</summary>

  1. Visit [music.apple.com](https://music.apple.com) and log in.
  2. Open Developer Tools (`F12` or `Ctrl+Shift+I` / <kbd>⌘</kbd> + <kbd>⌥</kbd> + <kbd>I</kbd>) and navigate to the **Network** tab.
  3. In the filter box at the top left, paste exactly: `https://amp-api.music.apple.com/v1/me/account` (**Label 1**).
  4. Click the **Fetch/XHR** filter button to hide irrelevant requests (**Label 2**).
  5. Reload the page (**Label 3**).
  6. Under the "Name" column, click the request starting with `account?meta=` (**Label 4**).
  7. In the panel that opens, scroll down to the **Request Headers** section.
  8. Find the `authorization` header. Copy the long string of text **after** the `Bearer ` prefix (**Label 5**).

  ![Chrome Network Tab Instructions](../applemusic_chrome_devtools.png)
</details>

<details>
  <summary>Safari</summary>

  Before you can extract the token in Safari, you must enable developer tools.

  1. Open Safari Settings (<kbd>⌘</kbd> + <kbd>,</kbd>), navigate to the **Advanced** tab, and check **"Show features for web developers"** at the very bottom.

  ![Safari Advanced Settings](../applemusic_safari_settings.png)

  2. Visit [music.apple.com](https://music.apple.com) and log in.
  3. Open the Web Inspector (<kbd>⌘</kbd>+<kbd>⌥</kbd>+<kbd>I</kbd> or Develop > Show Web Inspector) and navigate to the **Network** tab.
  4. In the filter bar on the left side of the inspector, paste exactly: `https://amp-api.music.apple.com/v1/me/account` (**Label 1**).
  5. Reload the page (**Label 2**).
  6. Click the `account` request that appears in the Name list (**Label 3**).
  7. In the details sidebar, look under the **Request** section for the `Authorization` header. Copy the long string of text **after** the `Bearer ` prefix (**Label 4**).

  ![Safari Network Tab Instructions](../applemusic_safari_devtools.png)
</details>

<br />

Once you have your token, add it to your configuration file along with the origin header:

```json title="applemusic.json" brackets
{
    "data": {
        "token": "eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiIsIm...",
        "mediaUserToken": "your-media-user-token-here",
        "origin": "https://music.apple.com"
    }
}
```

> **INFO:**
>
> When using a JWT extracted from the browser, Apple requires the request to match the domain it was issued to. You **must** include the `origin` field in your config as shown above.

*Note: Browser-generated JWTs are valid for a maximum of 35 days and must be updated manually when they expire.*

**MusicKit Key (Paid Account):**

> **WARNING:**
>
> To generate JWTs automatically, you must be enrolled in the paid [Apple Developer Program](https://developer.apple.com/programs/) ($99/year) and create a MusicKit key. If you don't have an account, use the **Browser Token (Free)** tab instead.

To generate JWTs automatically and avoid manual token refreshes, you need an Apple Music API key:

1. Go to the [Apple Developer portal](https://developer.apple.com/account/resources/authkeys/list) and create a **MusicKit** key.
2. Download the `.p8` file — this is your private key.
3. Note your **Key ID** and **Team ID** (found in your Apple Developer account Membership details).

Add these details to your config:

```json title="applemusic.json" brackets
{
    "data": {
        "key": {
            "id": "2HPSNJZ88N",
            "teamId": "SN6YASW8G4",
            "p8": "-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEG...-----END PRIVATE KEY-----"
        },
        "mediaUserToken": "your-media-user-token-here"
    }
}
```

:::tip
When pasting the contents of your `.p8` file into JSON, make sure to replace physical line breaks with `\n` so it remains a valid, single-line JSON string.
:::

***

### How Multi-Scrobbler handles Apple Music quirks

#### Timestamp Estimation

The Apple Music API **does not provide timestamps** for when tracks were played. Multi-Scrobbler estimates play times by taking the current time and subtracting track durations backwards:

* The most recent track is assumed to have finished playing **now**.
* Each older track is estimated to have played `duration` seconds before the previous one.

*For the most accurate scrobble timestamps, it is highly recommended to keep the polling interval (`APPLEMUSIC_INTERVAL`) low (the default is 60 seconds).*

#### Duplicate Play Recovery

The Apple Music history API strictly deduplicates tracks. Instead of showing the same song multiple times in a row, it simply bumps the re-played track back to the #1 spot and removes the older entry.

For example, if you listen to **Song A** → **Song B**, your history is `[Song B, Song A]`. If you then listen to **Song A** again, the API returns `[Song A, Song B]` (Song A was bumped to the top).

If Multi-Scrobbler polled when the top track was Song A, and polls again after it's bumped back to the top, the top track appears functionally unchanged. This usually confuses standard scrobblers into ignoring the update entirely. By default, MS correctly detects this "top-rebound" pattern, extracts the intermediate tracks that were squeezed in (Song B), and scrobbles Song A again as a re-listen.

*Note: Because of this strict deduplication, **"pure loops"** (listening to Song A continuously on repeat without playing anything else in between) cannot be tracked. The history list never changes shape, so MS has no way of knowing it was played again.*

If you ever experience false positives (tracks being scrobbled that you didn't actually re-listen to), you can disable this recovery behavior with `"recoverUnchangedTopHistory": false` in your config options or by setting the `APPLEMUSIC_RECOVER_UNCHANGED_TOP_HISTORY=false` env var.

#### Album name normalization

The Apple Music API appends ` - EP` or ` - Single` to the album name for EPs and singles. These suffixes are *not* part of the official names of the album and can cause issues when trying to scrobble or match metadata.

By default, Multi-Scrobbler strips these suffixes out so only the official name is used.

If you do not want this behavior it can be disabled with ENV `APPLEMUSIC_NORMALIZE_ALBUM=false` or File/AIO option `"normalizeAlbum": false`.

> **TIP: Stripping Suffix with User Stage**
>
> If you still want this stripping functionality but with more control over how it is applied you can use a [User Stage](/configuration/transforms/user).
>
> Here is an example of creating a User Stage to only strip suffixes for a specific scrobble client:
>
> <details>
>   <summary>Example</summary>
>
>   :::code-tabs
>
>   ```json5 label="config" title="config.json" brackets
>   {
>     // [!link /AIO Config/ /configuration?configType=aio#configuration-types]
>     // ...your AIO Config
>     "transformers": [
>       {
>         "type": "user",
>         "defaults": {
>           "album": [
>             "/ - (EP|Single)$/i" // [!ref] removes ` - EP` or ` - Single` from the end of the album name
>           ]
>         }
>       }
>     ]
>   }
>   ```
>
>   ```json5 label="applemusic" title="applemusic.json" brackets
>   {
>     "id": "myAppleMusic",
>     "name": "My Apple Music",
>     "data": {
>       // ...
>     },
>     // [!code highlight:3]
>     "options": {
>       "normalizeAlbum": false
>     }
>   }
>   ```
>
>   ```json5 label="lastfm" title="lastfm.json" placeholder="http://YOUR_MS_DOMAIN:9078" brackets
>   [
>     {
>       "name": "Foxx LFM Client",
>       "id": "myLastFmClient",
>       "enable": true,
>       "configureAs": "client",
>       "data": {
>         "apiKey": "a89cba1569901a0671d5a9875fed4be1",
>         "secret": "ec42e09d5ae0ee0f0816ca151008412a",
>         "redirectUri": "http://YOUR_MS_DOMAIN:9078/lastfm/callback"
>       },
>       // [!code highlight:10]
>       "options": {
>         "playTransform": {
>           "preCompare": [
>             {
>               "type": "user",
>               "name": "AppleAlbumStip",
>             }
>           ]
>         }
>       }
>     }
>   ]
>   ```
>
>   :::
> </details>

### Inferred Progress

Apple Music adds a track to your history as soon as it starts, however briefly it plays. By default this Source scrobbles every track that appears in history.

With `inferProgress` enabled in `data`, Multi-scrobbler instead assumes a track that appears in history has just started and plays to the end, unless another track appears after it. It shows the track as Now Playing with an estimated position and decides itself when the track is scrobbled, using this Source's [scrobble thresholds](/configuration/sources#scrobble-thresholds). A track replaced before it passes the threshold is not scrobbled.

* Pauses are not visible in history
* A track that is already playing when Multi-scrobbler (or this Source) starts is not scrobbled, it is only used as the starting point for history
* A track repeated with nothing played in between is only counted once
* The start time is only as accurate as your polling `interval`

```json title="config.json"
{
  "data": {
    "inferProgress": true
  }
}
```

## Configuration Reference