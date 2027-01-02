---
title: Youtube Music
---

> **WARNING:**
>
> Communication with YT Music is **unofficial** and not supported or endorsed by Google. This means that **this integration may stop working at any time** if Google decides to change how YT Music works in the browser.

:::tip\[Scrobble Troubleshooting]

Due to monitoring being unofficial, listening history from YTM can be inconsistent and can cause missed scrobbles.

[**See the FAQ**](/FAQ/#youtube-music-misses-or-duplicates-scrobbles) for a detailed explanation, how to see more details about MS's detection of tracks, and how to properly report an issue.

:::

#### Authentication

Only one of these methods needs to be used.

**Cookies:**

Use instructions from

* https://github.com/patrickkfkan/Volumio-YouTube.js/wiki/How-to-obtain-Cookie or
* https://ytmusicapi.readthedocs.io/en/stable/setup/browser.html#copy-authentication-headers

to get the **Cookie** value from a browser.

It is highly recommended to [get the cookie from an Incognito/Private Session](https://github.com/LuanRT/YouTube.js/issues/803#issuecomment-2504032666) to limit the chance the session is invalidated from normal browsing.

Add the cookie to your `ytmusic.json` config in `data` or as an ENV:

```json title="ytmusic.json" brackets
    {
    "type": "ytmusic",
    "enable": true,
    "name": "MyYTM",
    "data": {
        "cookie": "__Secure-1PSIDTS=sidts-CjEB3EgAEvCd-......" // [!code highlight]
    },
    "options": {
        "logAuthUpdateChanges": true,
        "logDiff": true
    }
}
```

If MS gives you authentication errors (session invalidated) at some point in the future follow the same instructions to get new cookies.

**OAuth Client:**

> **WARNING:**
>
> As of Sept 25' OAuth clients no longer seem to have permission to access the YTM service, as reported by the upstream YTM library developer and [several other users.](https://github.com/FoxxMD/multi-scrobbler/issues/345#issuecomment-3258518769)
>
> If you have existing, working OAuth credentials keep using them but there is no gaurantee they will continue to work.
>
> If you are setting up the YTM Source for the first time you should first try to use [Cookies](./?ytmAuth=cookie#ytm-auth).

[Based on the instructions from here...](https://github.com/LuanRT/YouTube.js/issues/803#issuecomment-2479689924)

* Login to [Google Cloud console](https://console.cloud.google.com/) (create an account, if necessary)
  * [Create a new project](https://console.cloud.google.com/projectcreate)
* Go to APIs and services.
  * Configure the OAuth consent screen
    * Use the old experience if possible
    * If new is unavoidable then do not fill out any branding and under Authorized Domains you can delete the empty one (in order to save)
    * Add yourself as an authorized user
  * Navigate to Credentials
    * Create Credentials -> choose "OAuth client ID"
      * Application Type is **Web Application**
      * **Name** is whatever you want, leave Authorization Javascript origins blank
      * Authorized redirect URIs
        * This must be **exactly** the same as what is displayed in MS! For now leave it blank so we can generate it from MS first
    * Create
      * In the newly created client popup save the **Client ID** and **Client Secret**, then copy them into `ytmusic.json` or appropriate ENVs:

```json title="ytmusic.json" brackets
{
    "type": "ytmusic",
    "enable": true,
    "name": "MyYTM",
    "data": {
        "clientId": "8910....6jqupl.apps.googleusercontent.com", // [!code highlight]
        "clientSecret": "GOCSPX-WGXL6BSuQ343..." // [!code highlight]
    },
    "options": {
        "logAuthUpdateChanges": true,
        "logDiff": true
    }
}
```

Now, start MS and during the YTMusic startup it will log something like this:

```text placeholder="http://YOUR_MS_DOMAIN:9078"
Will use custom OAuth Client:
Client ID: ...
Client Secret: ...
Redirect URI: http://YOUR_MS_DOMAIN:9078/api/ytmusic/callback?name=MyYTM
```

If the beginning of the Redirect URI (before `api`) is EXACTLY how you would reach the MS dashboard from your browser (EX `http://YOUR_MS_DOMAIN:9078`) then edit your google oauth client section for `Authorized redirect URIs` and add the URL MS has displayed.

If it is NOT EXACTLY the same you either need to set MS's [base url](/configuration#base-url) or you can provide your own (Custom) Redirect URI for MS to use by setting it in `ytmusic.json` or ENV.

<details>
  <summary>Using a Custom Redirect URI</summary>

  The three parts of the URL that must be the same:

  * it must start with `api` (after domain or subdirectory IE `my.domain.tld/api...` or `whatever.tld/subDir/api...`
  * it must end in `ytmusic/callback`
  * It must include `name=[NameOfSource]` in the query string

  Remember to add your custom URL to the `Authorized redirect URIs`  section in the google oauth client!

  ```json placeholder="http://YOUR_MS_DOMAIN:9078"
  {
      "type": "ytmusic",
      "enable": true,
      "name": "MyYTM",
      "data": {
          "clientId": "8910....6jqupl.apps.googleusercontent.com",
          "clientSecret": "GOCSPX-WGXL6BSuQ343...",
          "redirectUri": "http://YOUR_MS_DOMAIN:9078/api/ytmusic/callback?name=MyYTM"
      },
      "options": {
          "logAuthUpdateChanges": true,
          "logDiff": true
      }
  }
  ```
</details>

AFTER changing the Authorized redirect URIs on Google Cloud console you may need to wait a few minutes for it to take affect. Then restart MS. From the dashboard click `(Re)authenticate` on the YTmusic source card and follow the auth flow:

* On the screen about "testing" make sure you hit **Continue** (not Back To Safety)
* Make sure to select ALL scopes/permissions/grants it asks you about
  * `Select what [YourAppName] can access` -> Select all

Once the flow is finished MS will get the credentials and start polling automatically. You should not need to re-authenticate again after restarting MS as it saves the credentials to the `/config` folder.

**YoutubeTV:**

> **WARNING:**
>
> Using the built-in YoutubeTV authentication is unlikely to work due to [Google restricting what permissions TV clients can have](https://github.com/yt-dlp/yt-dlp/issues/11462#issuecomment-2471703090). This authentication method should not be used.

To authenticate start multi-scrobbler with an empty YT Music configuration. An authentication URL/code will be logged in additon to being available from the dashboard.

```
ERROR: Sign in with the code 'CLV-KFA-BVKY' using the authentication link on the dashboard or https://www.google.com/device
```

Visit the authentication URL and enter the code that was provided (also available on the dashboard). After completing the setup flow MS will log `Auth success` and the YT Music dashboard card will display as **Idle** after refreshing. Click the **Start** link to begin monitoring.

### Inferred Progress

YouTube Music adds a track to your history as soon as it starts, however briefly it plays. By default this Source scrobbles every track that appears in history.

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

## Configuration

> **TIP: Session Options**
>
> For **File** and **AIO** config, `innerTubeOptions` is an optional property you can use to tailor [`SessionOptions`](https://ytjs.dev/api/type-aliases/SessionOptions.html) from ytjs.dev, for YTM.
>
> `innerTubeOptions` shown in the schema explorer documents *some* of the properties that may be relevant to your multi-scrobbler experience but you can pass *any* of the properties found in [`SessionOptions`](https://ytjs.dev/api/type-aliases/SessionOptions.html) to `innerTubeOptions`.