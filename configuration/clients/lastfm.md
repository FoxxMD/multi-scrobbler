---
title: Last.fm
---

:::tip\[Other Users]

* To monitor and re-scrobble activity from your Last.fm/Libre.fm account create a [Last.fm (Source)](/configuration/sources/lastfm-source)
* To accept scrobbles from outside applications as if multi-scrobbler was Last.fm, create a [Last.fm (Endpoint)](/configuration/sources/lastfm-endpoint)

:::

> **WARNING:**
>
> [Starting **December 1st 2026**](https://support.last.fm/t/api-update-pro-will-not-be-required-to-use-scrobbling-methods/121188) Last.fm will restrict **API Keys for free (non-Pro, paid) Last.fm Accounts.**
>
> This applies to all new **and existing** keys. Free (non-Pro) keys can still scrobble and update Now Playing, but cannot read your scrobble history.
>
> Multi-Scrobbler detects a free API key automatically when the Client authenticates. Feature availability:
>
> | Feature | Free | Pro | API Method |
> | - | - | - | - |
> | Scrobble | ✅ | ✅ | [`track.scrobble`](https://www.last.fm/api/show/track.scrobble) |
> | Now Playing | ✅ | ✅ | [`track.updateNowPlaying`](https://www.last.fm/api/show/track.updateNowPlaying) |
> | MS Database Dupe Check | ✅ | ✅ | |
> | Last.fm Data Dupe Check | ❌ | ✅ | [`user.getRecentTracks`](https://www.last.fm/api/show/user.getRecentTracks) |
> | [Import Job](/transfer/overview) from API | ❌ | ✅ | [`user.getRecentTracks`](https://www.last.fm/api/show/user.getRecentTracks) |
>
> A warning is shown in the logs and on the Client in the dashboard when this happens.
>
> Use an [**Import Job**](/transfer/overview) to copy your Last.fm history via API into multi-scrobbler **before** Dec 1st, or from an export file afterwards. Supported third-party tools:
>
> * backup your Last.fm history using one of these tools
>   * https://lastfm.ghan.nl/export/ (recommended, use JSON export with CSV as backup)
>   * https://benjaminbenben.com/lastfm-to-csv/ (backup if the above does not work)
> * or create a [listenbrainz](https://listenbrainz.org) account and use their automated import in settings -> imports listens

> **WARNING: Limits for Old Scrobbles**
>
> Last.fm will not accept scrobbles that are timestamped as **older than 2 weeks** from the current time.
>
> This is not officially documented but has been confirmed by multiple people/mods in the last.fm support forums: [\[1\]](https://support.last.fm/t/importing-listening-history-spotify-apple-music-and-itunes-wmp/1424/3) [\[2\]](https://support.last.fm/t/suggestion-allow-last-fm-pro-members-to-use-the-api-to-submit-scrobbles-older-than-2-weeks/69190/2) [\[3\]](https://support.last.fm/t/how-to-scrobble-complete-spotify-history/44558)
>
> Multi-scrobbler can queue scrobbles for you if the Last.fm service is unavailable, or if there is an issue with a specific scrobble. However, you are responsible for making sure these scrobbles are eventually sent to Last.fm (by retrying in the UI or retarting Last.fm client in UI) before the two week window has passed or else they will not be scrobblable *at all* unless the timestamp is changed.
>
> A future update to Multi-scrobbler will enable editing of unsent scrobble data and modifying the timestamp from the UI.
>
> If you have issues with specific scrobbles not being sent and retries/restarts do not fix it, please make sure to [create a new issue](https://github.com/FoxxMD/multi-scrobbler/issues/new?template=01-bug-report.yml) in a timely manner so that it can be resolved before the window has passed.

You will need a [Last.fm](https://www.last.fm) account to use the Last.fm API.

After creating your account, [register for an API account here.](https://www.last.fm/api/account/create)

The callback URL in the API account form is not used, but to keep it consistent use the same value you set using the [Callback/Redirect URL](#callbackredirect-url) section.

**Take note of your API Key and Secret after account creation.**

### Callback/Redirect URL

The Redirect (Callback) URL is used to redirect your **browser** to multi-scrobbler after authentication has completed.

So, the *base of the URL* you use should be the *same* as the URL you would use to navigate to the multi-scrobbler dashboard.

<details>
  <summary>Example</summary>

  If you can visit the multi-scrobbler dashboard by navigating to `http://YOUR_MS_DOMAIN:9078` in your web browser...

  then the ENV `LASTFM_REDIRECT_URI`, or `redirectUri` for last.fm/libre.fm json config, should be like

  ```ini placeholder="http://YOUR_MS_DOMAIN:9078"
  LASTFM_REDIRECT_URI=http://YOUR_MS_DOMAIN:9078/lastfm/callback
  ```
</details>

The Redirect URL can be explicitly specified in the configuration below, or by using the global [Base URL](/configuration#base-url) setting.

## Configuration