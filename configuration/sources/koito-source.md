---
title: Koito
description: Koito (Source)
---

This Source monitors a Koito account's scrobble history and then re-scrobbles discovered tracks to configured [Clients.](/configuration/clients)

:::tip\[Other Uses]

To  *scrobble to* a Koito server, create a [Koito (Client)](/configuration/clients/koito)

:::

See the [Koito (Client)](/configuration/clients/koito) configuration for general setup. The only difference for **Source** configuration:

* [File/AIO config](/configuration?configType=file#configuration-types) must include `"configureAs": "source"`

#### Configuration