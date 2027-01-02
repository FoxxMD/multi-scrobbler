---
title: Maloja
---

Setup a [Maloja server](https://github.com/krateng/maloja?tab=readme-ov-file#how-to-install) if you have not already done this.

<details>
  <summary>Maloja Setup Intructions</summary>

  Using Maloja's example `docker-compose.yml`:

  Uncomment `environment` and add `MALOJA_FORCE_PASSWORD=CHANGE_ME` to set an admin password

  Start the container:

  ```shell title="~/malojaData"
  docker compose up -d
  ```
</details>

* Navigate to the Admin Panel (Cog in upper-right corner) -> API Keys (or at http://myMalojaServerIP/admin_apikeys)
  * Create a **New Key** and then copy the generated key value

Finally, add the Maloja server URL and API Key to the configuration type you choose to use, below.

## Configuration