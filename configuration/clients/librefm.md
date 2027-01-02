---
title: Libre.fm
---

:::tip\[Other Users]

* To monitor and re-scrobble activity from your Libre.fm account create a [Libre.fm (Source)](/configuration/sources/librefm-source)

:::

To use the official [Libre.fm](https://libre.fm/) website you will need an account. Or, you can run your own GNU FM instance [using the source code](https://github.com/foocorp/gnu-fm).

No API account, [API Key, or Secret](https://github.com/libre-fm/developer/wiki/Libre.fm-fundamentals#api-keys) is currently needed to use the Libre.fm API. Instead, use **any values** for API Key/Secret in the configuration. Authentication is done by allowing access from your account on redirect.

### Callback/Redirect URL

The Redirect (Callback) URL is used to redirect your **browser** to multi-scrobbler after authentication has completed.

So, the *base of the URL* you use should be the *same* as the URL you would use to navigate to the multi-scrobbler dashboard.

<details>
  <summary>Example</summary>

  If you can visit the multi-scrobbler dashboard by navigating to `http://YOUR_MS_DOMAIN:9078` in your web browser...

  then the ENV `LIBREFM_REDIRECT_URI`, or `redirectUri` for libre.fm json config, should be

  ```ini placeholder="http://YOUR_MS_DOMAIN:9078"
  LIBREFM_REDIRECT_URI=http://YOUR_MS_DOMAIN:9078/librefm/callback
  ```
</details>

The Redirect URL can be explicitly specified in the configuration below, or by using the global [Base URL](/configuration#base-url) setting.

### Custom Libre.fm instance

If you are **not** using the official Libre.fm instance then specify your custom instance using ENV `LIBREFM_URLBASE` or `urlBase` property in the `data` section in File/AIO config.

The value should be `protocol://libre.tld/path/prefix` EX:

```
https://my.cool.libre.com/2.0/
```

## Configuration