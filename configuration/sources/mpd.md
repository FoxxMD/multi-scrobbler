---
title: MPD (Music Player Daemon)
---

MS communicates with MPD using the [TCP client connection.](https://mpd.readthedocs.io/en/stable/user.html#client-connections)

You should uncomment/create the following settings in your mpd config:

```text title="mpd.conf"
bind_to_address	"any"   # or a specific ipv4/v6 address
port            "6600"
```

Multi-scrobbler requires only the [`read`](https://mpd.readthedocs.io/en/stable/user.html#permissions-and-passwords) permission in order to monitor your activity.

## Configuration