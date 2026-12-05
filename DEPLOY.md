# Deploying CompressX

**Live at https://faqeer.in** (deployed 26 Nov 2026). The container `compressx` runs on 127.0.0.1:3100 with 256 MB memory and 0.75 CPU limits. Caddy serves `faqeer.in` with a Let's Encrypt certificate and redirects `www.faqeer.in` to it. DNS is on Cloudflare: `@` A → 45.87.43.159 and `www` CNAME → faqeer.in, both DNS only (grey cloud). The Caddyfile backup from before the change is `/etc/caddy/Caddyfile.bak.20261126_131816`.

The target is the existing VPS `zeus` (45.87.43.159, Ubuntu 24.04). Encryption uses the Web Crypto API, which browsers only allow over **HTTPS**, so the app must sit behind the Caddy server that already handles TLS there.

> **This VPS is live production.** It also runs the Couponely containers (ports 3000, 3001, 8080, 5432, 6379), the `mail.adfasten.com` mail service, two funnel-bot services, and Caddy for all of their HTTPS. The steps below touch none of them. CompressX gets its own container on a free local port (3100) and one new Caddy site block.

## Plan

1. **Hostname:** `faqeer.in`. In Cloudflare, set `@` A → 45.87.43.159 and `www` CNAME → faqeer.in, both DNS only (grey cloud).
2. **Build and run the container.** It listens only on localhost.
   ```bash
   # From the laptop, ship the committed code (no GitHub credentials needed on the server):
   git archive --format=tar HEAD | ssh root@45.87.43.159 'mkdir -p /opt/compressx && tar -x -C /opt/compressx'
   cd /opt/compressx
   docker build -t compressx:latest .
   docker run -d --name compressx --restart unless-stopped --memory 256m --cpus 0.75 -p 127.0.0.1:3100:3000 compressx:latest
   curl -s http://127.0.0.1:3100/health      # -> {"ok":true,...}
   ```
3. **Add one Caddy site.** Validate before a graceful reload, never a restart.
   ```bash
   cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak.$(date +%Y%m%d_%H%M%S)
   cat >> /etc/caddy/Caddyfile <<'EOF'

   faqeer.in {
       encode gzip
       header Strict-Transport-Security "max-age=31536000"
       reverse_proxy 127.0.0.1:3100
   }

   www.faqeer.in {
       redir https://faqeer.in{uri} permanent
   }
   EOF
   caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy
   ```
   Caddy obtains the certificate automatically and proxies WebSockets (`/ws`) with no extra configuration. If validation fails, restore the backup and nothing changes.
4. **Verify.**
   - `https://faqeer.in/health` responds.
   - A transfer between a phone and a laptop works, and both show the same security code.
   - The other sites still respond: `couponely.com`, `api.couponely.com`, `admin.couponely.com`, `mail.adfasten.com`.

## Updating later

Run this from the laptop in `D:\compressX` after committing. The server has no GitHub credentials, so the code is sent over SSH:

```bash
git archive --format=tar HEAD | ssh root@45.87.43.159 'rm -rf /opt/compressx && mkdir -p /opt/compressx \
  && tar -x -C /opt/compressx && cd /opt/compressx && docker build -q -t compressx:latest . \
  && docker rm -f compressx \
  && docker run -d --name compressx --restart unless-stopped --memory 256m --cpus 0.75 -p 127.0.0.1:3100:3000 compressx:latest'
```

Caddy needs no change for updates.

## Resources

The relay holds no files, only sockets and room codes in memory. The container uses about 50 MB of RAM at idle, and the VPS has about 1 GB available.
