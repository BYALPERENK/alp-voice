# alp voice server

A small, optional server for a group of friends. Members see who is online and join a friend's room with one click. Voice still goes directly between the computers, never through the server. The app works fully without a server, using invite codes.

There is no public server and no default address in the app: whoever wants one runs their own. Servers do not know each other. Joining is by invite only.

## What you need

- A Linux machine with a public IP address (a small VPS is enough). The server itself is light (about 30 MB of memory with 100 busy members). Building it takes a few minutes and needs 2 GB of RAM (or 1 GB plus swap) and about 5 GB of free disk; `docker builder prune` frees most of that afterwards (it clears the build cache of all projects on the machine).
- A domain or subdomain whose DNS record points directly to that machine, e.g. `voice.example.com`. A CDN in between (such as Cloudflare's proxy mode) is not covered here: all visitors would look like one address.
- [Docker Engine](https://docs.docker.com/engine/install/) 28 or newer with the Compose plugin, and Git.

## Setup A: a machine without a web server

Ports 80 and 443 must be free and open in the firewall. Caddy gets and renews the TLS certificate by itself.

```sh
git clone https://github.com/BYALPERENK/alp-voice.git
cd alp-voice/server
cp .env.example .env
nano .env                    # set ALP_ADDRESS to your domain
docker compose up -d --build
```

## Setup B: a machine that already runs a web server

The server listens only on `127.0.0.1:8080`; your web server adds TLS. Do the same steps, but also turn on this line in `.env` before `docker compose up`:

```sh
COMPOSE_FILE=compose.proxy.yaml
```

Then send `/ws` of your domain to it.

**nginx** (add your certificate lines, e.g. with certbot):

```nginx
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name voice.example.com;
    access_log off;

    location = /ws {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_read_timeout 120s;
    }
    location / { return 404; }
}
```

**Caddy:**

```caddyfile
voice.example.com {
    handle /ws {
        reverse_proxy 127.0.0.1:8080
    }
    handle {
        respond 404
    }
}
```

Every program on the machine can reach that local port and is trusted to report visitors' addresses, so use this setup where you trust what runs there.

**A web server in a container** cannot reach `127.0.0.1` of the machine. Give it a fixed address on the server's network, in its own Compose file:

```yaml
services:
  nginx:                     # your web server
    networks:
      default: {}
      alp-voice: { ipv4_address: 10.213.77.5 }
networks:
  alp-voice: { external: true, name: alp-voice_backend }
```

Use `alp-voice-server-1:8080` as the target, and set `ALP_TRUSTED_PROXIES=10.213.77.5` in `.env`. Start alp voice first, because it creates the network.

**Switching between A and B:** stop a web server container that uses the network, run `docker compose down`, change `.env`, then start both again. The data stays.

## First account

Check that the server is running and reachable from outside, then create the first invite:

```sh
docker compose ps                                  # server should be "healthy"
curl -sS -o /dev/null -w '%{http_code}\n' https://voice.example.com/ws    # should print 400
docker compose exec server alp-voice-server admin first-invite
```

In setup A, the first certificate can take a minute; if it does not arrive, see `docker compose logs caddy`.

Paste the printed code into the app: **Ayarlar → Hesap → Üye ol**. This account is the administrator and can invite others from the app without a limit. The code works once and expires in 7 days.

## Administration

Run commands as `docker compose exec server alp-voice-server admin <command>`:

| Command | |
|---|---|
| `members` | list members |
| `grant <member> <n>` | set how many people a member may invite |
| `delete <member> [--with-invitees]` | delete a member, optionally with everyone they invited |
| `status` | counts and limits |
| `backup` | make a backup now |

`<member>` is the start of the id shown by `members` (at least 4 characters).

## Backup and restore

The server makes a backup every day and keeps the last 7. Backups you make by hand are removed after 7 days. All of them are on the same machine, so copy them out and move them to another machine from time to time. They contain names and friendships: keep them private.

```sh
mkdir -p backups
docker compose cp server:/data/backups/. backups/
```

To restore one, stop the server and give the file:

```sh
docker compose stop server
docker compose run --rm -T server restore - < backups/daily-20260101.db
docker compose start server
```

The file is checked first; if it is damaged or missing, nothing changes. The replaced database is kept in the backups as `before-restore-….db`, also for 7 days. To use a backup that is still on the server, write its name instead of `-` and leave out `< …`.

## Update

```sh
git pull
docker compose pull --ignore-buildable
docker compose build --pull
docker compose up -d
```

## Remove

```sh
docker compose down          # keeps the data
docker compose down -v       # also deletes accounts and backups
docker image rm alp-voice-server
```

## What the server sees

- It sees and stores: members' public keys and nicknames, who invited whom, who is friends with whom, open invites, and an encrypted copy of each member's friend list that it cannot read.
- It sees but does not store: IP addresses (error logs of the web server may contain some), who is online, who is in a room with how many people. During a one-click join, the connection details of both computers (including local network addresses) pass through it; they are signed, so the server cannot change them.
- It never sees voice, room conversations or members' private keys.

Deleted accounts leave the backups as these are replaced, normally within 7 days. Copies you made yourself are not affected.
